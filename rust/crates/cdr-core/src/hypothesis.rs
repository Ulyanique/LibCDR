//! Hypothesis tracking for reverse-engineering notes.

use serde::{Deserialize, Serialize};

/// How confident we are about an interpretation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Confidence {
    /// No supporting evidence yet.
    Unknown,
    /// Speculative guess.
    Hypothesis,
    /// Multiple observations support this reading.
    Likely,
    /// Confirmed against independent evidence / round-trips.
    Verified,
}

impl Confidence {
    /// Human-readable label used in format notes.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "Unknown",
            Self::Hypothesis => "Hypothesis",
            Self::Likely => "Likely",
            Self::Verified => "Verified",
        }
    }
}

impl std::fmt::Display for Confidence {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Status of a reverse-engineering claim.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HypothesisStatus {
    /// Confidence label.
    pub confidence: Confidence,
    /// Short claim text.
    pub claim: String,
    /// Optional numeric confidence in `[0.0, 1.0]`.
    pub score: Option<f64>,
    /// Supporting observations.
    pub evidence: Vec<Evidence>,
}

impl HypothesisStatus {
    /// Create a new hypothesis with the given confidence and claim.
    pub fn new(confidence: Confidence, claim: impl Into<String>) -> Self {
        Self {
            confidence,
            claim: claim.into(),
            score: None,
            evidence: Vec::new(),
        }
    }

    /// Attach a score in `[0.0, 1.0]`.
    pub fn with_score(mut self, score: f64) -> Self {
        self.score = Some(score.clamp(0.0, 1.0));
        self
    }

    /// Push supporting evidence.
    pub fn with_evidence(mut self, evidence: Evidence) -> Self {
        self.evidence.push(evidence);
        self
    }
}

/// A single observation supporting a hypothesis.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Evidence {
    /// Where the observation came from (file path, sample id, …).
    pub source: String,
    /// Free-form note.
    pub note: String,
}

impl Evidence {
    /// Create evidence from a source and note.
    pub fn new(source: impl Into<String>, note: impl Into<String>) -> Self {
        Self {
            source: source.into(),
            note: note.into(),
        }
    }
}
