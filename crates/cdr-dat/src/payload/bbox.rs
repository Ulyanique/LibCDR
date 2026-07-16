//! Bounding-box payload decoder (`bbox` → typically `page*.dat`).
//!
//! # Layout (Likely for object boxes)
//!
//! 16-byte records observed as four little-endian `i32` values:
//! `(x1, y1, x2, y2)` in page units (0.1 µm; `10_000` units/mm).
//!
//! Object box on `re02` is 500_000 × 300_000 units = 50 × 30 mm.
//! Page-level boxes may use the same unit but different semantics.

use super::trfd::UNITS_PER_MM;
use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Raw bounding box payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BBoxPayload {
    /// First corner X.
    pub x1: i32,
    /// First corner Y.
    pub y1: i32,
    /// Second corner X.
    pub x2: i32,
    /// Second corner Y.
    pub y2: i32,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

impl BBoxPayload {
    /// `x2 - x1` (may be negative depending on coordinate system).
    pub fn dx(&self) -> i32 {
        self.x2.saturating_sub(self.x1)
    }

    /// `y2 - y1`.
    pub fn dy(&self) -> i32 {
        self.y2.saturating_sub(self.y1)
    }

    /// Absolute width in millimetres.
    pub fn width_mm(&self) -> f64 {
        f64::from(self.dx().saturating_abs()) / UNITS_PER_MM
    }

    /// Absolute height in millimetres.
    pub fn height_mm(&self) -> f64 {
        f64::from(self.dy().saturating_abs()) / UNITS_PER_MM
    }
}

/// Decode a 16-byte `bbox` payload.
pub fn decode_bbox(bytes: &[u8]) -> Result<BBoxPayload> {
    if bytes.len() != 16 {
        return Err(Error::binary(
            0,
            format!("bbox payload must be 16 bytes, got {}", bytes.len()),
        ));
    }
    let x1 = i32::from_le_bytes(bytes[0..4].try_into().unwrap_or([0; 4]));
    let y1 = i32::from_le_bytes(bytes[4..8].try_into().unwrap_or([0; 4]));
    let x2 = i32::from_le_bytes(bytes[8..12].try_into().unwrap_or([0; 4]));
    let y2 = i32::from_le_bytes(bytes[12..16].try_into().unwrap_or([0; 4]));
    let bbox = BBoxPayload {
        x1,
        y1,
        x2,
        y2,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    };
    if !looks_like_coordinates(&bbox) {
        return Err(Error::binary(
            0,
            "bbox bytes do not look like coordinate i32 quadruple",
        ));
    }
    Ok(bbox)
}

/// Encode a 16-byte `bbox` payload (`x1,y1,x2,y2` little-endian `i32`).
pub fn encode_bbox(x1: i32, y1: i32, x2: i32, y2: i32) -> [u8; 16] {
    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&x1.to_le_bytes());
    out[4..8].copy_from_slice(&y1.to_le_bytes());
    out[8..12].copy_from_slice(&x2.to_le_bytes());
    out[12..16].copy_from_slice(&y2.to_le_bytes());
    out
}

/// Translate all four corners of a `bbox` blob by `(dx_units, dy_units)`.
pub fn patch_bbox_translate(bytes: &mut [u8], dx_units: i32, dy_units: i32) -> Result<()> {
    let mut bbox = decode_bbox(bytes)?;
    bbox.x1 = bbox.x1.saturating_add(dx_units);
    bbox.y1 = bbox.y1.saturating_add(dy_units);
    bbox.x2 = bbox.x2.saturating_add(dx_units);
    bbox.y2 = bbox.y2.saturating_add(dy_units);
    bytes.copy_from_slice(&encode_bbox(bbox.x1, bbox.y1, bbox.x2, bbox.y2));
    Ok(())
}

/// Reject GUID/ASCII-looking blobs mistaken for coordinates.
///
/// Page boxes on current samples sit roughly in ±2e6 (µm-scale). Values near
/// `i32::MAX` or dense printable ASCII in the raw bytes are treated as non-bbox.
fn looks_like_coordinates(bbox: &BBoxPayload) -> bool {
    const MAX_ABS: i32 = 50_000_000;
    let vals = [bbox.x1, bbox.y1, bbox.x2, bbox.y2];
    if vals.iter().any(|v| v.saturating_abs() > MAX_ABS) {
        return false;
    }
    // All-zero is technically a box, but usually empty/unused — keep it.
    let printable_ascii = bbox
        .raw
        .data
        .iter()
        .filter(|b| (0x20..=0x7e).contains(*b))
        .count();
    if printable_ascii >= 12 {
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_decode_roundtrip() {
        let bytes = encode_bbox(-100, 200, 300, -400);
        let b = decode_bbox(&bytes).unwrap();
        assert_eq!((b.x1, b.y1, b.x2, b.y2), (-100, 200, 300, -400));
    }

    #[test]
    fn translate_shifts_corners() {
        let mut bytes = encode_bbox(0, 0, 10_000, 20_000);
        patch_bbox_translate(&mut bytes, 100_000, -50_000).unwrap();
        let b = decode_bbox(&bytes).unwrap();
        assert_eq!(b.x1, 100_000);
        assert_eq!(b.y1, -50_000);
        assert_eq!(b.x2, 110_000);
        assert_eq!(b.y2, -30_000);
    }
}
