//! Pages.

use crate::geometry::BoundingBox;
use crate::layer::Layer;
use crate::spread::Spread;
use crate::unknown_prop::UnknownProperty;
use cdr_core::PageId;
use serde::{Deserialize, Serialize};

/// A document page.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Page {
    /// Stable id.
    pub id: PageId,
    /// 1-based page index when known.
    pub index: Option<u32>,
    /// Display name / caption.
    pub name: Option<String>,
    /// Page size as bounding box when known.
    pub size: Option<BoundingBox>,
    /// Layers on this page.
    pub layers: Vec<Layer>,
    /// Optional spreads (facing pages). Empty until version adapters fill them.
    #[serde(default)]
    pub spreads: Vec<Spread>,
    /// Logical path of the page `.dat` inside the archive, if any.
    pub data_path: Option<String>,
    /// Preview image path inside the archive, if any.
    pub preview_path: Option<String>,
    /// Preserved unknown page-level chunks (`flgs`, `spid`, `obbx`, …).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unknown: Vec<UnknownProperty>,
}
