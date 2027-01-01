//! Archive extraction helpers.

use serde::{Deserialize, Serialize};

/// Options controlling how an archive is unpacked to disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnpackOptions {
    /// Overwrite existing files.
    pub overwrite: bool,
    /// Optional path prefix filter (only extract matching entries).
    pub prefix: Option<String>,
}

impl Default for UnpackOptions {
    fn default() -> Self {
        Self {
            overwrite: true,
            prefix: None,
        }
    }
}
