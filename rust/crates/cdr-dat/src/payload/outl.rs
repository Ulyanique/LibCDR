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
use cdr_core::{Result, UnknownBytes};
use serde::{Deserialize, Serialize};

include!(concat!(env!("OUT_DIR"), "/outl_header_generated.rs"));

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
    let header = decode(bytes)?;

    let guid = if header.guid_size == 16 && bytes.len() >= 28 {
        let mut g = [0u8; 16];
        let slice = header.guid.as_slice();
        let cp_len = std::cmp::min(slice.len(), 16);
        g[..cp_len].copy_from_slice(&slice[..cp_len]);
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
        outline_id: header.outline_id,
        type_tag: header.type_tag,
        guid,
        width_raw,
        width_pt,
        width_scale,
        color,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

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

/// Patch the outline width raw integer in place (validated on `re02`/`re15`).
///
/// Rewrites only the 4 width bytes following `01 00 00 00 82 00 00 00` +
/// `u32` + `u16`, preserving the rest of the record. Width is in page units
/// (`pt = raw * 72 / 254000`). Mirror of `research/python/payload_roundtrip.py`
/// `patch_outl_width`, which round-trips on `re02` (`1764` → `4000`).
///
/// # Scope
///
/// `outl` records under `/doc/otlt/...` are **shared style resources**. For the
/// stroke of a single object, edit the object's own `loda` inline `"outline"`
/// JSON instead (see `knowledge/CH00029`).
pub fn patch_outl_width(bytes: &mut [u8], width_raw: u32) -> Result<()> {
    const NEEDLE: &[u8] = &[0x01, 0x00, 0x00, 0x00, 0x82, 0x00, 0x00, 0x00];
    let mut i = 0usize;
    while i + NEEDLE.len() + 14 <= bytes.len() {
        if &bytes[i..i + NEEDLE.len()] == NEEDLE {
            let width_at = i + 8 + 4 + 2;
            if width_at + 8 <= bytes.len() {
                let scale = u32::from_le_bytes(
                    bytes[width_at + 4..width_at + 8]
                        .try_into()
                        .unwrap_or([0; 4]),
                );
                if scale == 100 {
                    bytes[width_at..width_at + 4].copy_from_slice(&width_raw.to_le_bytes());
                    return Ok(());
                }
            }
        }
        i += 1;
    }
    Err(cdr_core::Error::binary(
        0,
        "no outline width field found in outl payload",
    ))
}

/// Patch the stroke CMYK bytes in place (validated on `re21` red → cyan).
///
/// Rewrites only the 4 channel bytes following `01 0C 00 00 … 00 05 …`,
/// preserving the rest of the record. Mirror of the Python
/// `patch_outl_color`, which round-trips `00ffff00` → `ff000000` on `re21`.
pub fn patch_outl_color(bytes: &mut [u8], cmyk: [u8; 4]) -> Result<()> {
    const NEEDLE: &[u8] = &[0x01, 0x0C, 0x00, 0x00];
    let mut i = 0usize;
    while i + 17 <= bytes.len() {
        if &bytes[i..i + 4] == NEEDLE && bytes[i + 7] == 0x05 {
            let color_at = i + 4 + 2 + 2 + 5;
            bytes[color_at..color_at + 4].copy_from_slice(&cmyk);
            return Ok(());
        }
        i += 1;
    }
    Err(cdr_core::Error::binary(
        0,
        "no outline color block found in outl payload",
    ))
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

    #[test]
    fn patch_outl_width_roundtrips() {
        // 01 00 00 00 | 82 00 00 00 | u32 | u16 | width u32 | scale u32
        let mut blob = vec![0u8; 40];
        blob[0..4].copy_from_slice(&[0x01, 0x00, 0x00, 0x00]);
        blob[4..8].copy_from_slice(&[0x82, 0x00, 0x00, 0x00]);
        blob[8..12].copy_from_slice(&1234u32.to_le_bytes());
        blob[12..14].copy_from_slice(&7u16.to_le_bytes());
        blob[14..18].copy_from_slice(&1764u32.to_le_bytes());
        blob[18..22].copy_from_slice(&100u32.to_le_bytes());
        blob[22] = 0xAB; // tail byte to prove preservation
        let before = decode_outl(&blob).unwrap();
        assert_eq!(before.width_raw, Some(1764));
        patch_outl_width(&mut blob, 4000).unwrap();
        assert_eq!(blob[22], 0xAB, "tail after width/scale must be preserved");
        let after = decode_outl(&blob).unwrap();
        assert_eq!(after.width_raw, Some(4000));
    }

    #[test]
    fn patch_outl_color_roundtrips() {
        // 01 0C 00 00 | u16 | 00 05 | 5×00 | C M Y K
        let mut blob = vec![0u8; 32];
        blob[0..4].copy_from_slice(&[0x01, 0x0C, 0x00, 0x00]);
        blob[7] = 0x05;
        blob[13..17].copy_from_slice(&[0x00, 0xFF, 0xFF, 0x00]); // red
        blob[17] = 0xCC; // tail marker
        let before = decode_outl(&blob).unwrap();
        assert_eq!(before.color, Some(FillColor::Cmyk { c: 0, m: 0xFF, y: 0xFF, k: 0 }));
        patch_outl_color(&mut blob, [0xFF, 0x00, 0x00, 0x00]).unwrap();
        assert_eq!(blob[17], 0xCC, "tail after color must be preserved");
        let after = decode_outl(&blob).unwrap();
        assert_eq!(after.color, Some(FillColor::Cmyk { c: 0xFF, m: 0, y: 0, k: 0 }));
    }
}
