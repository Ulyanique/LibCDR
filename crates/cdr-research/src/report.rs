//! Aggregated research report helpers.

use crate::learn::LearnReport;
use crate::scan::ScanReport;
use serde::{Deserialize, Serialize};

/// Combined research artifact that can be serialized for later review.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResearchReport {
    /// Optional single-file scan.
    pub scan: Option<ScanReport>,
    /// Optional corpus learn report.
    pub learn: Option<LearnReport>,
}

impl ResearchReport {
    /// Create from a scan only.
    pub fn from_scan(scan: ScanReport) -> Self {
        Self {
            scan: Some(scan),
            learn: None,
        }
    }

    /// Create from a learn report only.
    pub fn from_learn(learn: LearnReport) -> Self {
        Self {
            scan: None,
            learn: Some(learn),
        }
    }
}
