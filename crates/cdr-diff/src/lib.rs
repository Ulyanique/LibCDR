//! Archive and binary comparison helpers.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

use cdr_container::Archive;
use cdr_core::Result;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// Result of comparing two archives.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveDiff {
    /// Paths only in the left archive.
    pub only_left: Vec<String>,
    /// Paths only in the right archive.
    pub only_right: Vec<String>,
    /// Paths present in both with identical bytes.
    pub identical: Vec<String>,
    /// Paths present in both with different bytes.
    pub changed: Vec<EntryChange>,
}

/// A changed archive entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntryChange {
    /// Entry path.
    pub path: String,
    /// Left size.
    pub left_size: u64,
    /// Right size.
    pub right_size: u64,
    /// First differing byte offset, if both non-empty.
    pub first_diff_offset: Option<u64>,
    /// Number of differing bytes (sampled / exact for small files).
    pub differing_bytes: u64,
}

/// Byte-level diff summary for two buffers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BytesDiff {
    /// Left length.
    pub left_len: usize,
    /// Right length.
    pub right_len: usize,
    /// First differing offset.
    pub first_diff_offset: Option<u64>,
    /// Count of differing positions in the overlapping prefix.
    pub differing_bytes: u64,
    /// Absolute length delta.
    pub length_delta: i64,
}

/// Compare two CDR files on disk.
pub fn diff_files(left: impl AsRef<Path>, right: impl AsRef<Path>) -> Result<ArchiveDiff> {
    let mut a = Archive::open(left)?;
    let mut b = Archive::open(right)?;
    diff_archives(&mut a, &mut b)
}

/// Compare two open archives.
pub fn diff_archives(left: &mut Archive, right: &mut Archive) -> Result<ArchiveDiff> {
    let left_map: BTreeMap<_, _> = left
        .entries()
        .iter()
        .map(|e| (e.path.clone(), e.size))
        .collect();
    let right_map: BTreeMap<_, _> = right
        .entries()
        .iter()
        .map(|e| (e.path.clone(), e.size))
        .collect();

    let left_keys: BTreeSet<_> = left_map.keys().cloned().collect();
    let right_keys: BTreeSet<_> = right_map.keys().cloned().collect();

    let only_left: Vec<_> = left_keys.difference(&right_keys).cloned().collect();
    let only_right: Vec<_> = right_keys.difference(&left_keys).cloned().collect();

    let mut identical = Vec::new();
    let mut changed = Vec::new();

    for path in left_keys.intersection(&right_keys) {
        let lb = left.read(path)?;
        let rb = right.read(path)?;
        if lb == rb {
            identical.push(path.clone());
        } else {
            let bd = diff_bytes(&lb, &rb);
            changed.push(EntryChange {
                path: path.clone(),
                left_size: left_map[path],
                right_size: right_map[path],
                first_diff_offset: bd.first_diff_offset,
                differing_bytes: bd.differing_bytes,
            });
        }
    }

    Ok(ArchiveDiff {
        only_left,
        only_right,
        identical,
        changed,
    })
}

/// Compare two byte buffers.
pub fn diff_bytes(left: &[u8], right: &[u8]) -> BytesDiff {
    let min = left.len().min(right.len());
    let mut first = None;
    let mut differing = 0u64;
    for i in 0..min {
        if left[i] != right[i] {
            if first.is_none() {
                first = Some(i as u64);
            }
            differing += 1;
        }
    }
    differing += left.len().abs_diff(right.len()) as u64;
    BytesDiff {
        left_len: left.len(),
        right_len: right.len(),
        first_diff_offset: first.or(if left.len() != right.len() {
            Some(min as u64)
        } else {
            None
        }),
        differing_bytes: differing,
        length_delta: right.len() as i64 - left.len() as i64,
    }
}

impl ArchiveDiff {
    /// Human-readable report.
    pub fn render(&self) -> String {
        let mut lines = Vec::new();
        lines.push("Archive diff".into());
        lines.push(format!("  identical: {}", self.identical.len()));
        lines.push(format!("  changed:   {}", self.changed.len()));
        lines.push(format!("  only left: {}", self.only_left.len()));
        lines.push(format!("  only right:{}", self.only_right.len()));
        for path in &self.only_left {
            lines.push(format!("  - {path}"));
        }
        for path in &self.only_right {
            lines.push(format!("  + {path}"));
        }
        for change in &self.changed {
            lines.push(format!(
                "  ~ {}  (left={} right={} first_diff={:?} differing={})",
                change.path,
                change.left_size,
                change.right_size,
                change.first_diff_offset,
                change.differing_bytes
            ));
        }
        lines.join("\n")
    }
}
