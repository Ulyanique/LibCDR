//! Structured research event log.
//!
//! Every scan/analysis emits typed events that GUIs and reports can consume.
//! This is infrastructure for reverse engineering — not a decoded object model.

use cdr_core::Confidence;
use serde::{Deserialize, Serialize};

/// A single research observation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResearchEvent {
    /// Event category.
    pub kind: EventKind,
    /// Absolute offset when relevant.
    pub offset: Option<u64>,
    /// Byte length when relevant.
    pub len: Option<usize>,
    /// Confidence label.
    pub confidence: Confidence,
    /// Optional numeric score `0.0..=1.0`.
    pub score: Option<f64>,
    /// Human-readable message.
    pub message: String,
}

/// Categories of research events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    /// File / buffer opened.
    Opened,
    /// RIFF container detected.
    RiffDetected,
    /// Non-RIFF binary payload (e.g. page*.dat).
    BinaryPayload,
    /// Float / numeric run.
    Floats,
    /// Matrix candidate.
    Matrices,
    /// String run.
    Strings,
    /// UUID / GUID-like header.
    Uuid,
    /// Entropy note.
    Entropy,
    /// Offset / pointer candidate.
    Offsets,
    /// Generic note / summary.
    Note,
}

/// Ordered event log for one analysis session.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EventLog {
    /// Source label (path or `archive:entry`).
    pub source: String,
    /// Collected events.
    pub events: Vec<ResearchEvent>,
}

impl EventLog {
    /// Create an empty log for `source`.
    pub fn new(source: impl Into<String>) -> Self {
        Self {
            source: source.into(),
            events: Vec::new(),
        }
    }

    /// Push an event.
    pub fn push(&mut self, event: ResearchEvent) {
        self.events.push(event);
    }

    /// Convenience builder-style append.
    pub fn emit(
        &mut self,
        kind: EventKind,
        confidence: Confidence,
        message: impl Into<String>,
    ) -> &mut Self {
        self.events.push(ResearchEvent {
            kind,
            offset: None,
            len: None,
            confidence,
            score: None,
            message: message.into(),
        });
        self
    }

    /// Count events of a given kind.
    pub fn count(&self, kind: EventKind) -> usize {
        self.events.iter().filter(|e| e.kind == kind).count()
    }

    /// Human-readable report.
    pub fn render(&self) -> String {
        let mut lines = Vec::new();
        lines.push(format!("Event log: {}", self.source));
        lines.push(format!("  events: {}", self.events.len()));
        for event in &self.events {
            let off = event
                .offset
                .map(|o| format!(" @0x{o:08X}"))
                .unwrap_or_default();
            lines.push(format!(
                "  - {:?}{off}  [{}]  {}",
                event.kind, event.confidence, event.message
            ));
        }
        lines.join("\n")
    }
}

/// Build a starter event log for a raw buffer (page*.dat RE infrastructure).
pub fn events_for_buffer(source: &str, data: &[u8]) -> EventLog {
    use cdr_dat::{RiffFile, analyze_entropy, detect_floats, detect_matrices, detect_strings};

    let mut log = EventLog::new(source);
    log.emit(
        EventKind::Opened,
        Confidence::Verified,
        format!("{} bytes", data.len()),
    );

    let entropy = analyze_entropy(data, 256, 128);
    log.push(ResearchEvent {
        kind: EventKind::Entropy,
        offset: None,
        len: Some(data.len()),
        confidence: Confidence::Verified,
        score: Some(entropy.global_entropy / 8.0),
        message: format!(
            "{:.3} bits/byte (compressed≈{})",
            entropy.global_entropy, entropy.likely_compressed
        ),
    });

    match RiffFile::parse(data) {
        Ok(riff) => {
            log.push(ResearchEvent {
                kind: EventKind::RiffDetected,
                offset: Some(0),
                len: Some(data.len()),
                confidence: Confidence::Verified,
                score: Some(1.0),
                message: format!(
                    "RIFF form={:?} chunks={}",
                    riff.root.form_type,
                    riff.root.node_count()
                ),
            });
        }
        Err(_) => {
            log.emit(
                EventKind::BinaryPayload,
                Confidence::Likely,
                "not a RIFF stream — treat as opaque payload for RE",
            );
            if data.len() >= 16 {
                let guid_like = data[..16].iter().any(|&b| b != 0);
                if guid_like {
                    log.push(ResearchEvent {
                        kind: EventKind::Uuid,
                        offset: Some(0),
                        len: Some(16),
                        confidence: Confidence::Hypothesis,
                        score: Some(0.55),
                        message: format!("possible GUID/header: {}", hex_preview(&data[..16])),
                    });
                }
            }
        }
    }

    let floats = detect_floats(data, 3);
    if !floats.is_empty() {
        log.push(ResearchEvent {
            kind: EventKind::Floats,
            offset: floats.first().map(|d| d.offset),
            len: None,
            confidence: Confidence::Hypothesis,
            score: Some(0.5),
            message: format!("found {} float-run candidate(s)", floats.len()),
        });
    }

    let matrices = detect_matrices(data);
    if !matrices.is_empty() {
        log.push(ResearchEvent {
            kind: EventKind::Matrices,
            offset: matrices.first().map(|d| d.offset),
            len: None,
            confidence: Confidence::Hypothesis,
            score: Some(0.45),
            message: format!("found {} matrix candidate(s)", matrices.len()),
        });
    }

    let strings = detect_strings(data, 4);
    let utf16 = strings
        .iter()
        .filter(|d| matches!(d.kind, cdr_dat::DetectionKind::Utf16LeString))
        .count();
    let ascii = strings.len().saturating_sub(utf16);
    if ascii > 0 {
        log.push(ResearchEvent {
            kind: EventKind::Strings,
            offset: None,
            len: None,
            confidence: Confidence::Likely,
            score: Some(0.7),
            message: format!("found {ascii} ASCII string run(s)"),
        });
    }
    if utf16 > 0 {
        log.push(ResearchEvent {
            kind: EventKind::Strings,
            offset: None,
            len: None,
            confidence: Confidence::Likely,
            score: Some(0.75),
            message: format!("found {utf16} UTF-16LE string run(s)"),
        });
    }

    log.emit(
        EventKind::Note,
        Confidence::Verified,
        "page*.dat decoding intentionally deferred — events only",
    );

    log
}

fn hex_preview(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(" ")
}
