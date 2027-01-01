use cdr_export_svg::{SvgExportOptions, document_to_svg};
use cdr_model::Document;
use std::path::PathBuf;

fn sample(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../../../samples/{name}"))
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
fn exports_rotated_rect_matrix() {
    let path = sample("re12_rect_rotated45.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let shape = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == cdr_model::ObjectKind::Shape)
        .expect("shape");
    let rot = shape
        .transform
        .as_ref()
        .and_then(|t| t.rotation_deg())
        .expect("rotation");
    assert!((rot - 45.0).abs() < 1e-6, "rot={rot}");

    let svg = document_to_svg(&doc, &SvgExportOptions::default());
    // Non-axis-aligned affine: a≈b≈0.401 for 45° on this sample.
    assert!(
        svg.contains("transform=\"matrix("),
        "expected SVG matrix transform, svg={svg}"
    );
    assert!(
        svg.contains("0.401195") && svg.contains("-0.253473"),
        "expected 45° linear part in SVG matrix, svg={svg}"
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
fn exports_page2_only_when_filtered() {
    let path = sample("re25_page2.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let all = document_to_svg(&doc, &SvgExportOptions::default());
    assert!(all.contains(r#"id="page-1""#), "svg={all}");
    assert!(all.contains(r#"id="page-2""#), "svg={all}");
    assert!(all.contains("<rect"), "svg={all}");

    let p1 = document_to_svg(
        &doc,
        &SvgExportOptions {
            page_index: Some(1),
            ..SvgExportOptions::default()
        },
    );
    assert!(p1.contains(r#"id="page-1""#), "svg={p1}");
    assert!(!p1.contains(r#"id="page-2""#), "svg={p1}");
    assert!(!p1.contains("<rect"), "empty page1 should have no shape");

    let p2 = document_to_svg(
        &doc,
        &SvgExportOptions {
            page_index: Some(2),
            ..SvgExportOptions::default()
        },
    );
    assert!(p2.contains(r#"id="page-2""#), "svg={p2}");
    assert!(p2.contains("<rect"), "svg={p2}");
    assert!(!p2.contains(r#"id="page-1""#), "svg={p2}");
}

#[test]
fn exports_group_with_children() {
    let path = sample("re13_group.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).unwrap();
    let svg = document_to_svg(&doc, &SvgExportOptions::default());
    assert!(svg.contains("<ellipse"), "expected ellipse child, svg={svg}");
    assert!(
        svg.contains("<rect") || svg.contains("rectangle"),
        "expected rect child, svg={svg}"
    );
    assert!(
        svg.contains("transform=\"matrix("),
        "children should use trfd matrix, svg={svg}"
    );
}
