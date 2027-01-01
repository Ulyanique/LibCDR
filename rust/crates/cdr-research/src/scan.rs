//! Single-file binary scanning.

use cdr_core::Result;
use cdr_dat::{
    Detection, DetectionKind, HexDumpOptions, RiffFile, analyze_entropy, detect_floats,
    detect_matrices, detect_strings, hex_dump, render_sparkline, scan_all,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// Options for a binary scan.
#[derive(Debug, Clone)]
pub struct ScanOptions {
    /// Include hex dump preview.
    pub hex: bool,
    /// Max hex bytes.
    pub hex_max: usize,
    /// Entropy window size.
    pub entropy_window: usize,
    /// Entropy step.
    pub entropy_step: usize,
    /// Run expensive offset detector.
    pub full_scan: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            hex: true,
            hex_max: 256,
            entropy_window: 256,
            entropy_step: 128,
            full_scan: true,
        }
    }
}

/// Result of scanning a binary blob / `.dat` file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanReport {
    /// Source label.
    pub source: String,
    /// Byte length.
    pub len: u64,
    /// Whether a RIFF tree was parsed.
    pub is_riff: bool,
    /// RIFF form type when present.
    pub riff_form: Option<String>,
    /// Chunk count when RIFF.
    pub chunk_count: Option<usize>,
    /// RIFF tree text.
    pub riff_tree: Option<String>,
    /// Global entropy.
    pub entropy: f64,
    /// Entropy sparkline-ish summary.
    pub entropy_summary: String,
    /// Detections.
    pub detections: Vec<Detection>,
    /// Counts by kind.
    pub detection_counts: Vec<(String, usize)>,
    /// Optional hex dump.
    pub hex: Option<String>,
}

/// Scan a file from disk.
pub fn scan_dat_file(path: impl AsRef<Path>, options: &ScanOptions) -> Result<ScanReport> {
    let path = path.as_ref();
    let bytes = fs::read(path)?;
    let source = path.display().to_string();
    scan_bytes(&bytes, source, options)
}

/// Scan an in-memory buffer.
pub fn scan_bytes(
    data: &[u8],
    source: impl Into<String>,
    options: &ScanOptions,
) -> Result<ScanReport> {
    let source = source.into();
    let entropy = analyze_entropy(data, options.entropy_window, options.entropy_step);
    let entropy_summary = render_sparkline(&entropy);

    let (is_riff, riff_form, chunk_count, riff_tree) =
        match RiffFile::parse_named(data, Some(source.clone())) {
            Ok(riff) => (
                true,
                riff.root.form_type.clone(),
                Some(riff.root.node_count()),
                Some(riff.tree()),
            ),
            Err(_) => (false, None, None, None),
        };

    let detections = if options.full_scan {
        scan_all(data)
    } else {
        let mut d = detect_strings(data, 4);
        d.extend(detect_floats(data, 3));
        d.extend(detect_matrices(data));
        d
    };

    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    for det in &detections {
        let key = format!("{:?}", det.kind);
        *counts.entry(key).or_default() += 1;
    }

    let hex = if options.hex {
        Some(hex_dump(
            data,
            &HexDumpOptions {
                width: 16,
                base_offset: 0,
                max_bytes: Some(options.hex_max),
            },
        ))
    } else {
        None
    };

    Ok(ScanReport {
        source,
        len: data.len() as u64,
        is_riff,
        riff_form,
        chunk_count,
        riff_tree,
        entropy: entropy.global_entropy,
        entropy_summary,
        detections,
        detection_counts: counts.into_iter().collect(),
        hex,
    })
}

impl ScanReport {
    /// Human-readable multi-section report.
    pub fn render(&self) -> String {
        let mut lines = Vec::new();
        lines.push(format!("Scan: {}", self.source));
        lines.push(format!("  size: {} bytes", self.len));
        lines.push(format!("  entropy: {}", self.entropy_summary));
        if self.is_riff {
            lines.push(format!(
                "  RIFF: yes  form={:?}  chunks={}",
                self.riff_form,
                self.chunk_count.unwrap_or(0)
            ));
            if let Some(tree) = &self.riff_tree {
                lines.push("  RIFF tree:".into());
                for line in tree.lines() {
                    lines.push(format!("    {line}"));
                }
            }
        } else {
            lines.push("  RIFF: no".into());
        }
        lines.push("  Detections:".into());
        for (kind, count) in &self.detection_counts {
            lines.push(format!("    {kind}: {count}"));
        }
        // Show a capped sample of detections.
        for det in self.detections.iter().take(40) {
            lines.push(format!(
                "    @0x{:08X} {:?}: {} [{}]",
                det.offset, det.kind, det.summary, det.confidence
            ));
        }
        if self.detections.len() > 40 {
            lines.push(format!(
                "    … {} more detections",
                self.detections.len() - 40
            ));
        }
        if let Some(hex) = &self.hex {
            lines.push("  Hex:".into());
            for line in hex.lines() {
                lines.push(format!("    {line}"));
            }
        }
        lines.join("\n")
    }

    /// Filter detections by kind name substring.
    pub fn detections_of(&self, kind: DetectionKind) -> Vec<&Detection> {
        self.detections.iter().filter(|d| d.kind == kind).collect()
    }
}
