//! Style table record (`stlt` → data stream).
//!
//! # Font size (Likely — `re19` vs `re20`)
//!
//! At offset `124` a little-endian `u32` stores the point size in the same
//! page units as outline width (`1 pt = 254000/72`):
//!
//! - `42333` → `12 pt` (`re19_text_hello_only`)
//! - `127000` → `36 pt` (`re20_text_size_diff`)

use super::outl::OUTLINE_UNITS_PER_POINT;
use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Decoded style (`stlt`) payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StltPayload {
    /// Raw font size integer when recognized.
    pub font_size_raw: Option<u32>,
    /// Font size in points.
    pub font_size_pt: Option<f64>,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

/// Decode a `stlt` payload blob.
pub fn decode_stlt(bytes: &[u8]) -> Result<StltPayload> {
    if bytes.len() < 128 {
        return Err(Error::binary(
            0,
            format!("stlt payload too small: {} bytes", bytes.len()),
        ));
    }

    let font_size_raw = read_font_size(bytes);
    let font_size_pt = font_size_raw.map(|v| f64::from(v) / OUTLINE_UNITS_PER_POINT);

    Ok(StltPayload {
        font_size_raw,
        font_size_pt,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

fn read_font_size(bytes: &[u8]) -> Option<u32> {
    // Primary observation: u32 @124 on equal-sized `stlt` records.
    if bytes.len() >= 128 {
        let v = u32::from_le_bytes(bytes[124..128].try_into().ok()?);
        // Plausible text sizes: ~1pt .. ~300pt in page units.
        if (3_000..1_200_000).contains(&v) {
            return Some(v);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_tiny() {
        assert!(decode_stlt(&[0; 8]).is_err());
    }

    #[test]
    fn twelve_and_thirty_six_pt_units() {
        let twelve = (12.0 * OUTLINE_UNITS_PER_POINT).round() as u32;
        let thirtysix = (36.0 * OUTLINE_UNITS_PER_POINT).round() as u32;
        assert_eq!(twelve, 42333);
        assert_eq!(thirtysix, 127000);
    }
}
