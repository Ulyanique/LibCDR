//! Hex dump formatting.

use serde::{Deserialize, Serialize};

/// Options for [`hex_dump`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HexDumpOptions {
    /// Bytes per row.
    pub width: usize,
    /// Absolute base offset printed in the left column.
    pub base_offset: u64,
    /// Maximum number of bytes to dump (`None` = all).
    pub max_bytes: Option<usize>,
}

impl Default for HexDumpOptions {
    fn default() -> Self {
        Self {
            width: 16,
            base_offset: 0,
            max_bytes: Some(512),
        }
    }
}

/// Format `data` as a classic hex + ASCII dump.
pub fn hex_dump(data: &[u8], options: &HexDumpOptions) -> String {
    let width = options.width.max(1);
    let limit = options.max_bytes.unwrap_or(data.len()).min(data.len());
    let slice = &data[..limit];
    let mut lines = Vec::new();

    for (row, chunk) in slice.chunks(width).enumerate() {
        let offset = options.base_offset + (row * width) as u64;
        let mut hex = String::new();
        let mut ascii = String::new();
        for (i, &b) in chunk.iter().enumerate() {
            if i > 0 {
                hex.push(' ');
            }
            hex.push_str(&format!("{b:02X}"));
            ascii.push(if (0x20..=0x7e).contains(&b) {
                b as char
            } else {
                '.'
            });
        }
        // Pad hex column for short final rows.
        let expected_hex_len = width * 3 - 1;
        while hex.len() < expected_hex_len {
            hex.push(' ');
        }
        lines.push(format!("{offset:08X}  {hex}  |{ascii}|"));
    }

    if limit < data.len() {
        lines.push(format!(
            "... truncated {} of {} bytes",
            data.len() - limit,
            data.len()
        ));
    }

    lines.join("\n")
}
