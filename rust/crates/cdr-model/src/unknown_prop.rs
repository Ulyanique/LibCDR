//! Preserved unrecognized properties on Document Graph nodes.

use cdr_core::UnknownBytes;
use serde::{Deserialize, Serialize};

/// A chunk / field that was observed but not lowered into a typed field.
///
/// Unknown properties must survive on the graph so future writers can
/// round-trip bytes that the current decoder does not understand.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnknownProperty {
    /// FourCC or logical key (`spid`, `ftil`, `obbx`, …).
    pub key: String,
    /// Relative path under the owning node (`lgob/ftil`, `trfl/trfd`, …).
    pub path: String,
    /// Stream basename when resolved via size-16 indirection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream: Option<String>,
    /// Absolute offset in the stream when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    /// Declared payload length (resolved bytes or descriptor length).
    pub size: u64,
    /// Preserved bytes (may be truncated in JSON via [`UnknownBytes`] serde).
    pub bytes: UnknownBytes,
}

impl UnknownProperty {
    /// Create a property from a labeled byte slice.
    pub fn new(key: impl Into<String>, path: impl Into<String>, data: impl Into<Vec<u8>>) -> Self {
        let key = key.into();
        let path = path.into();
        let data = data.into();
        let size = data.len() as u64;
        let label = format!("UNKNOWN_{key}_len{size}");
        Self {
            key,
            path,
            stream: None,
            offset: None,
            size,
            bytes: UnknownBytes::new(label, data),
        }
    }
}
