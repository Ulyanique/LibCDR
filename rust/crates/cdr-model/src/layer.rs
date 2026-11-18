//! Layers.

use crate::object::Object;
use crate::unknown_prop::UnknownProperty;
use cdr_core::LayerId;
use serde::{Deserialize, Serialize};

/// A layer on a page.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Layer {
    /// Stable id.
    pub id: LayerId,
    /// Display name.
    pub name: Option<String>,
    /// Visibility flag when known.
    pub visible: Option<bool>,
    /// Locked flag when known.
    pub locked: Option<bool>,
    /// Objects directly on this layer.
    pub objects: Vec<Object>,
    /// Preserved unknown layer-level chunks (`flgs`, layer `loda` extras, …).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unknown: Vec<UnknownProperty>,
}
