//! Transform descriptor (`trfd`).
//!
//! # Layout (Likely)
//!
//! 96-byte records observed on page objects:
//!
//! ```text
//! 0x00  u32   size (= 96)
//! …
//! 0x28  f64×6  xx, xy, tx, yx, yy, ty
//! ```
//!
//! Evidence:
//! - `re02`→`re11`: only `tx` changes by `+100_000` (= +10 mm)
//! - `re12` 45°: `atan2(yx, xx) == 45°`, with
//!   `sx = hypot(xx,yx)`, `sy = hypot(xy,yy)` matching the unrotated scales
//!
//! Page unit = 0.1 µm (`10_000` / mm, `254_000` / inch).

use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Page units per millimetre (10 units/µm × 1000).
pub const UNITS_PER_MM: f64 = 10_000.0;

/// Page units per inch (matches outline width unit system).
pub const UNITS_PER_INCH: f64 = 254_000.0;

/// Decoded transform payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrfdPayload {
    /// Declared size at offset 0 (usually 96).
    pub declared_size: u32,
    /// Six doubles starting at `0x28`, when present.
    pub matrix: Option<AffineMatrix>,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

/// Affine matrix extracted from `trfd`.
///
/// Linear part:
/// ```text
/// | xx  xy |
/// | yx  yy |
/// ```
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AffineMatrix {
    /// `xx` (was `d0`).
    pub xx: f64,
    /// `xy` (was `d1`).
    pub xy: f64,
    /// Translation X in page units.
    pub tx: f64,
    /// `yx` (was `d3`).
    pub yx: f64,
    /// `yy` (was `d4`).
    pub yy: f64,
    /// Translation Y in page units.
    pub ty: f64,
}

impl AffineMatrix {
    /// `tx` in millimetres.
    pub fn tx_mm(&self) -> f64 {
        self.tx / UNITS_PER_MM
    }

    /// `ty` in millimetres.
    pub fn ty_mm(&self) -> f64 {
        self.ty / UNITS_PER_MM
    }

    /// Rotation angle in degrees from `atan2(yx, xx)` (**Likely**).
    pub fn rotation_deg(&self) -> f64 {
        self.yx.atan2(self.xx).to_degrees()
    }

    /// X scale `hypot(xx, yx)`.
    pub fn scale_x(&self) -> f64 {
        self.xx.hypot(self.yx)
    }

    /// Y scale `hypot(xy, yy)`.
    pub fn scale_y(&self) -> f64 {
        self.xy.hypot(self.yy)
    }
}

/// Decode a `trfd` blob.
pub fn decode_trfd(bytes: &[u8]) -> Result<TrfdPayload> {
    if bytes.len() < 16 {
        return Err(Error::binary(
            0,
            format!("trfd payload too small: {} bytes", bytes.len()),
        ));
    }
    let declared_size = u32::from_le_bytes(bytes[0..4].try_into().unwrap_or([0; 4]));
    let matrix = if bytes.len() >= 0x28 + 48 {
        let mut vals = [0.0f64; 6];
        for (i, slot) in vals.iter_mut().enumerate() {
            let o = 0x28 + i * 8;
            *slot = f64::from_le_bytes(bytes[o..o + 8].try_into().unwrap_or([0; 8]));
        }
        if vals.iter().any(|v| v.is_finite()) {
            Some(AffineMatrix {
                xx: vals[0],
                xy: vals[1],
                tx: vals[2],
                yx: vals[3],
                yy: vals[4],
                ty: vals[5],
            })
        } else {
            None
        }
    } else {
        None
    };

    Ok(TrfdPayload {
        declared_size,
        matrix,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

/// Convert page units to millimetres.
pub fn units_to_mm(units: f64) -> f64 {
    units / UNITS_PER_MM
}

/// Convert millimetres to page units.
pub fn mm_to_units(mm: f64) -> f64 {
    mm * UNITS_PER_MM
}

/// Offset of the 6×`f64` affine matrix inside a `trfd` blob.
pub const TRFD_MATRIX_OFFSET: usize = 0x28;

/// Patch the affine matrix into an existing `trfd` blob (preserves header/tail).
pub fn patch_trfd_matrix(bytes: &mut [u8], matrix: &AffineMatrix) -> Result<()> {
    let end = TRFD_MATRIX_OFFSET + 48;
    if bytes.len() < end {
        return Err(Error::binary(
            0,
            format!(
                "trfd payload too small to patch matrix: {} bytes (need {end})",
                bytes.len()
            ),
        ));
    }
    let vals = [
        matrix.xx, matrix.xy, matrix.tx, matrix.yx, matrix.yy, matrix.ty,
    ];
    for (i, v) in vals.iter().enumerate() {
        let o = TRFD_MATRIX_OFFSET + i * 8;
        bytes[o..o + 8].copy_from_slice(&v.to_le_bytes());
    }
    Ok(())
}

/// Encode a `trfd` payload.
///
/// When `template` is provided (typical: original blob), unknown header/tail
/// bytes are preserved and only the matrix at [`TRFD_MATRIX_OFFSET`] is rewritten.
/// Otherwise a minimal 96-byte stub is allocated (`declared_size = 96`).
pub fn encode_trfd(matrix: &AffineMatrix, template: Option<&[u8]>) -> Result<Vec<u8>> {
    let mut bytes = match template {
        Some(t) if t.len() >= TRFD_MATRIX_OFFSET + 48 => t.to_vec(),
        Some(t) => {
            let mut v = t.to_vec();
            v.resize(96, 0);
            if v.len() >= 4 {
                v[0..4].copy_from_slice(&96u32.to_le_bytes());
            }
            v
        }
        None => {
            let mut v = vec![0u8; 96];
            v[0..4].copy_from_slice(&96u32.to_le_bytes());
            v
        }
    };
    patch_trfd_matrix(&mut bytes, matrix)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ten_mm_is_100000_units() {
        assert_eq!((10.0 * UNITS_PER_MM) as i64, 100_000);
    }

    #[test]
    fn rejects_tiny() {
        assert!(decode_trfd(&[0; 4]).is_err());
    }

    #[test]
    fn encode_roundtrip_preserves_matrix() {
        let m = AffineMatrix {
            xx: 1.0,
            xy: 0.0,
            tx: 100_000.0,
            yx: 0.0,
            yy: 1.0,
            ty: -50_000.0,
        };
        let bytes = encode_trfd(&m, None).unwrap();
        assert_eq!(bytes.len(), 96);
        let decoded = decode_trfd(&bytes).unwrap();
        let got = decoded.matrix.expect("matrix");
        assert!((got.tx - m.tx).abs() < 1e-9);
        assert!((got.ty - m.ty).abs() < 1e-9);
        assert!((got.xx - 1.0).abs() < 1e-9);
    }

    #[test]
    fn patch_preserves_prefix() {
        let mut bytes = vec![0u8; 96];
        bytes[0..4].copy_from_slice(&96u32.to_le_bytes());
        bytes[8] = 0xAB;
        let m = AffineMatrix {
            xx: 2.0,
            xy: 0.0,
            tx: 1.0,
            yx: 0.0,
            yy: 2.0,
            ty: 3.0,
        };
        patch_trfd_matrix(&mut bytes, &m).unwrap();
        assert_eq!(bytes[8], 0xAB);
        assert_eq!(
            f64::from_le_bytes(bytes[0x28..0x30].try_into().unwrap()),
            2.0
        );
    }
}
