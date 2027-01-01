//! Shared resources / assets.

use cdr_core::{ResourceId, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Resource classification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceKind {
    /// Bitmap / image asset.
    Bitmap,
    /// Font.
    Font,
    /// Color profile.
    ColorProfile,
    /// Style sheet / palette entry.
    Style,
    /// Embedded OLE / opaque blob.
    Embedded,
    /// Unclassified archive entry treated as an asset.
    Other,
}

/// A shared resource referenced by the document.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Resource {
    /// Stable id.
    pub id: ResourceId,
    /// Classification.
    pub kind: ResourceKind,
    /// Archive path when the resource is a file entry.
    pub path: Option<String>,
    /// Optional name.
    pub name: Option<String>,
    /// Byte size when known.
    pub size: Option<u64>,
    /// Preserved unknown metadata.
    pub unknown: Vec<UnknownBytes>,
}
