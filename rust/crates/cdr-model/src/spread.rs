//! Print spreads (facing pages). Placeholder for a stable future API.

use cdr_core::PageId;
use serde::{Deserialize, Serialize};

/// A spread groups one or more pages for print/layout.
///
/// Phase 1 keeps this empty; the type exists so later Corel facing-page
/// semantics do not require breaking Document Graph consumers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Spread {
    /// Stable id (reuses page id space for now).
    pub id: PageId,
    /// Display name.
    pub name: Option<String>,
    /// Page ids belonging to this spread.
    pub page_ids: Vec<PageId>,
}
