//! Heuristic detectors for reverse engineering.

use cdr_core::Confidence;
use serde::{Deserialize, Serialize};

/// Kind of detected pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DetectionKind {
    /// Printable ASCII / UTF-8 run.
    AsciiString,
    /// UTF-16LE string run.
    Utf16LeString,
    /// Plausible IEEE-754 f32 sequence.
    Float32Array,
    /// Plausible IEEE-754 f64 sequence.
    Float64Array,
    /// Candidate 2D affine matrix (6× f64 or 6× f32).
    Matrix2d,
    /// Candidate internal pointer / offset (u32 within file size).
    OffsetU32,
}

/// A single heuristic detection.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Detection {
    /// Detection kind.
    pub kind: DetectionKind,
    /// Absolute offset.
    pub offset: u64,
    /// Span in bytes.
    pub len: usize,
    /// Confidence label.
    pub confidence: Confidence,
    /// Optional numeric score `0.0..=1.0`.
    pub score: f64,
    /// Short summary.
    pub summary: String,
}

/// Detect printable ASCII strings (`min_len` or longer).
pub fn detect_strings(data: &[u8], min_len: usize) -> Vec<Detection> {
    let min_len = min_len.max(3);
    let mut out = Vec::new();
    let mut start = None;

    for (i, &b) in data.iter().enumerate() {
        let printable = (0x20..=0x7e).contains(&b) || b == b'\t';
        if printable {
            if start.is_none() {
                start = Some(i);
            }
        } else if let Some(s) = start.take() {
            let len = i - s;
            if len >= min_len {
                let text = String::from_utf8_lossy(&data[s..i]).into_owned();
                out.push(Detection {
                    kind: DetectionKind::AsciiString,
                    offset: s as u64,
                    len,
                    confidence: Confidence::Likely,
                    score: 0.7,
                    summary: truncate(&text, 64),
                });
            }
        }
    }
    if let Some(s) = start {
        let len = data.len() - s;
        if len >= min_len {
            let text = String::from_utf8_lossy(&data[s..]).into_owned();
            out.push(Detection {
                kind: DetectionKind::AsciiString,
                offset: s as u64,
                len,
                confidence: Confidence::Likely,
                score: 0.7,
                summary: truncate(&text, 64),
            });
        }
    }

    out.extend(detect_utf16le_strings(data, min_len));
    out
}

fn detect_utf16le_strings(data: &[u8], min_chars: usize) -> Vec<Detection> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 1 < data.len() {
        let mut j = i;
        let mut chars = 0usize;
        while j + 1 < data.len() {
            let lo = data[j];
            let hi = data[j + 1];
            let ok = hi == 0 && ((0x20..=0x7e).contains(&lo) || lo == b'\t');
            if !ok {
                break;
            }
            chars += 1;
            j += 2;
        }
        if chars >= min_chars {
            let mut s = String::with_capacity(chars);
            for k in 0..chars {
                s.push(data[i + k * 2] as char);
            }
            out.push(Detection {
                kind: DetectionKind::Utf16LeString,
                offset: i as u64,
                len: chars * 2,
                confidence: Confidence::Likely,
                score: 0.75,
                summary: truncate(&s, 64),
            });
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// Detect runs of plausible finite f64 values.
pub fn detect_floats(data: &[u8], min_run: usize) -> Vec<Detection> {
    let mut out = Vec::new();
    out.extend(detect_f64_runs(data, min_run.max(2)));
    out.extend(detect_f32_runs(data, min_run.max(3)));
    out
}

fn detect_f64_runs(data: &[u8], min_run: usize) -> Vec<Detection> {
    let mut out = Vec::new();
    let mut run_start = None;
    let mut run_len = 0usize;
    let mut i = 0usize;

    while i + 8 <= data.len() {
        let v = f64::from_le_bytes(data[i..i + 8].try_into().unwrap_or([0; 8]));
        if is_plausible_coord(v) {
            if run_start.is_none() {
                run_start = Some(i);
                run_len = 1;
            } else {
                run_len += 1;
            }
            i += 8;
        } else {
            if let Some(s) = run_start.take()
                && run_len >= min_run
            {
                out.push(float_detection(
                    DetectionKind::Float64Array,
                    s,
                    run_len * 8,
                    run_len,
                    "f64",
                ));
            }
            run_len = 0;
            i += 1;
        }
    }
    if let Some(s) = run_start
        && run_len >= min_run
    {
        out.push(float_detection(
            DetectionKind::Float64Array,
            s,
            run_len * 8,
            run_len,
            "f64",
        ));
    }
    out
}

fn detect_f32_runs(data: &[u8], min_run: usize) -> Vec<Detection> {
    let mut out = Vec::new();
    let mut run_start = None;
    let mut run_len = 0usize;
    let mut i = 0usize;

    while i + 4 <= data.len() {
        let v = f32::from_le_bytes(data[i..i + 4].try_into().unwrap_or([0; 4]));
        if is_plausible_coord_f32(v) {
            if run_start.is_none() {
                run_start = Some(i);
                run_len = 1;
            } else {
                run_len += 1;
            }
            i += 4;
        } else {
            if let Some(s) = run_start.take()
                && run_len >= min_run
            {
                out.push(float_detection(
                    DetectionKind::Float32Array,
                    s,
                    run_len * 4,
                    run_len,
                    "f32",
                ));
            }
            run_len = 0;
            i += 1;
        }
    }
    if let Some(s) = run_start
        && run_len >= min_run
    {
        out.push(float_detection(
            DetectionKind::Float32Array,
            s,
            run_len * 4,
            run_len,
            "f32",
        ));
    }
    out
}

fn float_detection(
    kind: DetectionKind,
    offset: usize,
    len: usize,
    count: usize,
    ty: &str,
) -> Detection {
    Detection {
        kind,
        offset: offset as u64,
        len,
        confidence: Confidence::Hypothesis,
        score: 0.55,
        summary: format!("{count}× {ty} plausible numeric run"),
    }
}

/// Detect candidate 2D affine matrices (6 consecutive f64).
pub fn detect_matrices(data: &[u8]) -> Vec<Detection> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + 48 <= data.len() {
        let mut vals = [0f64; 6];
        let mut ok = true;
        for (k, slot) in vals.iter_mut().enumerate() {
            let start = i + k * 8;
            let v = f64::from_le_bytes(data[start..start + 8].try_into().unwrap_or([0; 8]));
            if !v.is_finite() || v.abs() >= 1.0e9 {
                ok = false;
                break;
            }
            *slot = v;
        }
        if ok {
            // Heuristic: scale-ish diagonals not all zero, translation finite.
            let scale_like = vals[0].abs() > 1e-9 || vals[3].abs() > 1e-9;
            if scale_like {
                out.push(Detection {
                    kind: DetectionKind::Matrix2d,
                    offset: i as u64,
                    len: 48,
                    confidence: Confidence::Hypothesis,
                    score: 0.5,
                    summary: format!(
                        "matrix? [{:.4}, {:.4}, {:.4}, {:.4}, {:.4}, {:.4}]",
                        vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]
                    ),
                });
                i += 48;
                continue;
            }
        }
        i += 4;
    }
    out
}

/// Detect u32 values that look like in-file offsets.
pub fn detect_offsets(data: &[u8]) -> Vec<Detection> {
    let len = data.len() as u32;
    let mut out = Vec::new();
    if len < 16 {
        return out;
    }
    let mut i = 0usize;
    while i + 4 <= data.len() {
        let v = u32::from_le_bytes(data[i..i + 4].try_into().unwrap_or([0; 4]));
        // Skip tiny / aligned-to-self noise; require pointer into file mid-region.
        if v >= 16 && v < len.saturating_sub(8) && v as usize != i {
            // Prefer values that look aligned.
            if v % 4 == 0 {
                out.push(Detection {
                    kind: DetectionKind::OffsetU32,
                    offset: i as u64,
                    len: 4,
                    confidence: Confidence::Hypothesis,
                    score: 0.35,
                    summary: format!("u32 offset candidate → 0x{v:08X}"),
                });
            }
        }
        i += 4;
    }
    // Cap noise for huge files.
    if out.len() > 200 {
        out.truncate(200);
    }
    out
}

/// Run all detectors and merge results.
pub fn scan_all(data: &[u8]) -> Vec<Detection> {
    let mut all = Vec::new();
    all.extend(detect_strings(data, 4));
    all.extend(detect_floats(data, 3));
    all.extend(detect_matrices(data));
    // Offsets are very noisy on large files; only include for smaller buffers.
    if data.len() <= 256 * 1024 {
        all.extend(detect_offsets(data));
    }
    all.sort_by_key(|a| a.offset);
    all
}

fn is_plausible_coord(v: f64) -> bool {
    v.is_finite() && !v.is_nan() && v.abs() > 1e-12 && v.abs() < 1.0e8
}

fn is_plausible_coord_f32(v: f32) -> bool {
    v.is_finite() && !v.is_nan() && v.abs() > 1e-6 && v.abs() < 1.0e8
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_owned()
    } else {
        let t: String = s.chars().take(max).collect();
        format!("{t}…")
    }
}
