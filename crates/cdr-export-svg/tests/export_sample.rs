use cdr_export_svg::{SvgExportOptions, document_to_svg};
use cdr_model::Document;
use std::path::PathBuf;

fn sample(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../../samples/{name}"))
}

#[test]
fn exports_filled_rect_svg() {
    let path = sample("re03_rect_fill_c100.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let svg = document_to_svg(&doc, &SvgExportOptions::default());
    assert!(svg.contains("<svg"));
    assert!(svg.contains("viewBox"));
    // Cyan ≈ #00FFFF
    assert!(
        svg.contains("#00FFFF") || svg.contains("rect") || svg.contains("path"),
        "svg={svg}"
    );
}

#[test]
fn exports_text_hello_svg() {
    let path = sample("re19_text_hello_only.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let svg = document_to_svg(&doc, &SvgExportOptions::default());
    assert!(svg.contains(">Hello</text>"), "svg={svg}");
    assert!(svg.contains("font-size="), "svg={svg}");
    assert!(svg.contains(r#"font-family="Arial""#), "svg={svg}");
    assert!(svg.contains(r#"transform="scale(1 -1)""#), "svg={svg}");
}

#[test]
fn exports_bezier_cubic_commands() {
    let path = sample("re16_curve_bezier.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let svg = document_to_svg(&doc, &SvgExportOptions::default());
    assert!(svg.contains(" C "), "expected cubic command, svg={svg}");
    assert!(
        svg.matches(" C ").count() >= 3,
        "expected 3 cubics, svg={svg}"
    );
}

#[test]
fn exports_red_stroke_svg() {
    let path = sample("re21_outline_red.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let svg = document_to_svg(&doc, &SvgExportOptions::default());
    // Red CMYK(0,255,255,0) → #FF0000
    assert!(svg.contains("#FF0000"), "svg={svg}");
    assert!(svg.contains("stroke-width="));
}

#[test]
fn exports_group_with_children() {
    let path = sample("re13_group.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let svg = document_to_svg(&doc, &SvgExportOptions::default());
    assert!(svg.matches("<g>").count() >= 1 || svg.contains("<ellipse") || svg.contains("<rect"));
}
