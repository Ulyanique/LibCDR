//! Per-generation CorelDRAW format adapters.
//!
//! # Purpose
//!
//! A CorelDRAW file's on-disk layout depends on its file-format generation,
//! identified by the `cdr:CoreVersion` metadata value (see
//! [`cdr_dat::format_version`] and `knowledge/CH00025`). This crate provides a
//! small dispatch layer so parsers, the container layer and future writers can
//! branch on the generation through one stable API instead of hand-rolled
//! `if core_version == 1500 { … }` checks scattered across the codebase.
//!
//! # Verified
//!
//! - CorelDRAW X7 (`CoreVersion` 1500, form `CDRF`) stores the RIFF stream at
//!   `content/riffData.cdr` and has **no** `content/data/` +
//!   `content/dataFileList.dat` (no size-16 stream-indirection model).
//! - All `CDRG`+ generations (CorelDRAW X8 / 2017 / … / 2026) use the modern
//!   layout: `content/root.dat` + `content/data/*.dat` resolved via
//!   `content/dataFileList.dat`.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use std::fmt;

/// Coarse file-format generation bucket.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileGeneration {
    /// CorelDRAW X7 (`CoreVersion` 1500, `CDRF`) — legacy `riffData.cdr` layout.
    X7,
    /// CorelDRAW X8+ (`CoreVersion` 1600.., `CDRG`..`CDRT`) — modern `root.dat`.
    Modern,
    /// Version not recognized.
    Unknown,
}

impl FileGeneration {
    /// Stable short label.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::X7 => "x7",
            Self::Modern => "modern",
            Self::Unknown => "unknown",
        }
    }

    /// Bucket a raw `cdr:CoreVersion` value.
    pub fn from_core_version(core_version: u32) -> Self {
        match core_version {
            1500 => Self::X7,
            1600..=u32::MAX => Self::Modern,
            _ => Self::Unknown,
        }
    }
}

impl fmt::Display for FileGeneration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Generation-specific behaviors used across the library.
///
/// Implementors are immutable, `Send + Sync` value objects.
pub trait VersionAdapter: Send + Sync + fmt::Debug {
    /// The `cdr:CoreVersion` this adapter was built for, if known.
    fn core_version(&self) -> Option<u32>;

    /// RIFF form type (e.g. `"CDRT"`), if mapped.
    fn format_revision(&self) -> Option<String>;

    /// Path of the RIFF stream inside the ZCF container.
    fn riff_entry_path(&self) -> &'static str;

    /// Whether size-16 indirections resolve against `content/dataFileList.dat`.
    fn has_stream_indirections(&self) -> bool;

    /// Human-readable product label.
    fn display_name(&self) -> String;
}

/// Base behavior shared by all adapters.
struct Base {
    core_version: Option<u32>,
    revision: Option<String>,
}

/// CorelDRAW X7 adapter (`CoreVersion` 1500, `CDRF`).
#[derive(Debug)]
pub struct X7Adapter {
    base: Base,
}

impl X7Adapter {
    /// Build an X7 adapter.
    pub fn new() -> Self {
        Self {
            base: Base {
                core_version: Some(1500),
                revision: Some("CDRF".to_owned()),
            },
        }
    }
}

impl Default for X7Adapter {
    fn default() -> Self {
        Self::new()
    }
}

impl VersionAdapter for X7Adapter {
    fn core_version(&self) -> Option<u32> {
        self.base.core_version
    }
    fn format_revision(&self) -> Option<String> {
        self.base.revision.clone()
    }
    fn riff_entry_path(&self) -> &'static str {
        "content/riffData.cdr"
    }
    fn has_stream_indirections(&self) -> bool {
        false
    }
    fn display_name(&self) -> String {
        "CorelDRAW X7 (CoreVersion 1500, CDRF)".to_owned()
    }
}

/// Modern-layout adapter (`CoreVersion` 1600+, `CDRG`..`CDRT`).
#[derive(Debug)]
pub struct ModernAdapter {
    base: Base,
}

impl ModernAdapter {
    /// Build a modern adapter for a `cdr:CoreVersion` value.
    pub fn for_core_version(core_version: u32) -> Self {
        Self {
            base: Base {
                core_version: Some(core_version),
                revision: cdr_dat::form_type_for_core_version(core_version),
            },
        }
    }
}

impl VersionAdapter for ModernAdapter {
    fn core_version(&self) -> Option<u32> {
        self.base.core_version
    }
    fn format_revision(&self) -> Option<String> {
        self.base.revision.clone()
    }
    fn riff_entry_path(&self) -> &'static str {
        "content/root.dat"
    }
    fn has_stream_indirections(&self) -> bool {
        true
    }
    fn display_name(&self) -> String {
        match self.base.core_version {
            Some(v) => format!(
                "CorelDRAW generation {v} ({})",
                self.base.revision.as_deref().unwrap_or("CDR?")
            ),
            None => "CorelDRAW modern layout".to_owned(),
        }
    }
}

/// Default adapter for an unrecognized version.
#[derive(Debug)]
pub struct UnknownAdapter;

impl VersionAdapter for UnknownAdapter {
    fn core_version(&self) -> Option<u32> {
        None
    }
    fn format_revision(&self) -> Option<String> {
        None
    }
    fn riff_entry_path(&self) -> &'static str {
        "content/root.dat"
    }
    fn has_stream_indirections(&self) -> bool {
        true
    }
    fn display_name(&self) -> String {
        "Unknown CorelDRAW generation".to_owned()
    }
}

/// Look up the generation bucket for a `cdr:CoreVersion` value.
///
/// # Examples
///
/// ```
/// use cdr_version::{FileGeneration, generation_for_core_version};
/// assert_eq!(generation_for_core_version(1500), FileGeneration::X7);
/// assert_eq!(generation_for_core_version(2600), FileGeneration::Modern);
/// ```
pub fn generation_for_core_version(core_version: u32) -> FileGeneration {
    FileGeneration::from_core_version(core_version)
}

/// Build a boxed [`VersionAdapter`] for a `cdr:CoreVersion` value.
///
/// # Examples
///
/// ```
/// use cdr_version::adapter_for_core_version;
/// let a = adapter_for_core_version(1500);
/// assert_eq!(a.riff_entry_path(), "content/riffData.cdr");
/// assert!(!a.has_stream_indirections());
/// ```
pub fn adapter_for_core_version(core_version: u32) -> Box<dyn VersionAdapter> {
    match FileGeneration::from_core_version(core_version) {
        FileGeneration::X7 => Box::new(X7Adapter::new()),
        FileGeneration::Modern => Box::new(ModernAdapter::for_core_version(core_version)),
        FileGeneration::Unknown => Box::new(UnknownAdapter),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn x7_legacy_layout() {
        let a = adapter_for_core_version(1500);
        assert_eq!(a.riff_entry_path(), "content/riffData.cdr");
        assert!(!a.has_stream_indirections());
        assert_eq!(a.core_version(), Some(1500));
    }

    #[test]
    fn modern_layout_across_range() {
        for v in [1600, 1700, 2400, 2430, 2500, 2600] {
            let a = adapter_for_core_version(v);
            assert_eq!(a.riff_entry_path(), "content/root.dat");
            assert!(a.has_stream_indirections());
        }
    }

    #[test]
    fn revision_mapping() {
        let a = adapter_for_core_version(2600);
        assert_eq!(a.format_revision().as_deref(), Some("CDRT"));
        assert_eq!(a.display_name().contains("CDRT"), true);
    }
}
