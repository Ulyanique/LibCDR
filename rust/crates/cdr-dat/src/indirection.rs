//! Size-16 indirection records used by ZCF `root.dat` leaf chunks.
//!
//! # Layout (Likely / partially Verified)
//!
//! ```text
//! u32 stream_id
//! u32 size
//! u32 offset
//! u32 reserved   // usually 0
//! ```
//!
//! Observed mappings (see `docs/BinaryFormat.md`):
//!
//! - `stream_id == 0xFFFFFFFF` — special / immediate (e.g. `vrsn` carries CoreVersion)
//! - otherwise `stream_id` is an index into `content/dataFileList.dat`
//!   (basenames under `content/data/`) — **Verified** on `test.cdr` and `re*.cdr`

use crate::reader::BinaryReader;
use cdr_core::{Confidence, Error, Result};
use serde::{Deserialize, Serialize};

/// Sentinel used for immediate / non-stream records.
pub const STREAM_IMMEDIATE: u32 = 0xFFFF_FFFF;

/// Parsed 16-byte indirection / descriptor record.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndirectionRecord {
    /// Stream identifier (see module docs).
    pub stream_id: u32,
    /// Byte length of the referenced region (or type-specific meaning when immediate).
    pub size: u32,
    /// Byte offset into the stream (or immediate value when `stream_id == STREAM_IMMEDIATE`).
    pub offset: u32,
    /// Usually zero; preserved verbatim.
    pub reserved: u32,
}

impl IndirectionRecord {
    /// Parse exactly 16 little-endian bytes.
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        if bytes.len() != 16 {
            return Err(Error::binary(
                0,
                format!("indirection record must be 16 bytes, got {}", bytes.len()),
            ));
        }
        let mut reader = BinaryReader::new(bytes);
        Ok(Self {
            stream_id: reader.read_u32_le()?,
            size: reader.read_u32_le()?,
            offset: reader.read_u32_le()?,
            reserved: reader.read_u32_le()?,
        })
    }

    /// Serialize back to 16 bytes (for future round-trips).
    pub fn to_bytes(self) -> [u8; 16] {
        let mut out = [0u8; 16];
        out[0..4].copy_from_slice(&self.stream_id.to_le_bytes());
        out[4..8].copy_from_slice(&self.size.to_le_bytes());
        out[8..12].copy_from_slice(&self.offset.to_le_bytes());
        out[12..16].copy_from_slice(&self.reserved.to_le_bytes());
        out
    }

    /// Returns `true` when this looks like an immediate/special descriptor.
    pub fn is_immediate(&self) -> bool {
        self.stream_id == STREAM_IMMEDIATE
    }

    /// Inclusive end offset (`offset + size`), if no overflow.
    pub fn end(&self) -> Option<u64> {
        u64::from(self.offset).checked_add(u64::from(self.size))
    }

    /// Human summary.
    pub fn summary(&self) -> String {
        if self.is_immediate() {
            format!(
                "immediate size={} value={} reserved={}",
                self.size, self.offset, self.reserved
            )
        } else {
            format!(
                "stream={} size={} offset=0x{:08X} reserved={}",
                self.stream_id, self.size, self.offset, self.reserved
            )
        }
    }
}

/// How we interpret a stream id (research-facing, not a full filesystem map).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamTarget {
    /// Immediate value packed into the record itself.
    Immediate,
    /// External archive path (e.g. Bitmaps.dat).
    ExternalPath(String),
    /// Numbered stream inside `content/data/` (data1, pageN, …).
    Numbered {
        /// Stream id from the record.
        id: u32,
        /// Resolved path when known.
        path: Option<String>,
    },
    /// Not yet mapped.
    Unknown {
        /// Raw stream id.
        id: u32,
    },
}

/// Parse `content/dataFileList.dat` (newline-separated basenames).
pub fn parse_data_file_list(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| line.to_owned())
        .collect()
}

/// Archive path for a `dataFileList` basename.
pub fn data_file_path(basename: &str) -> String {
    format!("content/data/{basename}")
}

/// Resolve a stream id via `dataFileList` when available.
///
/// Without a file list, falls back to legacy heuristics (kept for standalone
/// `root.dat` inspection). Prefer [`resolve_stream_target_with_list`].
pub fn resolve_stream_target(stream_id: u32, chunk_id: &str) -> (StreamTarget, Confidence) {
    resolve_stream_target_with_list(stream_id, chunk_id, None)
}

/// Resolve a stream id using an optional `dataFileList` basename table.
pub fn resolve_stream_target_with_list(
    stream_id: u32,
    chunk_id: &str,
    data_file_list: Option<&[String]>,
) -> (StreamTarget, Confidence) {
    if stream_id == STREAM_IMMEDIATE {
        return (StreamTarget::Immediate, Confidence::Likely);
    }

    if let Some(list) = data_file_list {
        let idx = stream_id as usize;
        if let Some(basename) = list.get(idx) {
            let path = data_file_path(basename);
            // Keep ExternalPath for Bitmaps so older callers/tests still match.
            if basename.eq_ignore_ascii_case("Bitmaps.dat") || chunk_id.trim() == "bmp" {
                return (StreamTarget::ExternalPath(path), Confidence::Verified);
            }
            return (
                StreamTarget::Numbered {
                    id: stream_id,
                    path: Some(path),
                },
                Confidence::Verified,
            );
        }
        return (StreamTarget::Unknown { id: stream_id }, Confidence::Unknown);
    }

    // Legacy fallback when dataFileList is unavailable.
    match stream_id {
        0 if chunk_id.trim() == "bmp" => (
            StreamTarget::ExternalPath("content/data/Bitmaps.dat".into()),
            Confidence::Likely,
        ),
        0 => (
            StreamTarget::Numbered {
                id: 0,
                path: Some("content/data/data1.dat".into()),
            },
            Confidence::Hypothesis,
        ),
        1 => (
            StreamTarget::Numbered {
                id: 1,
                path: Some("content/data/data1.dat".into()),
            },
            Confidence::Hypothesis,
        ),
        2 => (
            StreamTarget::Numbered {
                id: 2,
                path: Some("content/data/page1.dat".into()),
            },
            Confidence::Hypothesis,
        ),
        id => (StreamTarget::Unknown { id }, Confidence::Unknown),
    }
}

/// A leaf chunk paired with its parsed indirection (when size == 16).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndirectedChunk {
    /// Chunk FourCC.
    pub chunk_id: String,
    /// Absolute offset of the chunk header.
    pub chunk_offset: u64,
    /// Parsed record.
    pub record: IndirectionRecord,
    /// Resolved stream target.
    pub target: StreamTarget,
    /// Confidence for the target mapping.
    pub confidence: Confidence,
}

/// Extract all size-16 leaf indirections from a RIFF tree + underlying bytes.
pub fn collect_indirections(
    root: &crate::chunk::Chunk,
    data: &[u8],
) -> Result<Vec<IndirectedChunk>> {
    collect_indirections_with_list(root, data, None)
}

/// Like [`collect_indirections`], resolving streams via `dataFileList`.
pub fn collect_indirections_with_list(
    root: &crate::chunk::Chunk,
    data: &[u8],
    data_file_list: Option<&[String]>,
) -> Result<Vec<IndirectedChunk>> {
    let mut out = Vec::new();
    for chunk in root.walk() {
        if chunk.kind != crate::chunk::ChunkKind::Leaf || chunk.data_len != 16 {
            continue;
        }
        let start = chunk.data_offset as usize;
        let end = start + 16;
        if end > data.len() {
            return Err(Error::binary(
                chunk.data_offset,
                "indirection payload out of bounds",
            ));
        }
        let record = IndirectionRecord::parse(&data[start..end])?;
        let (target, confidence) =
            resolve_stream_target_with_list(record.stream_id, &chunk.id, data_file_list);
        out.push(IndirectedChunk {
            chunk_id: chunk.id.clone(),
            chunk_offset: chunk.offset,
            record,
            target,
            confidence,
        });
    }
    Ok(out)
}

/// Validate that numbered/external indirections fit inside provided stream bytes.
pub fn validate_against_stream(record: &IndirectionRecord, stream: &[u8]) -> Result<()> {
    let end = record
        .end()
        .ok_or_else(|| Error::binary(0, "offset+size overflow"))?;
    if end > stream.len() as u64 {
        return Err(Error::binary(
            u64::from(record.offset),
            format!(
                "region [{}, {}) exceeds stream length {}",
                record.offset,
                end,
                stream.len()
            ),
        ));
    }
    Ok(())
}

/// Slice bytes for a resolved indirection from a stream buffer.
pub fn slice_stream<'a>(record: &IndirectionRecord, stream: &'a [u8]) -> Result<&'a [u8]> {
    validate_against_stream(record, stream)?;
    let start = record.offset as usize;
    let end = start + record.size as usize;
    Ok(&stream[start..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_roundtrips() {
        let raw = [
            0x01, 0x00, 0x00, 0x00, // stream 1
            0x28, 0x01, 0x00, 0x00, // size 296
            0xAE, 0x56, 0x00, 0x00, // offset
            0x00, 0x00, 0x00, 0x00,
        ];
        let rec = IndirectionRecord::parse(&raw).unwrap();
        assert_eq!(rec.stream_id, 1);
        assert_eq!(rec.size, 296);
        assert_eq!(rec.to_bytes(), raw);
    }

    #[test]
    fn vrsn_immediate_core_version() {
        // From test.cdr: FF FF FF FF | 02 00 00 00 | 28 0A 00 00 | 00 00 00 00
        let raw = [
            0xFF, 0xFF, 0xFF, 0xFF, 0x02, 0x00, 0x00, 0x00, 0x28, 0x0A, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00,
        ];
        let rec = IndirectionRecord::parse(&raw).unwrap();
        assert!(rec.is_immediate());
        assert_eq!(rec.offset, 2600);
    }
}
