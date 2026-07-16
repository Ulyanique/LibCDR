//! Outline descriptor decoder (`outl` → data stream).
//!
//! # Width (Likely — differential `re02` vs `re15`)
//!
//! Outline width is a little-endian `u32` in Corel page units where
//! `1 pt = 254000 / 72` (same family as metadata micrometre-scale units).
//!
//! Observed:
//! - `1764` → `0.5 pt` (`re02_rect`)
//! - `14111` → `4.0 pt` (`re15_outline_thick`)

use super::fild::FillColor;
use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Units per typographic point (Hypothesis/Likely from RE corpus).
pub const OUTLINE_UNITS_PER_POINT: f64 = 254_000.0 / 72.0;

/// Decoded outline / stroke payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OutlPayload {
    /// Record id at offset 0.
    pub outline_id: u32,
    /// Type tag at offset 4 (often `0x0B`).
    pub type_tag: u32,
    /// Optional GUID.
    pub guid: Option<[u8; 16]>,
    /// Raw width integer in page units.
    pub width_raw: Option<u32>,
    /// Width in points when `width_raw` is known.
    pub width_pt: Option<f64>,
    /// Trailing scale field often `100` after width.
    pub width_scale: Option<u32>,
    /// Stroke color when recognized (`re21` red → CMYK 0,255,255,0).
    pub color: Option<FillColor>,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

/// Decode an `outl` payload blob.
pub fn decode_outl(bytes: &[u8]) -> Result<OutlPayload> {
    if bytes.len() < 28 {
        return Err(Error::binary(
            0,
            format!("outl payload too small: {} bytes", bytes.len()),
        ));
    }

    let outline_id = u32::from_le_bytes(bytes[0..4].try_into().unwrap_or([0; 4]));
    let type_tag = u32::from_le_bytes(bytes[4..8].try_into().unwrap_or([0; 4]));
    let guid_size = u32::from_le_bytes(bytes[8..12].try_into().unwrap_or([0; 4]));
    let guid = if guid_size == 16 && bytes.len() >= 28 {
        let mut g = [0u8; 16];
        g.copy_from_slice(&bytes[12..28]);
        Some(g)
    } else {
        None
    };

    let (width_raw, width_scale) = find_width(bytes);
    let width_pt = width_raw.map(|w| f64::from(w) / OUTLINE_UNITS_PER_POINT);
    let color = find_stroke_cmyk(bytes).map(|cmyk| FillColor::Cmyk {
        c: cmyk[0],
        m: cmyk[1],
        y: cmyk[2],
        k: cmyk[3],
    });

    Ok(OutlPayload {
        outline_id,
        type_tag,
        guid,
        width_raw,
        width_pt,
        width_scale,
        color,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

/// Locate width after the `01 00 00 00 82 00 00 00 …` stroke block.
fn find_width(bytes: &[u8]) -> (Option<u32>, Option<u32>) {
    const NEEDLE: &[u8] = &[0x01, 0x00, 0x00, 0x00, 0x82, 0x00, 0x00, 0x00];
    let mut i = 0usize;
    while i + NEEDLE.len() + 14 <= bytes.len() {
        if &bytes[i..i + NEEDLE.len()] == NEEDLE {
            // 01 00 00 00 | 82 00 00 00 | u32 | u16? | width u32 | scale u32
            let width_at = i + 8 + 4 + 2;
            if width_at + 8 <= bytes.len() {
                let width = u32::from_le_bytes(
                    bytes[width_at..width_at + 4]
                        .try_into()
                        .unwrap_or([0; 4]),
                );
                let scale = u32::from_le_bytes(
                    bytes[width_at + 4..width_at + 8]
                        .try_into()
                        .unwrap_or([0; 4]),
                );
                // Real strokes on samples use scale=100 and width ≳ hairline (~0.001pt).
                if scale == 100 && (100..500_000).contains(&width) {
                    return (Some(width), Some(scale));
                }
            }
        }
        i += 1;
    }
    (None, None)
}

/// Stroke CMYK after `01 0C 00 00 … 00 05 …` color header (`re21` red outline).
fn find_stroke_cmyk(bytes: &[u8]) -> Option<[u8; 4]> {
    // Layout (Hypothesis):
    //   01 0C 00 00 | u16 kind | 00 05 | 5×00 | C M Y K
    const NEEDLE: &[u8] = &[0x01, 0x0C, 0x00, 0x00];
    let mut i = 0usize;
    while i + 4 + 2 + 2 + 5 + 4 <= bytes.len() {
        if &bytes[i..i + 4] == NEEDLE && bytes[i + 6] == 0x00 && bytes[i + 7] == 0x05 {
            let color_at = i + 4 + 2 + 2 + 5;
            let cmyk = [
                bytes[color_at],
                bytes[color_at + 1],
                bytes[color_at + 2],
                bytes[color_at + 3],
            ];
            // Accept black or any channel at full scale (avoids scale=100 false hits).
            if cmyk.iter().all(|&c| c == 0) || cmyk.contains(&255) {
                return Some(cmyk);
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
        assert!(decode_outl(&[0; 8]).is_err());
    }

    #[test]
    fn width_units_match_half_and_four_pt() {
        let half = (0.5 * OUTLINE_UNITS_PER_POINT).round() as u32;
        let four = (4.0 * OUTLINE_UNITS_PER_POINT).round() as u32;
        assert_eq!(half, 1764);
        assert_eq!(four, 14111);
    }
}
