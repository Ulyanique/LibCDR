//! Typed payload decoders for regions referenced by size-16 indirections.
//!
//! Decoders are opt-in per FourCC. Unknown tails are preserved as raw bytes.
//! Confidence is documented in `docs/BinaryFormat.md` / `knowledge/`.

mod bbox;
mod fild;
mod font;
mod indirection_proxy;
mod loda;
mod object_meta;
mod outl;
mod spnd;
mod stlt;
mod trfd;
mod txsm;
mod txtj;
mod utf16;

pub use bbox::{BboxPayload, decode_bbox, encode_bbox, patch_bbox_translate};
pub use fild::{FildPayload, FillColor, decode_fild, patch_fild_cmyk};
pub use font::{FontPayload, decode_font};
pub use loda::{
    LodaGeometry, LodaObjectKind, LodaOutline, LodaPayload, PATH_ATTR_CLOSE, PathCommand,
    PathCoordType, PathPoint, PointI32, decode_loda, extract_embedded_font_family, path_commands,
    patch_loda_fill_cmyk, patch_loda_outline_width,
};
pub use object_meta::{
    BitmapsHeader, BboxQuad, FillTransform, FlagsPayload, LinkRecord, ObBoxes, SpriteIdPayload,
    UsdnPayload, decode_fill_transform, decode_flags, decode_link_record, decode_obbx,
    decode_sprite_id, decode_usdn, parse_bitmaps_header,
};
pub use outl::{OUTLINE_UNITS_PER_POINT, OutlPayload, decode_outl, patch_outl_color, patch_outl_width};
pub use spnd::{SpndPayload, decode_spnd_record};
pub use stlt::{StltPayload, decode_stlt};
pub use trfd::{
    AffineMatrix, TRFD_MATRIX_OFFSET, TrfdPayload, UNITS_PER_INCH, UNITS_PER_MM, decode_trfd,
    encode_trfd, mm_to_units, patch_trfd_matrix, units_to_mm,
};
pub use txsm::{TxsmEncoding, TxsmPayload, TxsmString, decode_txsm};
pub use txtj::{TxtjPayload, decode_txtj};
pub use utf16::extract_utf16le_strings;

use crate::indirection::{IndirectedChunk, STREAM_IMMEDIATE, StreamTarget, slice_stream};
use cdr_core::Confidence;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Result of decoding one indirection target payload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DecodedPayload {
    /// Font table record (`font`).
    Font(FontPayload),
    /// Axis-aligned box as four `i32` values (`bbox`).
    BBox(BboxPayload),
    /// Fill descriptor (`fild`).
    Fild(FildPayload),
    /// Outline / stroke descriptor (`outl`).
    Outl(OutlPayload),
    /// Object / layer data (`loda`) — structural summary.
    Loda(LodaPayload),
    /// Transform descriptor (`trfd`).
    Trfd(TrfdPayload),
    /// Style table record (`stlt`).
    Stlt(StltPayload),
    /// Text story blob (`txsm`).
    Txsm(TxsmPayload),
    /// Immediate text/style index (`spnd`).
    Spnd(SpndPayload),
    /// Text-adjacent UTF-16 code-unit table (`txtj`).
    Txtj(TxtjPayload),
    /// Not decoded; raw slice kept for research.
    Raw {
        /// Chunk FourCC.
        chunk_id: String,
        /// Hex preview (truncated).
        hex_preview: String,
        /// UTF-16LE strings found in the blob.
        strings: Vec<String>,
    },
}

/// Decode a payload for an indirection when a decoder exists.
pub fn decode_payload(chunk_id: &str, bytes: &[u8]) -> (DecodedPayload, Confidence) {
    let id = chunk_id.trim();
    match id {
        "font" => match decode_font(bytes) {
            Ok(font) => (DecodedPayload::Font(font), Confidence::Likely),
            Err(_) => raw(chunk_id, bytes, Confidence::Hypothesis),
        },
        "bbox" => match decode_bbox(bytes) {
            Ok(bbox) => (DecodedPayload::BBox(bbox), Confidence::Hypothesis),
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        "fild" => match decode_fild(bytes) {
            Ok(fild) => {
                let conf = if fild.color.is_some() {
                    Confidence::Likely
                } else {
                    Confidence::Hypothesis
                };
                (DecodedPayload::Fild(fild), conf)
            }
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        "outl" => match decode_outl(bytes) {
            Ok(outl) => {
                let conf = if outl.width_raw.is_some() {
                    Confidence::Likely
                } else {
                    Confidence::Hypothesis
                };
                (DecodedPayload::Outl(outl), conf)
            }
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        "loda" => match decode_loda(bytes) {
            Ok(loda) => {
                let conf = if loda.declared_size.is_some() {
                    Confidence::Hypothesis
                } else {
                    Confidence::Unknown
                };
                (DecodedPayload::Loda(loda), conf)
            }
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        "trfd" => match decode_trfd(bytes) {
            Ok(trfd) => {
                let conf = if trfd.matrix().is_some() {
                    Confidence::Likely
                } else {
                    Confidence::Hypothesis
                };
                (DecodedPayload::Trfd(trfd), conf)
            }
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        "stlt" => match decode_stlt(bytes) {
            Ok(stlt) => {
                let conf = if stlt.font_size_pt.is_some() {
                    Confidence::Likely
                } else {
                    Confidence::Hypothesis
                };
                (DecodedPayload::Stlt(stlt), conf)
            }
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        "txsm" => match decode_txsm(bytes) {
            Ok(txsm) => {
                let conf = if txsm.strings.is_empty() {
                    Confidence::Hypothesis
                } else {
                    Confidence::Likely
                };
                (DecodedPayload::Txsm(txsm), conf)
            }
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        "txtj" => match decode_txtj(bytes) {
            Ok(txtj) => {
                let conf = if txtj.field == 81 && !txtj.code_units.is_empty() {
                    Confidence::Hypothesis
                } else {
                    Confidence::Unknown
                };
                (DecodedPayload::Txtj(txtj), conf)
            }
            Err(_) => raw(chunk_id, bytes, Confidence::Unknown),
        },
        _ => raw(chunk_id, bytes, Confidence::Unknown),
    }
}

fn raw(chunk_id: &str, bytes: &[u8], confidence: Confidence) -> (DecodedPayload, Confidence) {
    (
        DecodedPayload::Raw {
            chunk_id: chunk_id.to_owned(),
            hex_preview: hex_preview(bytes, 32),
            strings: extract_utf16le_strings(bytes, 2),
        },
        confidence,
    )
}

/// Decode every indirection that has a resolvable stream buffer.
///
/// Immediate `spnd` descriptors are decoded from the size-16 record itself
/// (no stream slice).
pub fn decode_indirected_chunks(
    chunks: &[IndirectedChunk],
    streams: &StreamBuffers<'_>,
) -> Vec<DecodedIndirection> {
    let mut out = Vec::new();
    for chunk in chunks {
        if chunk.chunk_id.trim() == "spnd" {
            if let Ok(spnd) = decode_spnd_record(&chunk.record) {
                out.push(DecodedIndirection {
                    chunk_id: chunk.chunk_id.clone(),
                    chunk_offset: chunk.chunk_offset,
                    stream_id: chunk.record.stream_id,
                    size: chunk.record.size,
                    offset: chunk.record.offset,
                    confidence: Confidence::Hypothesis,
                    payload: DecodedPayload::Spnd(spnd),
                });
            }
            continue;
        }
        let Some(bytes) = streams.slice_for(chunk) else {
            continue;
        };
        let (payload, confidence) = decode_payload(&chunk.chunk_id, bytes);
        out.push(DecodedIndirection {
            chunk_id: chunk.chunk_id.clone(),
            chunk_offset: chunk.chunk_offset,
            stream_id: chunk.record.stream_id,
            size: chunk.record.size,
            offset: chunk.record.offset,
            confidence,
            payload,
        });
    }
    out
}

/// One decoded indirection for reports / CLI.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DecodedIndirection {
    /// Chunk FourCC.
    pub chunk_id: String,
    /// Offset of the descriptor in `root.dat`.
    pub chunk_offset: u64,
    /// Stream id from the descriptor.
    pub stream_id: u32,
    /// Payload size.
    pub size: u32,
    /// Payload offset in the stream.
    pub offset: u32,
    /// Decode confidence.
    pub confidence: Confidence,
    /// Decoded content.
    pub payload: DecodedPayload,
}

/// Borrowed stream buffers keyed by archive path (`content/data/...`).
#[derive(Debug, Clone, Default)]
pub struct StreamBuffers<'a> {
    /// Map of archive-relative path → bytes.
    pub by_path: BTreeMap<String, &'a [u8]>,
}

impl<'a> StreamBuffers<'a> {
    /// Build buffers from a `dataFileList` + loaded file contents.
    ///
    /// `files` values are keyed by basename (as in the list) or full
    /// `content/data/...` path.
    pub fn from_data_files(
        data_file_list: &[String],
        files: &BTreeMap<String, &'a [u8]>,
    ) -> Self {
        let mut by_path = BTreeMap::new();
        for basename in data_file_list {
            let path = format!("content/data/{basename}");
            if let Some(bytes) = files.get(basename).or_else(|| files.get(&path)) {
                by_path.insert(path, *bytes);
            }
        }
        // Also keep any explicitly provided full paths.
        for (key, bytes) in files {
            if key.starts_with("content/data/") {
                by_path.entry(key.clone()).or_insert(*bytes);
            }
        }
        Self { by_path }
    }

    /// Convenience for common ZCF layout without Bitmaps.
    pub fn from_parts(
        data1: Option<&'a [u8]>,
        page1: Option<&'a [u8]>,
        master_page: Option<&'a [u8]>,
        bitmaps: Option<&'a [u8]>,
    ) -> Self {
        let mut by_path = BTreeMap::new();
        if let Some(b) = data1 {
            by_path.insert("content/data/data1.dat".into(), b);
        }
        if let Some(b) = page1 {
            by_path.insert("content/data/page1.dat".into(), b);
        }
        if let Some(b) = master_page {
            by_path.insert("content/data/masterPage.dat".into(), b);
        }
        if let Some(b) = bitmaps {
            by_path.insert("content/data/Bitmaps.dat".into(), b);
        }
        Self { by_path }
    }

    /// Slice bytes for an indirection using its resolved target path.
    pub fn slice_for(&self, chunk: &IndirectedChunk) -> Option<&'a [u8]> {
        if chunk.record.stream_id == STREAM_IMMEDIATE {
            return None;
        }
        let path = match &chunk.target {
            StreamTarget::ExternalPath(p) | StreamTarget::Numbered { path: Some(p), .. } => p,
            StreamTarget::Numbered { path: None, id } => {
                // Last-resort legacy guess when list was missing at collect time.
                return self.slice_legacy(*id, &chunk.record);
            }
            StreamTarget::Immediate | StreamTarget::Unknown { .. } => return None,
        };
        let stream = self.by_path.get(path)?;
        slice_stream(&chunk.record, stream).ok()
    }

    fn slice_legacy(
        &self,
        stream_id: u32,
        record: &crate::indirection::IndirectionRecord,
    ) -> Option<&'a [u8]> {
        let path = match stream_id {
            0 => self
                .by_path
                .get("content/data/Bitmaps.dat")
                .or_else(|| self.by_path.get("content/data/data1.dat"))?,
            1 => self.by_path.get("content/data/data1.dat")?,
            2 => self
                .by_path
                .get("content/data/page1.dat")
                .or_else(|| self.by_path.get("content/data/masterPage.dat"))?,
            3 => self.by_path.get("content/data/page1.dat")?,
            _ => return None,
        };
        slice_stream(record, path).ok()
    }
}

fn hex_preview(bytes: &[u8], max: usize) -> String {
    bytes
        .iter()
        .take(max)
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(" ")
}
