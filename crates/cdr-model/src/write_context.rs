//! Retained ZIP payloads for lossless [`crate::Document::write`] / future DAT patch.

use cdr_container::PackEntry;
use cdr_core::{Error, Result};

/// In-memory copy of archive entry payloads (source ZIP index order).
///
/// Enables write without reopening the source file and surgical
/// [`Self::replace_payload`] before pack.
#[derive(Debug, Clone)]
pub struct ArchiveWriteContext {
    entries: Vec<PackEntry>,
}

impl ArchiveWriteContext {
    /// Wrap retained pack entries (must include a valid `mimetype`).
    pub fn new(entries: Vec<PackEntry>) -> Self {
        Self { entries }
    }

    /// Borrow the retained entries (ZIP index order).
    pub fn entries(&self) -> &[PackEntry] {
        &self.entries
    }

    /// Number of ZIP entries (files + directory markers).
    pub fn entry_count(&self) -> usize {
        self.entries.len()
    }

    /// Total uncompressed payload bytes (directories count as 0).
    pub fn total_payload_bytes(&self) -> u64 {
        self.entries
            .iter()
            .filter(|e| !e.is_dir)
            .map(|e| e.data.len() as u64)
            .sum()
    }

    /// Uncompressed payload for a file entry, if present.
    pub fn payload(&self, path: &str) -> Option<&[u8]> {
        self.entries
            .iter()
            .find(|e| !e.is_dir && e.name == path)
            .map(|e| e.data.as_slice())
    }

    /// Mutable uncompressed payload for a file entry, if present.
    pub fn payload_mut(&mut self, path: &str) -> Option<&mut Vec<u8>> {
        self.entries
            .iter_mut()
            .find(|e| !e.is_dir && e.name == path)
            .map(|e| &mut e.data)
    }

    /// Replace the uncompressed payload of an existing file entry.
    ///
    /// Does not rename or add entries. Used for surgical patch once DAT
    /// writers can mutate retained buffers.
    pub fn replace_payload(&mut self, path: &str, data: impl Into<Vec<u8>>) -> Result<()> {
        let data = data.into();
        let entry = self
            .entries
            .iter_mut()
            .find(|e| !e.is_dir && e.name == path)
            .ok_or_else(|| Error::MissingEntry(path.to_owned()))?;
        entry.data = data;
        Ok(())
    }
}
