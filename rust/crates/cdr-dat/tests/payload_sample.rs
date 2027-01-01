use cdr_container::Archive;
use cdr_dat::{
    DecodedPayload, FillColor, LodaGeometry, LodaObjectKind, RiffFile, StreamBuffers, TxsmEncoding,
    decode_bbox, decode_fild, decode_font, decode_indirected_chunks, decode_loda, decode_outl,
    decode_spnd_record, decode_stlt, decode_trfd, decode_txsm, decode_txtj,
    parse_data_file_list,
};
use std::collections::BTreeMap;
use std::path::PathBuf;

type PayloadSample = (Vec<u8>, Vec<String>, BTreeMap<String, Vec<u8>>, Vec<u8>);

fn test_cdr() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples/test.cdr")
}

fn re_cdr(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../../../samples/{name}"))
}

fn load_streams(
    archive: &mut Archive,
) -> PayloadSample {
    let root = archive.read("content/root.dat").unwrap();
    let list_text = archive.read("content/dataFileList.dat").unwrap();
    let list = parse_data_file_list(&String::from_utf8_lossy(&list_text));
    let mut owned = BTreeMap::new();
    for basename in &list {
        let path = format!("content/data/{basename}");
        owned.insert(basename.clone(), archive.read(&path).unwrap());
    }
    (root, list, owned, list_text)
}

#[test]
fn decodes_fonts_from_data1_via_indirections() {
    let path = test_cdr();
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let files: BTreeMap<String, &[u8]> = owned
        .iter()
        .map(|(k, v)| (k.clone(), v.as_slice()))
        .collect();

    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let streams = StreamBuffers::from_data_files(&list, &files);
    let decoded = decode_indirected_chunks(&inds, &streams);

    let fonts: Vec<_> = decoded
        .iter()
        .filter_map(|d| match &d.payload {
            DecodedPayload::Font(f) => Some(f),
            _ => None,
        })
        .collect();
    assert!(fonts.len() >= 2);
    let families: Vec<_> = fonts.iter().filter_map(|f| f.family.as_deref()).collect();
    assert!(families.contains(&"Arial"));
}

#[test]
fn page_level_bbox_via_data_file_list() {
    let path = test_cdr();
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page1 = owned.get("page1.dat").unwrap();
    let page_idx = list.iter().position(|n| n == "page1.dat").unwrap() as u32;

    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let page_bbox = inds
        .iter()
        .find(|i| {
            i.chunk_id.trim() == "bbox"
                && i.record.stream_id == page_idx
                && i.record.size == 16
                && i.record.offset == 16
        })
        .expect("page bbox indirection");

    let slice = &page1[page_bbox.record.offset as usize
        ..page_bbox.record.offset as usize + page_bbox.record.size as usize];
    let bbox = decode_bbox(slice).unwrap();
    assert_eq!(bbox.x1, -888_153);
    assert_eq!(bbox.y1, 985_071);
    assert_eq!(bbox.x2, 887_306);
    assert_eq!(bbox.y2, -1_330_959);
}

#[test]
fn decode_font_from_first_font_indirection() {
    let path = test_cdr();
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let data1 = owned.get("data1.dat").unwrap();
    let data1_idx = list.iter().position(|n| n == "data1.dat").unwrap() as u32;

    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let font_ind = inds
        .iter()
        .find(|i| i.chunk_id.trim() == "font" && i.record.stream_id == data1_idx)
        .expect("font indirection");
    let start = font_ind.record.offset as usize;
    let end = start + font_ind.record.size as usize;
    let font = decode_font(&data1[start..end]).unwrap();
    assert!(font.family.is_some());
}

#[test]
fn solid_fild_cmyk_from_re_corpus() {
    let cyan_path = re_cdr("re03_rect_fill_c100.cdr");
    let mag_path = re_cdr("re04_rect_fill_m100.cdr");
    if !cyan_path.exists() || !mag_path.exists() {
        return;
    }

    let mut cyan_arch = Archive::open(&cyan_path).unwrap();
    let (root_c, list_c, owned_c, _) = load_streams(&mut cyan_arch);
    let data1_c = owned_c.get("data1.dat").unwrap();
    let data1_idx = list_c.iter().position(|n| n == "data1.dat").unwrap() as u32;

    let riff = RiffFile::parse(&root_c).unwrap();
    let inds = riff.indirections_with_list(&root_c, &list_c).unwrap();
    let solid = inds
        .iter()
        .find(|i| {
            i.chunk_id.trim() == "fild" && i.record.stream_id == data1_idx && i.record.size == 121
        })
        .expect("solid fild");
    let start = solid.record.offset as usize;
    let end = start + solid.record.size as usize;
    let fild = decode_fild(&data1_c[start..end]).unwrap();
    assert_eq!(
        fild.color,
        Some(FillColor::Cmyk {
            c: 255,
            m: 0,
            y: 0,
            k: 0
        })
    );

    let mut mag_arch = Archive::open(&mag_path).unwrap();
    let (root_m, list_m, owned_m, _) = load_streams(&mut mag_arch);
    let data1_m = owned_m.get("data1.dat").unwrap();
    let riff_m = RiffFile::parse(&root_m).unwrap();
    let inds_m = riff_m.indirections_with_list(&root_m, &list_m).unwrap();
    let solid_m = inds_m
        .iter()
        .find(|i| i.chunk_id.trim() == "fild" && i.record.size == 121)
        .expect("solid fild mag");
    let start = solid_m.record.offset as usize;
    let end = start + solid_m.record.size as usize;
    let fild_m = decode_fild(&data1_m[start..end]).unwrap();
    assert_eq!(
        fild_m.color,
        Some(FillColor::Cmyk {
            c: 0,
            m: 255,
            y: 0,
            k: 0
        })
    );
}

#[test]
fn outl_width_half_vs_four_pt() {
    let thin = re_cdr("re02_rect.cdr");
    let thick = re_cdr("re15_outline_thick.cdr");
    if !thin.exists() || !thick.exists() {
        return;
    }

    let mut a = Archive::open(&thin).unwrap();
    let (root, list, owned, _) = load_streams(&mut a);
    let data1 = owned.get("data1.dat").unwrap();
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let outl0 = inds
        .iter()
        .find(|i| i.chunk_id.trim() == "outl")
        .expect("outl");
    let thin_p = decode_outl(
        &data1[outl0.record.offset as usize
            ..outl0.record.offset as usize + outl0.record.size as usize],
    )
    .unwrap();
    assert_eq!(thin_p.outline_id, 1);
    assert_eq!(thin_p.width_raw, Some(1764));
    assert!((thin_p.width_pt.unwrap() - 0.5).abs() < 1e-3);

    let mut b = Archive::open(&thick).unwrap();
    let (root, list, owned, _) = load_streams(&mut b);
    let data1 = owned.get("data1.dat").unwrap();
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let outl0 = inds
        .iter()
        .find(|i| i.chunk_id.trim() == "outl")
        .expect("outl thick");
    let thick_p = decode_outl(
        &data1[outl0.record.offset as usize
            ..outl0.record.offset as usize + outl0.record.size as usize],
    )
    .unwrap();
    assert_eq!(thick_p.outline_id, 1);
    assert_eq!(thick_p.width_raw, Some(14111));
    assert!((thick_p.width_pt.unwrap() - 4.0).abs() < 1e-3);
}

fn largest_page_loda<'a>(
    root: &'a [u8],
    list: &[String],
    page: &'a [u8],
    page_name: &str,
) -> cdr_dat::LodaPayload {
    let page_idx = list.iter().position(|n| n == page_name).unwrap() as u32;
    let riff = RiffFile::parse(root).unwrap();
    let inds = riff.indirections_with_list(root, list).unwrap();
    let obj = inds
        .iter()
        .filter(|i| {
            i.chunk_id.trim() == "loda" && i.record.stream_id == page_idx && i.record.size >= 400
        })
        .max_by_key(|i| i.record.size)
        .expect("object loda");
    decode_loda(
        &page[obj.record.offset as usize..obj.record.offset as usize + obj.record.size as usize],
    )
    .unwrap()
}

#[test]
fn loda_object_kind_path_ellipse_rect_primitive() {
    // re02 stores a closed 50×30 mm path (type=3), not a rect primitive.
    for (name, kind) in [
        ("re02_rect.cdr", LodaObjectKind::Path),
        ("re05_ellipse.cdr", LodaObjectKind::Ellipse),
        ("re06_line.cdr", LodaObjectKind::Path),
        ("re18_rect_rounded.cdr", LodaObjectKind::Rectangle),
    ] {
        let path = re_cdr(name);
        if !path.exists() {
            return;
        }
        let mut archive = Archive::open(&path).unwrap();
        let (root, list, owned, _) = load_streams(&mut archive);
        let page = owned.get("page1.dat").unwrap();
        let loda = largest_page_loda(&root, &list, page, "page1.dat");
        assert_eq!(loda.object_kind, kind, "{name}");
    }
}

#[test]
fn trfd_rotation_is_45_degrees() {
    let path = re_cdr("re12_rect_rotated45.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let page_idx = list.iter().position(|n| n == "page1.dat").unwrap() as u32;
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let trfd = inds
        .iter()
        .find(|i| i.chunk_id.trim() == "trfd" && i.record.stream_id == page_idx)
        .expect("page trfd");
    let m = decode_trfd(
        &page[trfd.record.offset as usize
            ..trfd.record.offset as usize + trfd.record.size as usize],
    )
    .unwrap()
    .matrix()
        .expect("matrix");
    assert!((m.rotation_deg() - 45.0).abs() < 1e-6, "rot={}", m.rotation_deg());
}

#[test]
fn loda_line_has_two_points() {
    let path = re_cdr("re06_line.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    match loda.geometry {
        Some(LodaGeometry::Path { points, .. }) => assert_eq!(points.len(), 2),
        other => panic!("expected path geometry, got {other:?}"),
    }
}

#[test]
fn loda_bezier_has_control_flags() {
    let path = re_cdr("re16_curve_bezier.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    match loda.geometry {
        Some(LodaGeometry::Path {
            points,
            has_bezier,
            ..
        }) => {
            assert_eq!(points.len(), 10);
            assert!(has_bezier);
            let cmds = cdr_dat::path_commands(&points);
            let cubics = cmds
                .iter()
                .filter(|c| matches!(c, cdr_dat::PathCommand::CubicTo { .. }))
                .count();
            assert_eq!(cubics, 3, "cmds={cmds:?}");
            assert!(matches!(cmds[0], cdr_dat::PathCommand::MoveTo { .. }));
        }
        other => panic!("expected bezier path, got {other:?}"),
    }
}

#[test]
fn loda_polyline_has_four_vertices() {
    let path = re_cdr("re17_polyline_3pts.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    match loda.geometry {
        Some(LodaGeometry::Path {
            points,
            has_bezier,
            ..
        }) => {
            assert_eq!(points.len(), 4);
            assert!(!has_bezier);
        }
        other => panic!("expected polyline path, got {other:?}"),
    }
}

#[test]
fn loda_rounded_rect_has_corner_radius() {
    let path = re_cdr("re18_rect_rounded.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    match loda.geometry {
        Some(LodaGeometry::Rectangle {
            corner_radius: Some(r),
            ..
        }) => assert!((r - 0.1).abs() < 1e-9, "r={r}"),
        other => panic!("expected rounded rect, got {other:?}"),
    }
}

#[test]
fn trfd_scale_is_2x() {
    let path = re_cdr("re23_scale_2x.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let page_idx = list.iter().position(|n| n == "page1.dat").unwrap() as u32;
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let trfd = inds
        .iter()
        .find(|i| i.chunk_id.trim() == "trfd" && i.record.stream_id == page_idx)
        .expect("page trfd");
    let m = decode_trfd(
        &page[trfd.record.offset as usize
            ..trfd.record.offset as usize + trfd.record.size as usize],
    )
    .unwrap()
    .matrix()
        .expect("matrix");
    assert!((m.scale_x() - 2.0).abs() < 1e-6);
    assert!((m.scale_y() - 2.0).abs() < 1e-6);
}

#[test]
fn stlt_font_size_12_vs_36_pt() {
    let a = re_cdr("re19_text_hello_only.cdr");
    let b = re_cdr("re20_text_size_diff.cdr");
    if !a.exists() || !b.exists() {
        return;
    }
    let size = |path: &std::path::Path| {
        let mut archive = Archive::open(path).unwrap();
        let (root, list, owned, _) = load_streams(&mut archive);
        let data1 = owned.get("data1.dat").unwrap();
        let riff = RiffFile::parse(&root).unwrap();
        let inds = riff.indirections_with_list(&root, &list).unwrap();
        inds.iter()
            .filter(|i| i.chunk_id.trim() == "stlt" && i.record.size >= 128)
            .filter_map(|stlt| {
                decode_stlt(
                    &data1[stlt.record.offset as usize
                        ..stlt.record.offset as usize + stlt.record.size as usize],
                )
                .ok()
                .and_then(|p| p.font_size_pt)
            })
            .find(|pt| *pt > 5.0)
            .expect("stlt font size")
    };
    assert!((size(&a) - 12.0).abs() < 1e-3);
    assert!((size(&b) - 36.0).abs() < 1e-3);
}

#[test]
fn outl_red_stroke_is_cmyk_my() {
    let path = re_cdr("re21_outline_red.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let data1 = owned.get("data1.dat").unwrap();
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let outl = inds
        .iter()
        .find(|i| i.chunk_id.trim() == "outl" && i.record.size == 237)
        .expect("outl");
    let p = decode_outl(
        &data1[outl.record.offset as usize
            ..outl.record.offset as usize + outl.record.size as usize],
    )
    .unwrap();
    assert_eq!(
        p.color,
        Some(FillColor::Cmyk {
            c: 0,
            m: 255,
            y: 255,
            k: 0
        })
    );
}

#[test]
fn loda_outline_width_and_color() {
    let thick = re_cdr("re15_outline_thick.cdr");
    let red = re_cdr("re21_outline_red.cdr");
    let filled = re_cdr("re03_rect_fill_c100.cdr");
    if !thick.exists() || !red.exists() || !filled.exists() {
        return;
    }

    let mut archive = Archive::open(&thick).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    let o = loda.outline.expect("outline");
    assert!((o.width_pt.unwrap() - 4.0).abs() < 1e-3);
    assert_eq!(
        o.color,
        Some(FillColor::Cmyk {
            c: 0,
            m: 0,
            y: 0,
            k: 255
        })
    );

    let mut archive = Archive::open(&red).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    let o = loda.outline.expect("red outline");
    assert_eq!(
        o.color,
        Some(FillColor::Cmyk {
            c: 0,
            m: 255,
            y: 255,
            k: 0
        })
    );
    assert!((o.width_pt.unwrap() - 10000.0 / (254_000.0 / 72.0)).abs() < 1e-3);

    let mut archive = Archive::open(&filled).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    assert!(loda.outline.is_none(), "width 0 → no stroke");
}

#[test]
fn loda_embed_cmyk100_fill() {
    let path = re_cdr("re03_rect_fill_c100.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page1.dat");
    assert_eq!(
        loda.fill,
        Some(FillColor::Cmyk {
            c: 255,
            m: 0,
            y: 0,
            k: 0
        })
    );
    if let Some(size) = loda.geometry.as_ref().and_then(|g| g.rect_size_mm()) {
        assert!((size.0 - 50.0).abs() < 1.0 || (size.0 - 100.0).abs() < 1.0, "{size:?}");
    }
}

#[test]
fn spnd_immediate_and_txtj_table_on_text_samples() {
    for name in ["re19_text_hello_only.cdr", "re20_text_size_diff.cdr"] {
        let path = re_cdr(name);
        if !path.exists() {
            return;
        }
        let mut archive = Archive::open(&path).unwrap();
        let (root, list, owned, _) = load_streams(&mut archive);
        let page = owned.get("page1.dat").unwrap();
        let riff = RiffFile::parse(&root).unwrap();
        let inds = riff.indirections_with_list(&root, &list).unwrap();

        let spnd = inds
            .iter()
            .find(|i| i.chunk_id.trim() == "spnd")
            .expect("spnd");
        let spnd_p = decode_spnd_record(&spnd.record).unwrap();
        assert_eq!(spnd_p.value, 1, "{name}");
        assert_eq!(spnd_p.declared_size, 4, "{name}");

        let txtj = inds
            .iter()
            .find(|i| i.chunk_id.trim() == "txtj")
            .expect("txtj");
        let txtj_p = decode_txtj(
            &page[txtj.record.offset as usize
                ..txtj.record.offset as usize + txtj.record.size as usize],
        )
        .unwrap();
        assert_eq!(txtj_p.field, 81, "{name}");
        assert!(
            txtj_p.code_unit_count() >= 200,
            "{name}: expected large code-unit table, got {}",
            txtj_p.code_unit_count()
        );
    }
}

#[test]
fn txsm_hello_ascii_and_privet_utf16() {
    for (name, expect, enc) in [
        (
            "re19_text_hello_only.cdr",
            "Hello",
            TxsmEncoding::Ascii,
        ),
        (
            "re09_text_cyrillic.cdr",
            "Привет",
            TxsmEncoding::Utf16Le,
        ),
    ] {
        let path = re_cdr(name);
        if !path.exists() {
            return;
        }
        let mut archive = Archive::open(&path).unwrap();
        let (root, list, owned, _) = load_streams(&mut archive);
        let page = owned.get("page1.dat").unwrap();
        let riff = RiffFile::parse(&root).unwrap();
        let inds = riff.indirections_with_list(&root, &list).unwrap();
        let txsm = inds
            .iter()
            .find(|i| i.chunk_id.trim() == "txsm")
            .expect("txsm");
        let p = decode_txsm(
            &page[txsm.record.offset as usize
                ..txsm.record.offset as usize + txsm.record.size as usize],
        )
        .unwrap();
        let s = p.strings.iter().find(|s| s.text == expect).expect(expect);
        assert_eq!(s.encoding, enc, "{name}");
    }
}

#[test]
fn grouped_objects_decode_geometry_via_tag_0a_0b() {
    let path = re_cdr("re13_group.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let page_idx = list.iter().position(|n| n == "page1.dat").unwrap() as u32;
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let mut kinds = Vec::new();
    for ind in inds
        .iter()
        .filter(|i| i.chunk_id.trim() == "loda" && i.record.stream_id == page_idx)
    {
        let loda = decode_loda(
            &page[ind.record.offset as usize
                ..ind.record.offset as usize + ind.record.size as usize],
        )
        .unwrap();
        if matches!(
            loda.object_kind,
            LodaObjectKind::Ellipse | LodaObjectKind::Rectangle
        ) {
            assert!(
                loda.geometry.is_some(),
                "grouped {:?} missing geometry",
                loda.object_kind
            );
            kinds.push(loda.object_kind);
        }
    }
    assert!(kinds.contains(&LodaObjectKind::Ellipse));
    assert!(kinds.contains(&LodaObjectKind::Rectangle));
}

#[test]
fn group_move_shifts_all_trfd_by_10mm() {
    let a = re_cdr("re13_group.cdr");
    let b = re_cdr("re24_group_moved.cdr");
    if !a.exists() || !b.exists() {
        return;
    }
    let txs = |path: &std::path::Path| {
        let mut archive = Archive::open(path).unwrap();
        let (root, list, owned, _) = load_streams(&mut archive);
        let page = owned.get("page1.dat").unwrap();
        let page_idx = list.iter().position(|n| n == "page1.dat").unwrap() as u32;
        let riff = RiffFile::parse(&root).unwrap();
        let inds = riff.indirections_with_list(&root, &list).unwrap();
        inds.iter()
            .filter(|i| i.chunk_id.trim() == "trfd" && i.record.stream_id == page_idx)
            .map(|i| {
                decode_trfd(
                    &page[i.record.offset as usize
                        ..i.record.offset as usize + i.record.size as usize],
                )
                .unwrap()
                .matrix()
                .unwrap()
                .tx
            })
            .collect::<Vec<_>>()
    };
    let ta = txs(&a);
    let tb = txs(&b);
    assert_eq!(ta.len(), tb.len());
    assert!(ta.len() >= 3);
    for (a, b) in ta.iter().zip(tb.iter()) {
        assert!(
            ((*b - *a) - 100_000.0).abs() < 1.0,
            "Δtx={} units",
            b - a
        );
    }
}

#[test]
fn page2_dat_present_and_has_rect() {
    let path = re_cdr("re25_page2.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    assert!(list.iter().any(|n| n == "page2.dat"));
    let page = owned.get("page2.dat").unwrap();
    let loda = largest_page_loda(&root, &list, page, "page2.dat");
    assert_eq!(loda.object_kind, LodaObjectKind::Rectangle);
}

#[test]
fn trfd_tx_shifts_10mm_on_move() {
    let a_path = re_cdr("re02_rect.cdr");
    let b_path = re_cdr("re11_rect_moved.cdr");
    if !a_path.exists() || !b_path.exists() {
        return;
    }
    let tx = |path: &std::path::Path| {
        let mut archive = Archive::open(path).unwrap();
        let (root, list, owned, _) = load_streams(&mut archive);
        let page = owned.get("page1.dat").unwrap();
        let page_idx = list.iter().position(|n| n == "page1.dat").unwrap() as u32;
        let riff = RiffFile::parse(&root).unwrap();
        let inds = riff.indirections_with_list(&root, &list).unwrap();
        let trfd = inds
            .iter()
            .find(|i| i.chunk_id.trim() == "trfd" && i.record.stream_id == page_idx)
            .expect("page trfd");
        let p = decode_trfd(
            &page[trfd.record.offset as usize
                ..trfd.record.offset as usize + trfd.record.size as usize],
        )
        .unwrap();
        p.matrix().expect("matrix").tx
    };
    let delta = tx(&b_path) - tx(&a_path);
    assert!((delta - 100_000.0).abs() < 1.0, "delta={delta}");
}

#[test]
fn object_bbox_is_50x30_mm() {
    let path = re_cdr("re02_rect.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let page = owned.get("page1.dat").unwrap();
    let page_idx = list.iter().position(|n| n == "page1.dat").unwrap() as u32;
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let obj_bbox = inds
        .iter()
        .filter(|i| {
            i.chunk_id.trim() == "bbox" && i.record.stream_id == page_idx && i.record.offset > 16
        })
        .find_map(|i| {
            decode_bbox(
                &page[i.record.offset as usize
                    ..i.record.offset as usize + i.record.size as usize],
            )
            .ok()
        })
        .expect("object bbox");
    assert!((obj_bbox.width_mm() - 50.0).abs() < 0.01);
    assert!((obj_bbox.height_mm() - 30.0).abs() < 0.01);
}

#[test]
fn decode_indirected_uses_file_list_paths() {
    let path = re_cdr("re03_rect_fill_c100.cdr");
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let (root, list, owned, _) = load_streams(&mut archive);
    let files: BTreeMap<String, &[u8]> = owned
        .iter()
        .map(|(k, v)| (k.clone(), v.as_slice()))
        .collect();
    let riff = RiffFile::parse(&root).unwrap();
    let inds = riff.indirections_with_list(&root, &list).unwrap();
    let streams = StreamBuffers::from_data_files(&list, &files);
    let decoded = decode_indirected_chunks(&inds, &streams);
    let filds: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Fild(_)))
        .collect();
    assert!(filds.iter().any(|d| matches!(
        &d.payload,
        DecodedPayload::Fild(f) if matches!(f.color, Some(FillColor::Cmyk { c: 255, .. }))
    )));
}
