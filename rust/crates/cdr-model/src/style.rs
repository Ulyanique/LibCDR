//! Style references.

use cdr_core::ResourceId;
use serde::{Deserialize, Serialize};

/// Lightweight style reference (full style tables come later).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StyleRef {
    /// Optional resource id into a style table.
    pub id: Option<ResourceId>,
    /// Optional display name.
    pub name: Option<String>,
}
