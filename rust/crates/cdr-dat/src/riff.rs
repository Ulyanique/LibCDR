//! RIFF file walker for Corel `.dat` payloads.
//!
//! # Verified
//!
//! Observed root.dat / page*.dat begin with:
//!
//! ```text
//! RIFF <size> CDRT ...
//! ```
//!
//! Confidence: **Verified** against multiple ZCF samples in `samples/`.

use crate::chunk::{Chunk, ChunkKind};
use crate::reader::BinaryReader;
use cdr_core::{Error, Result};
use serde::{Deserialize, Serialize};

/// A parsed RIFF stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RiffFile {
    /// Absolute path or logical name of the source, if known.
    pub source: Option<String>,
    /// Total byte length.
    pub len: u64,
    /// Root chunk (typically `RIFF` / `CDRT`).
    pub root: Chunk,
}

impl RiffFile {
    /// Parse RIFF structure from bytes.
    pub fn parse(data: &[u8]) -> Result<Self> {
        Self::parse_named(data, None)
    }

    /// Parse RIFF structure and attach a source label.
    pub fn parse_named(data: &[u8], source: Option<String>) -> Result<Self> {
        if data.len() < 12 {
            return Err(Error::binary(0, "buffer too small for RIFF header"));
        }
        if &data[0..4] != b"RIFF" {
            return Err(Error::binary(0, "missing RIFF magic"));
        }
        let root = walk_riff(data)?;
        if root.id != "RIFF" {
            return Err(Error::binary(
                0,
                format!("expected RIFF root, got '{}'", root.id),
            ));
        }
        Ok(Self {
            source,
            len: data.len() as u64,
            root,
        })
    }

    /// Render chunk tree.
    pub fn tree(&self) -> String {
        self.root.render_tree()
    }

    /// Flatten all chunks.
    pub fn chunks(&self) -> Vec<&Chunk> {
        self.root.walk().collect()
    }

    /// Count chunks by FourCC id.
    pub fn id_histogram(&self) -> Vec<(String, usize)> {
        let mut map = std::collections::BTreeMap::<String, usize>::new();
        for chunk in self.root.walk() {
            *map.entry(chunk.id.clone()).or_default() += 1;
            if let Some(form) = &chunk.form_type {
                let key = format!("{}:{}", chunk.id, form);
                *map.entry(key).or_default() += 1;
            }
        }
        map.into_iter().collect()
    }

    /// Collect size-16 indirection records from this RIFF tree.
    pub fn indirections(&self, data: &[u8]) -> Result<Vec<crate::indirection::IndirectedChunk>> {
        crate::indirection::collect_indirections(&self.root, data)
    }

    /// Resolve the `cdr:CoreVersion` from the root form type (e.g. `CDRT` → `2600`).
    ///
    /// Uses the corpus-verified [`crate::core_version_for_form_type`] mapping.
    /// Returns `None` for non-`CDR*` forms or unknown revision letters.
    pub fn format_version(&self) -> Option<u32> {
        self.root.form_type.as_deref().and_then(crate::core_version_for_form_type)
    }

    /// Collect indirections, resolving streams via `dataFileList` basenames.
    pub fn indirections_with_list(
        &self,
        data: &[u8],
        data_file_list: &[String],
    ) -> Result<Vec<crate::indirection::IndirectedChunk>> {
        crate::indirection::collect_indirections_with_list(&self.root, data, Some(data_file_list))
    }
}

/// Walk a RIFF buffer and return the root chunk.
pub fn walk_riff(data: &[u8]) -> Result<Chunk> {
    let mut reader = BinaryReader::new(data);
    parse_chunk(&mut reader, data.len())
}

fn parse_chunk(reader: &mut BinaryReader<'_>, hard_end: usize) -> Result<Chunk> {
    let offset = reader.position() as u64;
    if reader.remaining() < 8 {
        return Err(Error::binary(offset, "truncated chunk header"));
    }

    let id_bytes = reader.read_fourcc()?;
    let size = reader.read_u32_le()?;
    let id = Chunk::fourcc_string(&id_bytes);

    let header_end = reader.position();
    let payload_end = header_end
        .checked_add(size as usize)
        .ok_or_else(|| Error::binary(offset, "chunk size overflow"))?;

    if payload_end > hard_end || payload_end > reader.data().len() {
        return Err(Error::binary(
            offset,
            format!(
                "chunk '{id}' size {size} exceeds bounds (end={payload_end}, hard_end={hard_end})"
            ),
        ));
    }

    let is_container = id == "RIFF" || id == "LIST";
    if is_container {
        if size < 4 {
            return Err(Error::binary(
                offset,
                format!("container '{id}' missing form type"),
            ));
        }
        let form_bytes = reader.read_fourcc()?;
        let form_type = Chunk::fourcc_string(&form_bytes);
        let data_offset = reader.position() as u64;
        let list_end = payload_end;
        let mut children = Vec::new();

        while reader.position() + 8 <= list_end {
            let child = parse_chunk(reader, list_end)?;
            // RIFF pads odd-sized chunks to word boundary.
            if child.size % 2 == 1 && reader.position() < list_end {
                let _ = reader.skip(1);
            }
            children.push(child);
        }

        // Align to declared payload end.
        if reader.position() < payload_end {
            reader.seek(payload_end)?;
        }
        if size % 2 == 1 && reader.position() < hard_end && reader.position() < reader.data().len()
        {
            let _ = reader.skip(1);
        }

        Ok(Chunk {
            offset,
            id,
            form_type: Some(form_type),
            size,
            kind: if id_bytes == *b"RIFF" {
                ChunkKind::Riff
            } else {
                ChunkKind::List
            },
            children,
            data_offset,
            data_len: size as u64 - 4,
            indirection: None,
        })
    } else {
        let data_offset = reader.position() as u64;
        let payload = reader.slice(data_offset as usize, size as usize)?;
        let indirection = if size == 16 {
            crate::indirection::IndirectionRecord::parse(payload).ok()
        } else {
            None
        };
        reader.seek(payload_end)?;
        if size % 2 == 1 && reader.position() < hard_end && reader.position() < reader.data().len()
        {
            let _ = reader.skip(1);
        }
        Ok(Chunk {
            offset,
            id,
            form_type: None,
            size,
            kind: ChunkKind::Leaf,
            children: Vec::new(),
            data_offset,
            data_len: size as u64,
            indirection,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_minimal_riff() {
        // RIFF size=4 CDRT  (empty form)
        let data = b"RIFF\x04\x00\x00\x00CDRT";
        let riff = RiffFile::parse(data).expect("parse");
        assert_eq!(riff.root.id, "RIFF");
        assert_eq!(riff.root.form_type.as_deref(), Some("CDRT"));
    }
}
