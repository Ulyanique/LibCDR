//! Fill descriptor decoder (`fild` → data stream via size-16 indirection).
//!
//! # Layout (Likely — from `re02` / `re03` / `re04`)
//!
//! ```text
//! u32   fill_id
//! u32   type_tag          // observed 0x0960
//! u32   guid_size         // 0x10
//! [16]  guid
//! u32   marker            // 0x0514
//! …
//! for solid fills (~121 bytes): CMYK u8×4 near end of color block
//! ```
//!
//! Cyan vs Magenta on equal-sized records differs by GUID + the C/M channel
//! bytes (`FF 00 00 00` vs `00 FF 00 00`).

use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Solid / empty fill payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FildPayload {
    /// Record id at offset 0.
    pub fill_id: u32,
    /// Type tag at offset 4 (often `0x0960`).
    pub type_tag: u32,
    /// Optional GUID (16 bytes) when present.
    pub guid: Option<[u8; 16]>,
    /// Interpreted solid color, if recognized.
    pub color: Option<FillColor>,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

/// Decoded fill color.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "space", rename_all = "snake_case")]
pub enum FillColor {
    /// CMYK components in 0..=255 (Corel `CMYK100` style).
    Cmyk {
        /// Cyan.
        c: u8,
        /// Magenta.
        m: u8,
        /// Yellow.
        y: u8,
        /// Black (key).
        k: u8,
    },
    /// Explicit empty / no-fill style record (short `fild`).
    None,
}

/// Decode a `fild` payload blob.
pub fn decode_fild(bytes: &[u8]) -> Result<FildPayload> {
    if bytes.len() < 12 {
        return Err(Error::binary(
            0,
            format!("fild payload too small: {} bytes", bytes.len()),
        ));
    }

    let fill_id = u32::from_le_bytes(bytes[0..4].try_into().unwrap_or([0; 4]));
    let type_tag = u32::from_le_bytes(bytes[4..8].try_into().unwrap_or([0; 4]));
    let guid_size = u32::from_le_bytes(bytes[8..12].try_into().unwrap_or([0; 4]));

    let guid = if guid_size == 16 && bytes.len() >= 28 {
        let mut g = [0u8; 16];
        g.copy_from_slice(&bytes[12..28]);
        Some(g)
    } else {
        None
    };

    let color = if bytes.len() <= 48 {
        Some(FillColor::None)
    } else {
        find_solid_cmyk(bytes).map(|cmyk| FillColor::Cmyk {
            c: cmyk[0],
            m: cmyk[1],
            y: cmyk[2],
            k: cmyk[3],
        })
    };

    Ok(FildPayload {
        fill_id,
        type_tag,
        guid,
        color,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

/// Locate CMYK bytes after the `01 0C 00 00` / `11 00 05 00` solid-color header.
fn find_solid_cmyk(bytes: &[u8]) -> Option<[u8; 4]> {
    // Pattern observed on re03/re04 solid fills:
    //   … 01 0C 00 00 | 00 11 00 05 00 00 00 00 00 | C M Y K | 07 10 …
    const NEEDLE: &[u8] = &[0x01, 0x0C, 0x00, 0x00];
    let mut i = 0usize;
    while i + NEEDLE.len() + 9 + 4 <= bytes.len() {
        if &bytes[i..i + 4] == NEEDLE {
            let color_at = i + 4 + 9; // skip 00 11 00 05 00 00 00 00 00
            if color_at + 4 <= bytes.len() {
                // Prefer runs followed by 07 10 (seen on solid fills).
                let cmyk = [
                    bytes[color_at],
                    bytes[color_at + 1],
                    bytes[color_at + 2],
                    bytes[color_at + 3],
                ];
                if color_at + 6 <= bytes.len()
                    && bytes[color_at + 4] == 0x07
                    && bytes[color_at + 5] == 0x10
                {
                    return Some(cmyk);
                }
            }
        }
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_tiny() {
        assert!(decode_fild(&[0; 4]).is_err());
    }
}
