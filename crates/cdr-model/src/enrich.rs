//! Lower RIFF object graph (`LIST page/gobj/layr/grp/obj`) into Document Graph nodes.
//!
//! # Layout (Likely — RE corpus)
//!
//! `root.dat` contains one `LIST page` per stream: master/desktop
//! (`masterPage.dat`) plus content pages (`page1.dat`, `page2.dat`, …).
//! Drawable objects live under content pages whose indirections vote for
//! `pageN.dat` (master is skipped):
//!
//! ```text
//! LIST page → LIST gobj → LIST layr (user layer)
//!   ├── LIST grp  (container + child obj)   // multi-shape / group
//!   └── LIST obj  (shape / text)
//! ```
//!
//! `re25`: page1 empty, page2 holds the rectangle. Group move (`re13`→`re24`)
//! shifts container + child `trfd.tx` equally (+10 mm).

use crate::geometry::{
    BoundingBox, CmykColor, Matrix2d, PathCommand, ShapeGeometry, Stroke, TextContent, Transform,
};
use crate::layer::Layer;
use crate::object::{Object, ObjectKind, PayloadRef};
use crate::page::Page;
use crate::unknown_prop::UnknownProperty;
use cdr_core::{LayerId, ObjectId, UnknownBytes};
use cdr_dat::{
    Chunk, FillColor, LodaGeometry, LodaObjectKind, RiffFile, STREAM_IMMEDIATE, StreamBuffers,
    decode_bbox, decode_font, decode_loda, decode_obbx, decode_spnd_record, decode_stlt,
    decode_trfd, decode_txsm, decode_txtj, extract_embedded_font_family, parse_data_file_list,
    path_commands, slice_stream,
};
use std::collections::BTreeMap;

/// Object-level FourCCs already lowered into typed fields.
const OBJECT_CONSUMED: &[&str] = &["bbox", "trfd", "loda", "txsm", "stlt", "spnd", "txtj"];

/// Max resolved payload bytes kept on an [`UnknownProperty`] (full `size` is retained).
const UNKNOWN_PAYLOAD_CAP: usize = 256;

/// Enrich page layers/objects from `content/root.dat` + data streams.
pub fn enrich_from_root(
    pages: &mut [Page],
    root: &[u8],
    data_file_list: &[String],
    files: &BTreeMap<String, Vec<u8>>,
) {
    let Ok(riff) = RiffFile::parse(root) else {
        return;
    };
    let files_ref: BTreeMap<String, &[u8]> = files
        .iter()
        .map(|(k, v)| (k.clone(), v.as_slice()))
        .collect();
    let streams = StreamBuffers::from_data_files(data_file_list, &files_ref);
    let content_pages = find_content_pages(&riff.root, data_file_list);
    // Document-level style table (`/doc/stlt`) — font size for artistic text.
    let doc_font_size_pt = first_stlt_font_size(&riff.root, data_file_list, &streams);
    // First `font` table family as fallback when JSON omits `"font"`.
    let doc_font_family = first_font_family(&riff.root, data_file_list, &streams);

    for (page_name, page_chunk) in content_pages {
        let page_index = page_index_from_name(&page_name);
        let Some(page) = pages.iter_mut().find(|p| {
            p.index == Some(page_index)
                || p.data_path
                    .as_deref()
                    .is_some_and(|d| d.ends_with(&page_name))
        }) else {
            continue;
        };

        // Page leaves are not yet mapped to typed `Page` fields.
        page.unknown = collect_unknown_props(page_chunk, data_file_list, &streams, true, &[]);

        let mut next_layer = 1u64;
        let mut next_object = 1u64;
        let mut layers = Vec::new();

        let Some(gobj) = page_chunk.children.iter().find(|c| {
            c.id == "LIST" && c.form_type.as_deref().map(str::trim) == Some("gobj")
        }) else {
            continue;
        };

        for layr in gobj
            .children
            .iter()
            .filter(|c| c.id == "LIST" && c.form_type.as_deref().map(str::trim) == Some("layr"))
        {
            let drawables: Vec<&Chunk> = layr
                .children
                .iter()
                .filter(|c| {
                    c.id == "LIST"
                        && matches!(c.form_type.as_deref().map(str::trim), Some("grp" | "obj"))
                })
                .collect();
            if drawables.is_empty() {
                continue;
            }

            let name = layer_name(layr, data_file_list, &streams);
            let mut objects = Vec::new();
            for node in drawables {
                if let Some(obj) = lower_node(
                    node,
                    data_file_list,
                    &streams,
                    &mut next_object,
                    doc_font_size_pt,
                    doc_font_family.as_deref(),
                ) {
                    objects.push(obj);
                }
            }
            layers.push(Layer {
                id: LayerId::new(next_layer),
                name,
                visible: Some(true),
                locked: Some(false),
                objects,
                // Layer name is best-effort; keep raw layer chunks for round-trip.
                unknown: collect_unknown_props(layr, data_file_list, &streams, true, &[]),
            });
            next_layer += 1;
        }

        if !layers.is_empty() {
            page.layers = layers;
        }
    }
}

/// Parse `dataFileList.dat` text/bytes into basenames.
pub fn parse_list_bytes(list_bytes: &[u8]) -> Vec<String> {
    parse_data_file_list(&String::from_utf8_lossy(list_bytes))
}

fn page_index_from_name(name: &str) -> u32 {
    name.strip_prefix("page")
        .and_then(|s| s.strip_suffix(".dat"))
        .and_then(|s| s.parse().ok())
        .unwrap_or(1)
}

fn find_content_pages<'a>(root: &'a Chunk, list: &[String]) -> Vec<(String, &'a Chunk)> {
    let mut out = Vec::new();
    for chunk in root.walk() {
        if chunk.id != "LIST" || chunk.form_type.as_deref().map(str::trim) != Some("page") {
            continue;
        }
        if let Some(page_name) = primary_page_stream(chunk, list) {
            out.push((page_name, chunk));
        }
    }
    out
}

fn primary_page_stream(page: &Chunk, list: &[String]) -> Option<String> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for chunk in page.walk() {
        let Some(ind) = &chunk.indirection else {
            continue;
        };
        let sid = ind.stream_id as usize;
        if sid < list.len() && list[sid].starts_with("page") {
            *counts.entry(list[sid].clone()).or_default() += 1;
        }
    }
    counts.into_iter().max_by_key(|(_, n)| *n).map(|(k, _)| k)
}

fn layer_name(
    layr: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
) -> Option<String> {
    for child in layr.walk() {
        if child.id.trim() != "loda" {
            continue;
        }
        let Some(bytes) = slice_ind(child, list, streams) else {
            continue;
        };
        let Ok(loda) = decode_loda(bytes) else {
            continue;
        };
        if let Some(s) = loda
            .strings
            .into_iter()
            .find(|s| s.contains("Слой") || s.to_ascii_lowercase().contains("layer"))
        {
            return Some(s);
        }
    }
    None
}

fn first_stlt_font_size(
    root: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
) -> Option<f64> {
    for chunk in root.walk() {
        if chunk.id.trim() != "stlt" {
            continue;
        }
        let Some(bytes) = slice_ind(chunk, list, streams) else {
            continue;
        };
        if let Ok(stlt) = decode_stlt(bytes) {
            if let Some(pt) = stlt.font_size_pt {
                return Some(pt);
            }
        }
    }
    None
}

fn first_font_family(
    root: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
) -> Option<String> {
    for chunk in root.walk() {
        if chunk.id.trim() != "font" {
            continue;
        }
        let Some(bytes) = slice_ind(chunk, list, streams) else {
            continue;
        };
        if let Ok(font) = decode_font(bytes) {
            if let Some(family) = font.family.filter(|s| !s.is_empty()) {
                return Some(family);
            }
        }
    }
    None
}

fn lower_node(
    chunk: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
    next_id: &mut u64,
    doc_font_size_pt: Option<f64>,
    doc_font_family: Option<&str>,
) -> Option<Object> {
    let form = chunk.form_type.as_deref().map(str::trim)?;
    match form {
        "grp" => {
            let id = ObjectId::new(*next_id);
            *next_id += 1;
            let mut children = Vec::new();
            for child in &chunk.children {
                if child.id == "LIST" && child.form_type.as_deref().map(str::trim) == Some("obj") {
                    if let Some(obj) = lower_node(
                        child,
                        list,
                        streams,
                        next_id,
                        doc_font_size_pt,
                        doc_font_family,
                    ) {
                        children.push(obj);
                    }
                }
            }
            let loc = bbox_and_transform(chunk, list, streams);
            let loda_ref = loda_ref_for(chunk, list);
            let meta = object_meta_for(chunk, list, streams);
            Some(Object {
                id,
                name: Some("Group".into()),
                kind: ObjectKind::Group,
                bbox: loc.bbox,
                transform: loc.transform,
                geometry: None,
                fill: None,
                stroke: None,
                text: None,
                style: None,
                children,
                unknown: collect_unknown_props(chunk, list, streams, true, OBJECT_CONSUMED),
                source_chunk: Some("grp".into()),
                trfd_ref: loc.trfd_ref,
                bbox_ref: loc.bbox_ref,
                loda_ref,
                flags: meta.flags,
                usdn: meta.usdn,
                obbx: meta.obbx,
            })
        }
        "obj" => {
            let id = ObjectId::new(*next_id);
            *next_id += 1;
            let props = classify_object(chunk, list, streams, doc_font_size_pt, doc_font_family);
            let loc = bbox_and_transform(chunk, list, streams);
            let loda_ref = loda_ref_for(chunk, list);
            let meta = object_meta_for(chunk, list, streams);
            Some(Object {
                id,
                name: props.name,
                kind: props.kind,
                bbox: loc.bbox,
                transform: loc.transform,
                geometry: props.geometry,
                fill: props.fill,
                stroke: props.stroke,
                text: props.text,
                style: None,
                children: Vec::new(),
                unknown: collect_unknown_props(chunk, list, streams, true, OBJECT_CONSUMED),
                source_chunk: Some("obj".into()),
                trfd_ref: loc.trfd_ref,
                bbox_ref: loc.bbox_ref,
                loda_ref,
                flags: meta.flags,
                usdn: meta.usdn,
                obbx: meta.obbx,
            })
        }
        _ => None,
    }
}

struct ObjectProps {
    kind: ObjectKind,
    name: Option<String>,
    geometry: Option<ShapeGeometry>,
    fill: Option<CmykColor>,
    stroke: Option<Stroke>,
    text: Option<TextContent>,
}

fn classify_object(
    chunk: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
    doc_font_size_pt: Option<f64>,
    doc_font_family: Option<&str>,
) -> ObjectProps {
    let mut kind = ObjectKind::Unknown;
    let mut name = None;
    let mut geometry = None;
    let mut fill = None;
    let mut stroke = None;
    let mut text_content: Option<String> = None;
    let mut local_font_size_pt = None;
    let mut local_font_family = None;
    let mut spnd_value = None;
    let mut txtj_field = None;
    let mut txtj_code_unit_count = None;
    for child in chunk.walk() {
        match child.id.trim() {
            "loda" => {
                if let Some(bytes) = slice_ind(child, list, streams) {
                    if let Ok(loda) = decode_loda(bytes) {
                        kind = match loda.object_kind {
                            LodaObjectKind::Rectangle
                            | LodaObjectKind::Ellipse
                            | LodaObjectKind::Path => ObjectKind::Shape,
                            LodaObjectKind::Text => ObjectKind::Text,
                            LodaObjectKind::Unknown => kind,
                        };
                        if name.is_none() {
                            name = match loda.object_kind {
                                LodaObjectKind::Rectangle => Some("Rectangle".into()),
                                LodaObjectKind::Ellipse => Some("Ellipse".into()),
                                LodaObjectKind::Path => Some("Path".into()),
                                LodaObjectKind::Text => Some("Text".into()),
                                LodaObjectKind::Unknown => None,
                            };
                        }
                        if geometry.is_none() {
                            geometry = loda.geometry.as_ref().and_then(to_shape_geometry);
                        }
                        if fill.is_none() {
                            fill = match loda.fill {
                                Some(FillColor::Cmyk { c, m, y, k }) => {
                                    Some(CmykColor { c, m, y, k })
                                }
                                Some(FillColor::None) | None => None,
                            };
                        }
                        if stroke.is_none() {
                            stroke = loda.outline.as_ref().map(|o| Stroke {
                                color: match o.color {
                                    Some(FillColor::Cmyk { c, m, y, k }) => {
                                        Some(CmykColor { c, m, y, k })
                                    }
                                    Some(FillColor::None) | None => None,
                                },
                                width_pt: o.width_pt,
                            });
                        }
                        if local_font_family.is_none() {
                            local_font_family = loda.font_family.clone();
                        }
                    }
                }
            }
            "txsm" => {
                if let Some(bytes) = slice_ind(child, list, streams) {
                    if let Ok(txsm) = decode_txsm(bytes) {
                        if let Some(s) = txsm.strings.first() {
                            kind = ObjectKind::Text;
                            name = Some(s.text.clone());
                            text_content = Some(s.text.clone());
                        }
                    }
                    if local_font_family.is_none() {
                        local_font_family = extract_embedded_font_family(bytes);
                    }
                }
            }
            "stlt" => {
                if let Some(bytes) = slice_ind(child, list, streams) {
                    if let Ok(stlt) = decode_stlt(bytes) {
                        if local_font_size_pt.is_none() {
                            local_font_size_pt = stlt.font_size_pt;
                        }
                    }
                }
            }
            "spnd" => {
                if let Some(ind) = child.indirection.as_ref() {
                    if let Ok(spnd) = decode_spnd_record(ind) {
                        if spnd_value.is_none() {
                            spnd_value = Some(spnd.value);
                        }
                    }
                }
            }
            "txtj" => {
                if let Some(bytes) = slice_ind(child, list, streams) {
                    if let Ok(txtj) = decode_txtj(bytes) {
                        if txtj_field.is_none() {
                            txtj_field = Some(txtj.field);
                        }
                        if txtj_code_unit_count.is_none() {
                            txtj_code_unit_count = Some(txtj.code_unit_count() as u32);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let text = text_content.map(|content| TextContent {
        content,
        font_size_pt: local_font_size_pt.or(doc_font_size_pt),
        font_family: local_font_family.or_else(|| doc_font_family.map(str::to_owned)),
        spnd: spnd_value,
        txtj_field,
        txtj_code_unit_count,
    });
    ObjectProps {
        kind,
        name,
        geometry,
        fill,
        stroke,
        text,
    }
}

fn to_shape_geometry(geom: &LodaGeometry) -> Option<ShapeGeometry> {
    match geom {
        LodaGeometry::Path {
            points,
            closed,
            has_bezier,
        } => {
            let commands = path_commands(points)
                .into_iter()
                .map(|c| match c {
                    cdr_dat::PathCommand::MoveTo { x, y } => PathCommand::MoveTo { x, y },
                    cdr_dat::PathCommand::LineTo { x, y } => PathCommand::LineTo { x, y },
                    cdr_dat::PathCommand::CubicTo {
                        c1x,
                        c1y,
                        c2x,
                        c2y,
                        x,
                        y,
                    } => PathCommand::CubicTo {
                        c1x,
                        c1y,
                        c2x,
                        c2y,
                        x,
                        y,
                    },
                })
                .collect();
            Some(ShapeGeometry::Path {
                commands,
                closed: *closed,
                has_bezier: *has_bezier,
            })
        }
        LodaGeometry::Rectangle {
            v0,
            v1,
            corner_radius,
            ..
        } => Some(ShapeGeometry::Rectangle {
            width: v0.abs(),
            height: v1.abs(),
            corner_radius: *corner_radius,
        }),
        LodaGeometry::Ellipse { a, b, .. } => Some(ShapeGeometry::Ellipse {
            rx: f64::from(a.abs()),
            ry: f64::from(b.abs()),
        }),
        LodaGeometry::Unknown { .. } => None,
    }
}

/// Collect leaf chunks that are not represented by typed fields.
///
/// When `skip_nested_drawables` is set, nested `LIST obj` / `LIST grp` are
/// skipped (they become their own graph nodes).
fn collect_unknown_props(
    chunk: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
    skip_nested_drawables: bool,
    consumed: &[&str],
) -> Vec<UnknownProperty> {
    let mut out = Vec::new();
    collect_unknown_into(
        chunk,
        list,
        streams,
        "",
        skip_nested_drawables,
        consumed,
        &mut out,
    );
    out
}

fn collect_unknown_into(
    chunk: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
    path_prefix: &str,
    skip_nested_drawables: bool,
    consumed: &[&str],
    out: &mut Vec<UnknownProperty>,
) {
    for child in &chunk.children {
        if child.id == "LIST" {
            let form = child.form_type.as_deref().map(str::trim).unwrap_or("");
            if skip_nested_drawables && matches!(form, "obj" | "grp" | "gobj" | "layr") {
                continue;
            }
            let next = if path_prefix.is_empty() {
                form.to_owned()
            } else {
                format!("{path_prefix}/{form}")
            };
            collect_unknown_into(child, list, streams, &next, false, consumed, out);
            continue;
        }

        let key = child.id.trim().to_owned();
        if key.is_empty() || consumed.contains(&key.as_str()) {
            continue;
        }
        let path = if path_prefix.is_empty() {
            key.clone()
        } else {
            format!("{path_prefix}/{key}")
        };
        out.push(property_from_chunk(child, &key, &path, list, streams));
    }
}

fn property_from_chunk(
    chunk: &Chunk,
    key: &str,
    path: &str,
    list: &[String],
    streams: &StreamBuffers<'_>,
) -> UnknownProperty {
    if let Some(ind) = chunk.indirection.as_ref() {
        let stream = list.get(ind.stream_id as usize).cloned();
        let resolved = slice_ind(chunk, list, streams);
        let (data, size) = match resolved {
            Some(bytes) => {
                let size = bytes.len() as u64;
                let capped = bytes.len().min(UNKNOWN_PAYLOAD_CAP);
                (bytes[..capped].to_vec(), size)
            }
            None => {
                // Keep the 16-byte descriptor when the stream slice is unavailable.
                let size = u64::from(ind.size.max(16));
                (Vec::new(), size)
            }
        };
        let label = match (&stream, ind.offset) {
            (Some(s), off) => format!("UNKNOWN_{key}@{s}+0x{off:X}_len{size}"),
            (None, off) => format!("UNKNOWN_{key}@0x{off:X}_len{size}"),
        };
        return UnknownProperty {
            key: key.to_owned(),
            path: path.to_owned(),
            stream,
            offset: Some(u64::from(ind.offset)),
            size,
            bytes: UnknownBytes {
                label,
                offset: Some(u64::from(ind.offset)),
                data,
            },
        };
    }

    // Immediate / non-indirected leaf: preserve declared size only (no payload copy here).
    UnknownProperty {
        key: key.to_owned(),
        path: path.to_owned(),
        stream: None,
        offset: Some(chunk.data_offset),
        size: chunk.data_len,
        bytes: UnknownBytes {
            label: format!("UNKNOWN_{key}@0x{:X}_len{}", chunk.data_offset, chunk.data_len),
            offset: Some(chunk.data_offset),
            data: Vec::new(),
        },
    }
}

struct BBoxAndTransform {
    bbox: Option<BoundingBox>,
    transform: Option<Transform>,
    bbox_ref: Option<PayloadRef>,
    trfd_ref: Option<PayloadRef>,
}

/// Build a [`PayloadRef`] from a size-16 indirection chunk, if it resolves to a
/// numbered data stream.
fn payload_ref_for(chunk: &Chunk, list: &[String]) -> Option<PayloadRef> {
    let ind = chunk.indirection.as_ref()?;
    if ind.stream_id == STREAM_IMMEDIATE {
        return None;
    }
    let basename = list.get(ind.stream_id as usize)?;
    Some(PayloadRef {
        stream: format!("content/data/{basename}"),
        offset: u64::from(ind.offset),
        size: ind.size,
    })
}

/// Locate the object's own `loda` payload ref (surgical per-object edits).
///
/// The object's `loda` lives under its own `lgob` scope; the first resolvable
/// `loda` child with a real stream slice is used. Groups keep their own ref, not
/// a nested child's.
fn loda_ref_for(chunk: &Chunk, list: &[String]) -> Option<PayloadRef> {
    let scope = chunk
        .children
        .iter()
        .find(|c| c.id == "LIST" && c.form_type.as_deref().map(str::trim) == Some("lgob"))
        .unwrap_or(chunk);
    for child in scope.walk() {
        if child.id.trim() != "loda" {
            continue;
        }
        if let Some(r) = payload_ref_for(child, list) {
            return Some(r);
        }
    }
    None
}

/// Decoded per-object metadata from `flgs`/`usdn`/`obbx`.
#[derive(Default)]
struct ObjectMeta {
    flags: Option<u32>,
    usdn: Option<u32>,
    obbx: Option<BoundingBoxExtras>,
}

/// Collect typed metadata from the object's direct leaves (`flgs` immediate,
/// `usdn` immediate, `obbx` 32-byte resolved slice).
fn object_meta_for(chunk: &Chunk, list: &[String], streams: &StreamBuffers<'_>) -> ObjectMeta {
    let mut out = ObjectMeta::default();
    for child in chunk.walk() {
        match child.id.trim() {
            "flgs" => {
                if let Some(ind) = child.indirection.as_ref()
                    && ind.is_immediate()
                {
                    out.flags = Some(ind.offset);
                }
            }
            "usdn" => {
                if let Some(ind) = child.indirection.as_ref()
                    && ind.is_immediate()
                {
                    out.usdn = Some(ind.offset);
                }
            }
            "obbx" => {
                if out.obbx.is_none()
                    && let Some(bytes) = slice_ind(child, list, streams)
                    && let Ok(obbx) = decode_obbx(&bytes)
                {
                    out.obbx = Some(BoundingBoxExtras::from_quads(
                        [obbx.tight.x1, obbx.tight.y1, obbx.tight.x2, obbx.tight.y2],
                        [obbx.loose.x1, obbx.loose.y1, obbx.loose.x2, obbx.loose.y2],
                    ));
                }
            }
            _ => {}
        }
    }
    out
}

fn bbox_and_transform(
    chunk: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
) -> BBoxAndTransform {
    let mut out = BBoxAndTransform {
        bbox: None,
        transform: None,
        bbox_ref: None,
        trfd_ref: None,
    };

    // Own `bbox` is a direct child of `obj`/`grp` (sibling of `lgob`), not nested
    // inside `lgob` — do not deep-walk into child objects (`re13` / `re24`).
    for child in &chunk.children {
        if child.id.trim() != "bbox" {
            continue;
        }
        if let Some((bbox, pref)) = decode_bbox_ref(child, list, streams) {
            out.bbox = Some(bbox);
            out.bbox_ref = Some(pref);
            break;
        }
    }

    // Own `trfd` lives under this node's `lgob` (groups must not take child trfd).
    let scope = chunk
        .children
        .iter()
        .find(|c| {
            c.id == "LIST" && c.form_type.as_deref().map(str::trim) == Some("lgob")
        })
        .unwrap_or(chunk);
    for child in scope.walk() {
        if child.id.trim() != "trfd" {
            continue;
        }
        if let Some((transform, pref)) = decode_trfd_ref(child, list, streams) {
            out.transform = Some(transform);
            out.trfd_ref = Some(pref);
            break;
        }
    }
    out
}

fn decode_bbox_ref(
    chunk: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
) -> Option<(BoundingBox, PayloadRef)> {
    let ind = chunk.indirection.as_ref()?;
    let basename = list.get(ind.stream_id as usize)?;
    let stream = format!("content/data/{basename}");
    let bytes = streams.by_path.get(&stream)?;
    let slice = slice_stream(ind, bytes).ok()?;
    let b = decode_bbox(slice).ok()?;
    let x = f64::from(b.x1.min(b.x2)) / 10_000.0;
    let y = f64::from(b.y1.min(b.y2)) / 10_000.0;
    Some((
        BoundingBox {
            x,
            y,
            width: b.width_mm(),
            height: b.height_mm(),
        },
        PayloadRef {
            stream,
            offset: u64::from(ind.offset),
            size: ind.size,
        },
    ))
}

fn decode_trfd_ref(
    chunk: &Chunk,
    list: &[String],
    streams: &StreamBuffers<'_>,
) -> Option<(Transform, PayloadRef)> {
    let ind = chunk.indirection.as_ref()?;
    let basename = list.get(ind.stream_id as usize)?;
    let stream = format!("content/data/{basename}");
    let bytes = streams.by_path.get(&stream)?;
    let slice = slice_stream(ind, bytes).ok()?;
    let t = decode_trfd(slice).ok()?;
    let m = t.matrix()?;
    Some((
        Transform {
            matrix: Some(Matrix2d {
                m: [m.xx, m.xy, m.yx, m.yy, m.tx, m.ty],
            }),
            unknown: None,
        },
        PayloadRef {
            stream,
            offset: u64::from(ind.offset),
            size: ind.size,
        },
    ))
}

fn slice_ind<'a>(
    chunk: &Chunk,
    list: &[String],
    streams: &'a StreamBuffers<'a>,
) -> Option<&'a [u8]> {
    let ind = chunk.indirection.as_ref()?;
    let basename = list.get(ind.stream_id as usize)?;
    let path = format!("content/data/{basename}");
    let bytes = streams.by_path.get(&path)?;
    slice_stream(ind, bytes).ok()
}
