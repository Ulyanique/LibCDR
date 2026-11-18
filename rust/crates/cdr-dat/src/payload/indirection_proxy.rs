//! A fixed-size 16-byte proxy for a size-16 indirection record.
//!
//! Exists so the `cdr-codegen` `FieldType::Indirection` can emit a concrete
//! struct field without coupling the generated code to the internal
//! [`crate::indirection::IndirectionRecord`]. It carries the same four
//! little-endian `u32` values.

use serde::{Deserialize, Serialize};

/// 16-byte indirection / descriptor record (`stream_id, size, offset, reserved`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndirectionProxy {
    /// Stream identifier (`0xFFFF_FFFF` = immediate).
    pub stream_id: u32,
    /// Referenced byte length (or type-specific meaning when immediate).
    pub size: u32,
    /// Byte offset into the stream (or immediate value).
    pub offset: u32,
    /// Usually zero; preserved verbatim.
    pub reserved: u32,
}

impl IndirectionProxy {
    /// Decode exactly 16 little-endian bytes.
    pub fn decode(bytes: [u8; 16]) -> Self {
        let s = |o: usize| u32::from_le_bytes(bytes[o..o + 4].try_into().unwrap());
        Self {
            stream_id: s(0),
            size: s(4),
            offset: s(8),
            reserved: s(12),
        }
    }

    /// Encode back to 16 little-endian bytes.
    pub fn encode(&self) -> [u8; 16] {
        let mut out = [0u8; 16];
        out[0..4].copy_from_slice(&self.stream_id.to_le_bytes());
        out[4..8].copy_from_slice(&self.size.to_le_bytes());
        out[8..12].copy_from_slice(&self.offset.to_le_bytes());
        out[12..16].copy_from_slice(&self.reserved.to_le_bytes());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let p = IndirectionProxy {
            stream_id: 2,
            size: 0x1000,
            offset: 0x20,
            reserved: 0,
        };
        assert_eq!(IndirectionProxy::decode(p.encode()), p);
    }
}
