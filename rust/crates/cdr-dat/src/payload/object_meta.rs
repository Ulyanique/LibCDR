//! Metadata chunk decoders for previously-unknown modern-CDR leaves
//! (`flgs`, `spid`, `usdn`, `obbx`, `ftil`).
//!
//! # Confidence
//!
//! Layouts are **Likely** (multi-sample, structural). See
//! `knowledge/CH00030` and `docs/ModernCoverage.md`. They are preserved as
//! [`UnknownBytes`] on the graph regardless.

use cdr_core::{Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Immediate `u32` bit-flags chunk (`flgs`) — page / layer / object level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlagsPayload {
    /// Raw flag bits.
    pub flags: u32,
}

/// A 16-byte object id (`spid`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpriteIdPayload {
    /// 16 raw bytes (GUID-like).
    pub id: [u8; 16],
}

/// Immediate sequential id (`usdn`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsdnPayload {
    /// Sequential id (decrements in reverse document order).
    pub value: u32,
}

/// Two bounding boxes (`obbx`): 32 bytes = 2 × 4×`i32`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObBoxes {
    /// First box (equals the object's `bbox`).
    pub tight: BboxQuad,
    /// Second box (slightly inset / control-point bounds).
    pub loose: BboxQuad,
}

/// Four little-endian `i32` coordinates `(x1, y1, x2, y2)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BboxQuad {
    /// First corner X.
    pub x1: i32,
    /// First corner Y.
    pub y1: i32,
    /// Second corner X.
    pub x2: i32,
    /// Second corner Y.
    pub y2: i32,
}

/// Fill transform (`ftil`): 48 bytes = 6×`f64`, identity on the corpus.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FillTransform {
    /// `xx` (scale X).
    pub xx: f64,
    /// `xy` (shear).
    pub xy: f64,
    /// `tx` (translate X).
    pub tx: f64,
    /// `yx` (shear).
    pub yx: f64,
    /// `yy` (scale Y).
    pub yy: f64,
    /// `ty` (translate Y).
    pub ty: f64,
}

/// Decode `flgs` immediate value from a `u32` (from the size-16 descriptor's
/// `offset` field for immediate records).
pub fn decode_flags(flags: u32) -> FlagsPayload {
    FlagsPayload { flags }
}

/// Decode `spid` from a resolved 16-byte slice.
pub fn decode_sprite_id(bytes: &[u8]) -> Result<SpriteIdPayload> {
    if bytes.len() < 16 {
        return Err(cdr_core::Error::binary(
            0,
            format!("spid requires 16 bytes, got {}", bytes.len()),
        ));
    }
    let mut id = [0u8; 16];
    id.copy_from_slice(&bytes[..16]);
    Ok(SpriteIdPayload { id })
}

/// Decode `usdn` immediate value from a `u32`.
pub fn decode_usdn(value: u32) -> UsdnPayload {
    UsdnPayload { value }
}

/// Decode `obbx` from a resolved 32-byte slice (2 × 4×`i32`).
pub fn decode_obbx(bytes: &[u8]) -> Result<ObBoxes> {
    if bytes.len() < 32 {
        return Err(cdr_core::Error::binary(
            0,
            format!("obbx requires 32 bytes, got {}", bytes.len()),
        ));
    }
    let q = |o: usize| BboxQuad {
        x1: i32::from_le_bytes(bytes[o..o + 4].try_into().unwrap()),
        y1: i32::from_le_bytes(bytes[o + 4..o + 8].try_into().unwrap()),
        x2: i32::from_le_bytes(bytes[o + 8..o + 12].try_into().unwrap()),
        y2: i32::from_le_bytes(bytes[o + 12..o + 16].try_into().unwrap()),
    };
    Ok(ObBoxes {
        tight: q(0),
        loose: q(16),
    })
}

/// Decode `ftil` from a resolved 48-byte slice (6×`f64`).
pub fn decode_fill_transform(bytes: &[u8]) -> Result<FillTransform> {
    if bytes.len() < 48 {
        return Err(cdr_core::Error::binary(
            0,
            format!("ftil requires 48 bytes, got {}", bytes.len()),
        ));
    }
    let f = |o: usize| f64::from_le_bytes(bytes[o..o + 8].try_into().unwrap());
    Ok(FillTransform {
        xx: f(0),
        xy: f(8),
        tx: f(16),
        yx: f(24),
        yy: f(32),
        ty: f(40),
    })
}

/// Decoded `lnkt` (linked-resource) record — structural (Likely).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkRecord {
    /// Declared record length (first `u32`).
    pub total_size: u32,
    /// Raw remaining header fields (semantics not yet decoded).
    pub header: Vec<u32>,
    /// Raw bytes for round-trip safety.
    pub raw: UnknownBytes,
}

/// Decode a `lnkt` record (size-16 indirection target in `data1.dat`).
pub fn decode_link_record(bytes: &[u8]) -> Result<LinkRecord> {
    if bytes.len() < 4 {
        return Err(cdr_core::Error::binary(0, "lnkt record too small"));
    }
    let total_size = u32::from_le_bytes(bytes[0..4].try_into().unwrap());
    let mut header = Vec::new();
    let mut i = 4;
    while i + 4 <= bytes.len() && header.len() < 8 {
        header.push(u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap()));
        i += 4;
    }
    Ok(LinkRecord {
        total_size,
        header,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

/// Parsed header of `content/data/Bitmaps.dat` (container, Likely).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BitmapsHeader {
    /// Number of embedded bitmaps.
    pub bitmap_count: u32,
    /// Version / flags field.
    pub version: u32,
    /// Unknown field.
    pub unknown: u32,
    /// Total data size (file length - 8 on the sample corpus).
    pub total_data_size: u32,
}

/// Parse the `Bitmaps.dat` container header (first 16 bytes).
pub fn parse_bitmaps_header(bytes: &[u8]) -> Result<BitmapsHeader> {
    if bytes.len() < 16 {
        return Err(cdr_core::Error::binary(0, "Bitmaps.dat header too small"));
    }
    Ok(BitmapsHeader {
        bitmap_count: u32::from_le_bytes(bytes[0..4].try_into().unwrap()),
        version: u32::from_le_bytes(bytes[4..8].try_into().unwrap()),
        unknown: u32::from_le_bytes(bytes[8..12].try_into().unwrap()),
        total_data_size: u32::from_le_bytes(bytes[12..16].try_into().unwrap()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_obbx_two_boxes() {
        let mut b = vec![0u8; 32];
        b[0..4].copy_from_slice(&1i32.to_le_bytes());
        b[4..8].copy_from_slice(&2i32.to_le_bytes());
        b[8..12].copy_from_slice(&3i32.to_le_bytes());
        b[12..16].copy_from_slice(&4i32.to_le_bytes());
        b[16..20].copy_from_slice(&5i32.to_le_bytes());
        b[20..24].copy_from_slice(&6i32.to_le_bytes());
        let o = decode_obbx(&b).unwrap();
        assert_eq!(o.tight, BboxQuad { x1: 1, y1: 2, x2: 3, y2: 4 });
        assert_eq!(o.loose, BboxQuad { x1: 5, y1: 6, x2: 0, y2: 0 });
    }

    #[test]
    fn decode_fill_transform_identity() {
        let mut b = vec![0u8; 48];
        b[0..8].copy_from_slice(&1.0f64.to_le_bytes());
        b[8..16].copy_from_slice(&0.0f64.to_le_bytes());
        b[16..24].copy_from_slice(&0.0f64.to_le_bytes());
        b[24..32].copy_from_slice(&0.0f64.to_le_bytes());
        b[32..40].copy_from_slice(&1.0f64.to_le_bytes());
        let ft = decode_fill_transform(&b).unwrap();
        assert_eq!(ft.xx, 1.0);
        assert_eq!(ft.yy, 1.0);
        assert_eq!(ft.tx, 0.0);
    }

    #[test]
    fn decode_sprite_id_roundtrip() {
        let bytes = (0..16u8).collect::<Vec<_>>();
        let spid = decode_sprite_id(&bytes).unwrap();
        assert_eq!(spid.id[0], 0);
        assert_eq!(spid.id[15], 15);
    }

    #[test]
    fn rejects_short() {
        assert!(decode_obbx(&[0; 8]).is_err());
        assert!(decode_sprite_id(&[0; 4]).is_err());
        assert!(decode_fill_transform(&[0; 4]).is_err());
    }

    #[test]
    fn decode_link_record_parses_header() {
        let mut b = vec![0u8; 52];
        b[0..4].copy_from_slice(&0x34u32.to_le_bytes());
        b[4..8].copy_from_slice(&1u32.to_le_bytes());
        b[8..12].copy_from_slice(&0x0cu32.to_le_bytes());
        let lr = decode_link_record(&b).unwrap();
        assert_eq!(lr.total_size, 0x34);
        assert_eq!(lr.header[0], 1);
        assert_eq!(lr.header[1], 0x0c);
    }

    #[test]
    fn parse_bitmaps_header_counts() {
        let mut b = vec![0u8; 32];
        b[0..4].copy_from_slice(&7u32.to_le_bytes());
        b[4..8].copy_from_slice(&1u32.to_le_bytes());
        b[12..16].copy_from_slice(&9_285_626u32.to_le_bytes());
        let h = parse_bitmaps_header(&b).unwrap();
        assert_eq!(h.bitmap_count, 7);
        assert_eq!(h.version, 1);
        assert_eq!(h.total_data_size, 9_285_626);
    }
}
