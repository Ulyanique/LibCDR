//! Shannon entropy analysis for binary regions.

use serde::{Deserialize, Serialize};

/// Entropy analysis report.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntropyReport {
    /// Whole-buffer Shannon entropy in bits/byte (`0.0`..=`8.0`).
    pub global_entropy: f64,
    /// Sliding-window samples.
    pub windows: Vec<SlidingEntropy>,
    /// Heuristic: high entropy may indicate compression/encryption.
    pub likely_compressed: bool,
}

/// Entropy of a single sliding window.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlidingEntropy {
    /// Window start offset.
    pub offset: u64,
    /// Window length.
    pub len: usize,
    /// Entropy in bits/byte.
    pub entropy: f64,
}

/// Analyze entropy with the given window size and step.
pub fn analyze_entropy(data: &[u8], window: usize, step: usize) -> EntropyReport {
    let window = window.max(1);
    let step = step.max(1);
    let global_entropy = shannon(data);
    let mut windows = Vec::new();

    if !data.is_empty() {
        let mut offset = 0usize;
        while offset < data.len() {
            let end = (offset + window).min(data.len());
            let slice = &data[offset..end];
            windows.push(SlidingEntropy {
                offset: offset as u64,
                len: slice.len(),
                entropy: shannon(slice),
            });
            if end == data.len() {
                break;
            }
            offset = offset.saturating_add(step);
        }
    }

    EntropyReport {
        likely_compressed: global_entropy >= 7.5,
        global_entropy,
        windows,
    }
}

fn shannon(data: &[u8]) -> f64 {
    if data.is_empty() {
        return 0.0;
    }
    let mut counts = [0u64; 256];
    for &b in data {
        counts[b as usize] += 1;
    }
    let len = data.len() as f64;
    let mut entropy = 0.0;
    for &c in &counts {
        if c == 0 {
            continue;
        }
        let p = c as f64 / len;
        entropy -= p * p.log2();
    }
    entropy
}

/// Render a simple ASCII entropy sparkline.
pub fn render_sparkline(report: &EntropyReport) -> String {
    const BARS: &[char] = &['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
    if report.windows.is_empty() {
        return String::from("(no data)");
    }
    let mut out = String::new();
    for w in &report.windows {
        let idx = ((w.entropy / 8.0) * (BARS.len() - 1) as f64).round() as usize;
        out.push(BARS[idx.min(BARS.len() - 1)]);
    }
    format!(
        "entropy={:.3} bits/byte  compressed≈{}  [{}]",
        report.global_entropy, report.likely_compressed, out
    )
}
