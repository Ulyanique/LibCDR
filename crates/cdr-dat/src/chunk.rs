//! Chunk abstractions for RIFF-like binary structures.

use crate::indirection::IndirectionRecord;
use serde::{Deserialize, Serialize};

/// Classification of a RIFF chunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChunkKind {
    /// Top-level `RIFF` form.
    Riff,
    /// `LIST` container.
    List,
    /// Leaf chunk with opaque payload.
    Leaf,
}

/// A single RIFF chunk (possibly nested via children for LIST/RIFF).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Chunk {
    /// Absolute offset of the chunk header (id).
    pub offset: u64,
    /// FourCC identifier (e.g. `RIFF`, `LIST`, `vrsn`, `doc `).
    pub id: String,
    /// For `RIFF`/`LIST`, the form/list type FourCC.
    pub form_type: Option<String>,
    /// Declared payload size (excludes id+size, includes form type for LIST/RIFF).
    pub size: u32,
    /// Chunk classification.
    pub kind: ChunkKind,
    /// Nested children for container chunks.
    pub children: Vec<Chunk>,
    /// Absolute offset where payload bytes begin.
    pub data_offset: u64,
    /// Payload length in bytes (excluding padding).
    pub data_len: u64,
    /// Parsed size-16 indirection when applicable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub indirection: Option<IndirectionRecord>,
}

impl Chunk {
    /// Format FourCC bytes as a display string (spaces preserved).
    pub fn fourcc_string(bytes: &[u8; 4]) -> String {
        bytes
            .iter()
            .map(|&b| {
                if (0x20..=0x7e).contains(&b) {
                    b as char
                } else {
                    '.'
                }
            })
            .collect()
    }

    /// Total number of nodes in this subtree (including self).
    pub fn node_count(&self) -> usize {
        1 + self.children.iter().map(Self::node_count).sum::<usize>()
    }

    /// Depth-first iterator over all chunks.
    pub fn walk(&self) -> ChunkWalk<'_> {
        ChunkWalk { stack: vec![self] }
    }

    /// Render an indented tree.
    pub fn render_tree(&self) -> String {
        let mut lines = Vec::new();
        render(self, 0, &mut lines);
        lines.join("\n")
    }
}

fn render(chunk: &Chunk, depth: usize, lines: &mut Vec<String>) {
    let indent = "  ".repeat(depth);
    let form = chunk
        .form_type
        .as_ref()
        .map(|f| format!(" '{f}'"))
        .unwrap_or_default();
    let indir = chunk
        .indirection
        .as_ref()
        .map(|r| format!("  → {}", r.summary()))
        .unwrap_or_default();
    lines.push(format!(
        "{indent}{id}{form}  size={size}  @0x{offset:08X}{indir}",
        id = chunk.id,
        size = chunk.size,
        offset = chunk.offset
    ));
    for child in &chunk.children {
        render(child, depth + 1, lines);
    }
}

/// Depth-first walker.
pub struct ChunkWalk<'a> {
    stack: Vec<&'a Chunk>,
}

impl<'a> Iterator for ChunkWalk<'a> {
    type Item = &'a Chunk;

    fn next(&mut self) -> Option<Self::Item> {
        let node = self.stack.pop()?;
        for child in node.children.iter().rev() {
            self.stack.push(child);
        }
        Some(node)
    }
}
