use cdr_container::Archive;
use cdr_dat::RiffFile;
use cdr_model::{Document, DocumentOpenOptions, ObjectKind};
use std::path::PathBuf;

fn samples_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../samples")
}

fn sample(name: &str) -> PathBuf {
    samples_dir().join(name)
}

#[test]
fn object_preserves_unknown_properties() {
    let path = sample("re02_rect.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let shape = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Shape)
        .expect("shape");
    let keys: Vec<&str> = shape.unknown.iter().map(|u| u.key.as_str()).collect();
    assert!(keys.contains(&"spid"), "keys={keys:?}");
    assert!(keys.contains(&"flgs"), "keys={keys:?}");
    assert!(keys.contains(&"obbx"), "keys={keys:?}");
    assert!(keys.contains(&"ftil") || keys.iter().any(|k| k.contains("ftil")), "keys={keys:?}");
    // Typed fields must not be duplicated into unknown.
    assert!(!keys.contains(&"bbox"), "keys={keys:?}");
    assert!(!keys.contains(&"trfd"), "keys={keys:?}");
    assert!(!keys.contains(&"loda"), "keys={keys:?}");
    assert!(shape.unknown.iter().all(|u| u.size > 0));
}

#[test]
fn page_preserves_unknown_leaves() {
    let path = sample("re02_rect.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let page = doc.pages.first().expect("page");
    let keys: Vec<&str> = page.unknown.iter().map(|u| u.key.as_str()).collect();
    assert!(keys.contains(&"flgs") || keys.contains(&"spid"), "keys={keys:?}");
}

#[test]
fn opens_document_graph() {
    let path = sample("re02_rect.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    assert!(!doc.pages.is_empty());
    assert!(!doc.archive_entries.is_empty());
    assert!(doc.object_count() >= 1);
    assert!(doc.render_tree().contains("Shape") || doc.render_tree().contains("Path"));
}

#[test]
fn multipage_page2_has_rectangle() {
    let path = sample("re25_page2.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    assert_eq!(doc.pages.len(), 2, "expected page1 + page2");
    let page1 = doc.pages.iter().find(|p| p.index == Some(1)).expect("p1");
    let page2 = doc.pages.iter().find(|p| p.index == Some(2)).expect("p2");
    assert_eq!(
        page1.layers.iter().map(|l| l.objects.len()).sum::<usize>(),
        0,
        "page1 should be empty"
    );
    let shape = page2
        .layers
        .iter()
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Shape)
        .expect("page2 shape");
    assert!(
        matches!(
            shape.geometry,
            Some(cdr_model::ShapeGeometry::Rectangle { .. })
        ),
        "geom={:?}",
        shape.geometry
    );
}

#[test]
fn group_has_two_children() {
    let path = sample("re13_group.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let group = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Group)
        .expect("group");
    assert_eq!(group.children.len(), 2);
}

#[test]
fn group_keeps_own_transform_not_childs() {
    let path = sample("re13_group.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let group = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Group)
        .expect("group");
    let tx = group
        .transform
        .as_ref()
        .and_then(|t| t.matrix.as_ref())
        .map(|m| m.tx_mm())
        .expect("group tx");
    // Group container trfd.tx ≈ 35.095 mm (not a child bbox corner ≈ -40).
    assert!(
        (tx - 35.095).abs() < 0.01,
        "group tx_mm={tx}, expected ~35.095"
    );
    assert!(
        group.children.iter().all(|c| c.geometry.is_some()),
        "both group children need geometry"
    );
    assert!(group.children.iter().any(|c| {
        matches!(
            c.geometry,
            Some(cdr_model::ShapeGeometry::Ellipse { .. })
        )
    }));
    assert!(group.children.iter().any(|c| {
        matches!(
            c.geometry,
            Some(cdr_model::ShapeGeometry::Rectangle { .. })
        )
    }));
}

#[test]
fn bezier_path_has_cubic_commands() {
    let path = sample("re16_curve_bezier.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let shape = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Shape)
        .expect("shape");
    match shape.geometry.as_ref().expect("geom") {
        cdr_model::ShapeGeometry::Path {
            commands,
            has_bezier,
            ..
        } => {
            assert!(*has_bezier);
            let cubics = commands
                .iter()
                .filter(|c| matches!(c, cdr_model::PathCommand::CubicTo { .. }))
                .count();
            assert_eq!(cubics, 3);
        }
        other => panic!("expected path, got {other:?}"),
    }
}

#[test]
fn rotated_rect_exposes_45_degree_transform() {
    let path = sample("re12_rect_rotated45.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let shape = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Shape)
        .expect("shape");
    let xf = shape.transform.as_ref().expect("transform");
    let rot = xf.rotation_deg().expect("rotation");
    assert!(
        (rot - 45.0).abs() < 1e-6,
        "expected 45°, got {rot} (matrix={:?})",
        xf.matrix
    );
    let sx = xf.scale_x().expect("sx");
    let sy = xf.scale_y().expect("sy");
    assert!(sx > 0.0 && sy > 0.0, "sx={sx} sy={sy}");
}

#[test]
fn stroke_from_outline_on_object() {
    let path = sample("re21_outline_red.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let shape = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Shape)
        .expect("shape");
    let stroke = shape.stroke.as_ref().expect("stroke");
    assert_eq!(
        stroke.color,
        Some(cdr_model::CmykColor {
            c: 0,
            m: 255,
            y: 255,
            k: 0
        })
    );
    assert!(stroke.width_pt.unwrap() > 0.0);
}

#[test]
fn text_object_exposes_hello() {
    let path = sample("re19_text_hello_only.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let text = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Text)
        .expect("text");
    assert_eq!(text.name.as_deref(), Some("Hello"));
    let tc = text.text.as_ref().expect("text content");
    assert_eq!(tc.content, "Hello");
    assert!((tc.font_size_pt.unwrap() - 12.0).abs() < 1e-3);
    assert_eq!(tc.font_family.as_deref(), Some("Arial"));
    assert_eq!(tc.spnd, Some(1));
    assert_eq!(tc.txtj_field, Some(81));
    assert!(tc.txtj_code_unit_count.unwrap_or(0) >= 200);
    assert!(
        !text.unknown.iter().any(|u| matches!(u.key.as_str(), "spnd" | "txtj")),
        "spnd/txtj should be consumed into TextContent"
    );
}

#[test]
fn text_object_font_size_36() {
    let path = sample("re20_text_size_diff.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open(&path).expect("open");
    let text = doc
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Text)
        .expect("text");
    let tc = text.text.as_ref().expect("text content");
    assert_eq!(tc.content, "Hello");
    assert!((tc.font_size_pt.unwrap() - 36.0).abs() < 1e-3);
}

#[test]
fn enrich_can_be_disabled() {
    let path = sample("re02_rect.cdr");
    if !path.exists() {
        return;
    }
    let doc = Document::open_with(
        &path,
        &DocumentOpenOptions {
            enrich_objects: false,
            ..DocumentOpenOptions::default()
        },
    )
    .expect("open");
    assert_eq!(doc.object_count(), 0);
}

#[test]
fn root_dat_is_cdrt_riff() {
    let path = sample("re02_rect.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).expect("archive");
    if !archive.contains("content/root.dat") {
        return;
    }
    let bytes = archive.read("content/root.dat").expect("root.dat");
    let riff = RiffFile::parse(&bytes).expect("riff");
    assert_eq!(riff.root.id, "RIFF");
    assert_eq!(riff.root.form_type.as_deref(), Some("CDRT"));
    assert!(riff.root.node_count() >= 1);
}

fn temp_written(name: &str) -> PathBuf {
    let mut dir = std::env::temp_dir();
    dir.push(format!("cdr-rs-doc-write-{}-{}", std::process::id(), name));
    dir
}

fn assert_payloads_equal(src: &PathBuf, dst: &PathBuf) {
    let mut original = Archive::open(src).expect("open src");
    let mut written = Archive::open(dst).expect("open written");
    let paths: Vec<_> = original
        .entries()
        .iter()
        .filter(|e| !e.is_dir)
        .map(|e| e.path.clone())
        .collect();
    for path in paths {
        let a = original.read(&path).expect("read src");
        let b = written.read(&path).expect("read dst");
        assert_eq!(a, b, "payload mismatch for {path}");
    }
}

#[test]
fn document_write_lossless_roundtrip_re02() {
    let src = sample("re02_rect.cdr");
    if !src.exists() {
        return;
    }
    let dst = temp_written("re02.written.cdr");
    let _ = std::fs::remove_file(&dst);

    let doc = Document::open(&src).expect("open");
    assert!(doc.object_count() >= 1);
    let report = doc.write(&dst).expect("write");
    assert!(report.mimetype_first);
    assert!(report.entries_written >= 2);
    assert_payloads_equal(&src, &dst);

    let again = Document::open(&dst).expect("reopen");
    assert_eq!(doc.pages.len(), again.pages.len());
    assert_eq!(doc.object_count(), again.object_count());
    let shape = again
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Shape)
        .expect("shape after write");
    assert!(shape.bbox.is_some() || shape.geometry.is_some());

    let _ = std::fs::remove_file(&dst);
}

#[test]
fn document_write_lossless_roundtrip_re19_text() {
    let src = sample("re19_text_hello_only.cdr");
    if !src.exists() {
        return;
    }
    let dst = temp_written("re19.written.cdr");
    let _ = std::fs::remove_file(&dst);

    let doc = Document::open(&src).expect("open");
    doc.write(&dst).expect("write");
    assert_payloads_equal(&src, &dst);

    let again = Document::open(&dst).expect("reopen");
    let text = again
        .pages
        .iter()
        .flat_map(|p| p.layers.iter())
        .flat_map(|l| l.objects.iter())
        .find(|o| o.kind == ObjectKind::Text)
        .expect("text");
    let tc = text.text.as_ref().expect("text content");
    assert_eq!(tc.content, "Hello");
    assert_eq!(tc.spnd, Some(1));
    assert_eq!(tc.txtj_field, Some(81));

    let _ = std::fs::remove_file(&dst);
}
