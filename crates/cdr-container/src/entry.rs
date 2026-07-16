//! Archive entry metadata.

use crate::filetype::{EntryKind, detect_entry_kind};
use serde::{Deserialize, Serialize};

/// Metadata for a single entry inside a Corel ZIP container.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveEntry {
    /// Path inside the archive using `/` separators.
    pub path: String,
    /// Uncompressed size in bytes.
    pub size: u64,
    /// Compressed size in bytes.
    pub compressed_size: u64,
    /// Whether the entry is a directory marker.
    pub is_dir: bool,
    /// Detected content kind (path heuristic unless deep-classified).
    pub kind: EntryKind,
}

impl ArchiveEntry {
    /// Build an entry using path-only kind detection.
    pub fn new(path: impl Into<String>, size: u64, compressed_size: u64, is_dir: bool) -> Self {
        let path = path.into();
        let kind = detect_entry_kind(&path, None, is_dir);
        Self {
            path,
            size,
            compressed_size,
            is_dir,
            kind,
        }
    }

    /// Refine kind using content bytes.
    pub fn classify_with_bytes(&mut self, bytes: &[u8]) {
        self.kind = detect_entry_kind(&self.path, Some(bytes), self.is_dir);
    }

    /// File name component of the path.
    pub fn file_name(&self) -> &str {
        self.path.rsplit('/').next().unwrap_or(self.path.as_str())
    }

    /// Parent directory path, if any.
    pub fn parent(&self) -> Option<&str> {
        self.path.rsplit_once('/').map(|(parent, _)| parent)
    }

    /// Returns `true` if the path ends with `.dat` (case-insensitive).
    pub fn is_dat(&self) -> bool {
        self.path.to_ascii_lowercase().ends_with(".dat")
    }

    /// Returns `true` if the path ends with `.xml` (case-insensitive).
    pub fn is_xml(&self) -> bool {
        self.path.to_ascii_lowercase().ends_with(".xml")
    }

    /// Returns `true` if the entry lives under `previews/`.
    pub fn is_preview(&self) -> bool {
        self.path.starts_with("previews/")
    }
}
