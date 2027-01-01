//! SVG export from the Document Graph.
//!
//! Produces a preview suitable for visual checks — not a round-trip format.
//! Coordinates: Corel Y-up page units → SVG Y-down millimetres.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

use cdr_dat::UNITS_PER_MM;
use cdr_model::{
    CmykColor, Document, Matrix2d, Object, ObjectKind, PathCommand, ShapeGeometry, Stroke,
    TextContent,
};

/// Options for SVG export.
#[derive(Debug, Clone)]
pub struct SvgExportOptions {
    /// Stroke when fill is absent (CSS color).
    pub default_stroke: String,
    /// Default stroke width in SVG user units (mm).
    pub default_stroke_width_mm: f64,
    /// Optional 1-based page index (`pageN.dat`). `None` exports all pages.
    pub page_index: Option<u32>,
}

impl Default for SvgExportOptions {
    fn default() -> Self {
        Self {
            default_stroke: "#222222".into(),
            default_stroke_width_mm: 0.2,
            page_index: None,
        }
    }
}

/// Render a document to SVG bytes (UTF-8).
pub fn document_to_svg(doc: &Document, options: &SvgExportOptions) -> String {
    let (page_w, page_h) = page_size_mm(doc);
    let mut body = String::new();
    // Flip Corel Y-up into SVG Y-down.
    body.push_str(&format!(
        r#"  <g transform="translate(0 {page_h}) scale(1 -1)">"#
    ));
    body.push('\n');

    for (pi, page) in doc.pages.iter().enumerate() {
        let index = page.index.unwrap_or(pi as u32 + 1);
        if options.page_index.is_some_and(|want| want != index) {
            continue;
        }
        body.push_str(&format!(
            r#"    <g id="page-{index}" data-page="{index}">"#
        ));
        body.push('\n');
        for layer in &page.layers {
            for obj in &layer.objects {
                render_object(obj, options, &mut body);
            }
        }
        body.push_str("    </g>\n");
    }

    body.push_str("  </g>\n");
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8"?>"#,
            "\n",
            r#"<svg xmlns="http://www.w3.org/2000/svg" "#,
            r#"width="{w}mm" height="{h}mm" viewBox="0 0 {w} {h}">"#,
            "\n",
            r#"  <!-- cdr-rs preview export; not a round-trip format -->"#,
            "\n",
            "{body}",
            "</svg>\n"
        ),
        w = page_w,
        h = page_h,
        body = body
    )
}

fn page_size_mm(doc: &Document) -> (f64, f64) {
    if let Some(meta) = &doc.metadata {
        if let (Some(w), Some(h)) = (meta.page_width, meta.page_height) {
            // metadata page units (0.1 µm) → mm
            return (w as f64 / 10_000.0, h as f64 / 10_000.0);
        }
    }
    if let Some(page) = doc.pages.first() {
        if let Some(size) = &page.size {
            return (size.width / 10_000.0, size.height / 10_000.0);
        }
    }
    (210.0, 297.0)
}

fn render_object(obj: &Object, options: &SvgExportOptions, out: &mut String) {
    if obj.kind == ObjectKind::Group {
        out.push_str("    <g>\n");
        for child in &obj.children {
            render_object(child, options, out);
        }
        out.push_str("    </g>\n");
        return;
    }

    let xf = obj
        .transform
        .as_ref()
        .and_then(|t| t.matrix.as_ref())
        .map(matrix_attr)
        .unwrap_or_default();

    if let Some(text) = &obj.text {
        render_text(obj, text, &xf, out);
        return;
    }

    let fill = obj
        .fill
        .map(css_cmyk)
        .unwrap_or_else(|| "none".to_owned());
    let (stroke, stroke_w) = stroke_paint(obj.stroke.as_ref(), fill == "none", options);

    match &obj.geometry {
        Some(ShapeGeometry::Path {
            commands, closed, ..
        }) if !commands.is_empty() => {
            let d = path_d(commands, *closed);
            out.push_str(&format!(
                r#"    <path d="{d}" fill="{fill}" stroke="{stroke}" stroke-width="{stroke_w:.4}"{xf}/>"#
            ));
            out.push('\n');
        }
        Some(ShapeGeometry::Rectangle {
            width,
            height,
            corner_radius,
        }) => {
            let w = width / UNITS_PER_MM;
            let h = height / UNITS_PER_MM;
            let rx = corner_radius
                .map(|r| (r * w.min(h) * 0.5).max(0.0))
                .unwrap_or(0.0);
            out.push_str(&format!(
                r#"    <rect x="0" y="{y}" width="{w:.4}" height="{h:.4}" rx="{rx:.4}" fill="{fill}" stroke="{stroke}" stroke-width="{stroke_w:.4}"{xf}/>"#,
                y = -h
            ));
            out.push('\n');
        }
        Some(ShapeGeometry::Ellipse { rx, ry }) => {
            out.push_str(&format!(
                r#"    <ellipse cx="0" cy="0" rx="{:.4}" ry="{:.4}" fill="{fill}" stroke="{stroke}" stroke-width="{stroke_w:.4}"{xf}/>"#,
                rx / UNITS_PER_MM,
                ry / UNITS_PER_MM
            ));
            out.push('\n');
        }
        _ => {
            if let Some(bbox) = &obj.bbox {
                out.push_str(&format!(
                    r#"    <rect x="{:.4}" y="{:.4}" width="{:.4}" height="{:.4}" fill="{fill}" stroke="{stroke}" stroke-width="{stroke_w:.4}"/>"#,
                    bbox.x, bbox.y, bbox.width, bbox.height
                ));
                out.push('\n');
            }
        }
    }
}

fn render_text(obj: &Object, text: &TextContent, xf: &str, out: &mut String) {
    let fill = obj
        .fill
        .map(css_cmyk)
        .unwrap_or_else(|| "#000000".to_owned());
    let size_mm = text
        .font_size_mm()
        .unwrap_or(12.0 * 25.4 / 72.0);
    let family = text
        .font_family
        .as_deref()
        .unwrap_or("Arial");
    let escaped = escape_xml(&text.content);
    // Parent group flips Y; counter-flip so glyphs read upright.
    out.push_str(&format!(
        concat!(
            r#"    <g{xf}>"#,
            "\n",
            r#"      <text x="0" y="0" fill="{fill}" font-family="{family}" "#,
            r#"font-size="{size:.4}" xml:space="preserve" "#,
            r#"transform="scale(1 -1)">{escaped}</text>"#,
            "\n",
            r#"    </g>"#,
            "\n"
        ),
        xf = xf,
        fill = fill,
        family = escape_xml(family),
        size = size_mm,
        escaped = escaped
    ));
}

fn escape_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

fn matrix_attr(m: &Matrix2d) -> String {
    // SVG matrix(a b c d e f): x' = a*x + c*y + e; y' = b*x + d*y + f
    // Corel: x' = xx*x + xy*y + tx; y' = yx*x + yy*y + ty
    let [xx, xy, yx, yy, tx, ty] = m.m;
    format!(
        r#" transform="matrix({:.6} {:.6} {:.6} {:.6} {:.6} {:.6})""#,
        xx,
        yx,
        xy,
        yy,
        tx / UNITS_PER_MM,
        ty / UNITS_PER_MM
    )
}

fn path_d(commands: &[PathCommand], closed: bool) -> String {
    let mut d = String::new();
    for cmd in commands {
        match cmd {
            PathCommand::MoveTo { x, y } => {
                d.push_str(&format!(
                    "M {:.4} {:.4} ",
                    f64::from(*x) / UNITS_PER_MM,
                    f64::from(*y) / UNITS_PER_MM
                ));
            }
            PathCommand::LineTo { x, y } => {
                d.push_str(&format!(
                    "L {:.4} {:.4} ",
                    f64::from(*x) / UNITS_PER_MM,
                    f64::from(*y) / UNITS_PER_MM
                ));
            }
            PathCommand::CubicTo {
                c1x,
                c1y,
                c2x,
                c2y,
                x,
                y,
            } => {
                d.push_str(&format!(
                    "C {:.4} {:.4} {:.4} {:.4} {:.4} {:.4} ",
                    f64::from(*c1x) / UNITS_PER_MM,
                    f64::from(*c1y) / UNITS_PER_MM,
                    f64::from(*c2x) / UNITS_PER_MM,
                    f64::from(*c2y) / UNITS_PER_MM,
                    f64::from(*x) / UNITS_PER_MM,
                    f64::from(*y) / UNITS_PER_MM
                ));
            }
        }
    }
    if closed {
        d.push('Z');
    }
    d
}

fn stroke_paint(
    stroke: Option<&Stroke>,
    fill_is_none: bool,
    options: &SvgExportOptions,
) -> (String, f64) {
    if let Some(s) = stroke {
        let color = s
            .color
            .map(css_cmyk)
            .unwrap_or_else(|| "#000000".to_owned());
        let width = s
            .width_mm()
            .unwrap_or(options.default_stroke_width_mm)
            .max(0.0);
        if width > 0.0 {
            return (color, width);
        }
        return ("none".to_owned(), 0.0);
    }
    if fill_is_none {
        (
            options.default_stroke.clone(),
            options.default_stroke_width_mm,
        )
    } else {
        ("none".to_owned(), 0.0)
    }
}

fn css_cmyk(c: CmykColor) -> String {
    let (r, g, b) = c.to_rgb_u8();
    format!("#{r:02X}{g:02X}{b:02X}")
}
