//! Font payload decoder (`font` chunks → `data1.dat`).
//!
//! # Layout (Likely — observed on ZCF samples)
//!
//! ```text
//! 0x00  u32   font_id / flags
//! 0x04  u32   name_slot_bytes (typically 64)
//! 0x08  [10]  style_bytes
//! 0x12  UTF-16LE family name in name_slot_bytes
//! 0x12+slot [6] unknown gap
//! next  UTF-16LE script/charset name in name_slot_bytes
//! next  u32,u32,u32   unknown triad
//! next  UTF-16LE PostScript / full name (remaining bytes)
//! ```


use super::utf16::read_utf16le_z;
use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

include!(concat!(env!("OUT_DIR"), "/font_header_generated.rs"));

/// Decoded font table record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FontPayload {
    /// Raw identifier / flags at offset 0.
    pub font_id: u32,
    /// Declared string slot size in bytes (usually 64).
    pub name_slot_bytes: u32,
    /// 10-byte style block at offset 8.
    pub style_bytes: Vec<u8>,
    /// Family name (e.g. `Arial`).
    pub family: Option<String>,
    /// Script / charset label (e.g. `Western`, `Japanese`).
    pub script: Option<String>,
    /// PostScript or full name (e.g. `ArialMT`, `MS-Gothic`).
    pub postscript_name: Option<String>,
    /// Unknown triad after script slot.
    pub unknown_triad: [u32; 3],
    /// Entire original payload (round-trip safe).
    pub raw: UnknownBytes,
}

/// Decode a `font` payload blob.
pub fn decode_font(bytes: &[u8]) -> Result<FontPayload> {
    if bytes.len() < 32 {
        return Err(Error::binary(
            0,
            format!("font payload too small: {} bytes", bytes.len()),
        ));
    }

    let header = decode(bytes)?;

    let font_id = header.font_id;
    let name_slot_bytes = header.name_slot_bytes;
    if name_slot_bytes == 0 || name_slot_bytes > 512 || name_slot_bytes % 2 != 0 {
        return Err(Error::binary(
            4,
            format!("implausible name slot size {name_slot_bytes}"),
        ));
    }
    let slot = name_slot_bytes as usize;
    if bytes.len() < 18 + slot {
        return Err(Error::binary(0, "font payload truncated before name slot"));
    }

    let style_bytes = header.style_bytes;
    let family = read_utf16le_z(bytes, 18, slot);

    let gap = 6usize;
    let script_off = 18 + slot + gap;
    let script = if bytes.len() >= script_off + slot {
        read_utf16le_z(bytes, script_off, slot)
    } else {
        None
    };

    let triad_off = script_off + slot;
    let mut unknown_triad = [0u32; 3];
    if bytes.len() >= triad_off + 12 {
        for (i, slot_v) in unknown_triad.iter_mut().enumerate() {
            let o = triad_off + i * 4;
            *slot_v = u32::from_le_bytes(bytes[o..o + 4].try_into().unwrap_or([0; 4]));
        }
    }

    let ps_off = triad_off + 12;
    let postscript_name = if ps_off < bytes.len() {
        read_utf16le_z(bytes, ps_off, bytes.len() - ps_off)
    } else {
        None
    };

    Ok(FontPayload {
        font_id,
        name_slot_bytes,
        style_bytes,
        family,
        script,
        postscript_name,
        unknown_triad,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_tiny() {
        assert!(decode_font(&[0; 8]).is_err());
    }
}
