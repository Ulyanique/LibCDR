//! Preservation of unrecognized binary / structured payloads.

use serde::{Deserialize, Serialize};

/// Opaque bytes that must survive round-trips until decoded.
///
/// Unknown regions are labeled (`UNKNOWN_xxx`) rather than discarded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnknownBytes {
    /// Stable label, e.g. `UNKNOWN_0x0018_len32`.
    pub label: String,
    /// Absolute offset in the source buffer, if known.
    pub offset: Option<u64>,
    /// Raw payload.
    #[serde(with = "serde_bytes_hex")]
    pub data: Vec<u8>,
}

impl UnknownBytes {
    /// Create an unknown payload with an explicit label.
    pub fn new(label: impl Into<String>, data: impl Into<Vec<u8>>) -> Self {
        Self {
            label: label.into(),
            offset: None,
            data: data.into(),
        }
    }

    /// Create a labeled unknown region at `offset`.
    pub fn at(offset: u64, data: impl Into<Vec<u8>>) -> Self {
        let bytes = data.into();
        let label = format!("UNKNOWN_0x{offset:08X}_len{}", bytes.len());
        Self {
            label,
            offset: Some(offset),
            data: bytes,
        }
    }

    /// Number of preserved bytes.
    pub fn len(&self) -> usize {
        self.data.len()
    }

    /// Returns `true` when no bytes are stored.
    pub fn is_empty(&self) -> bool {
        self.data.is_empty()
    }
}

mod serde_bytes_hex {
    use super::hex;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        // Keep JSON readable for research dumps; truncate very large blobs.
        const MAX: usize = 64;
        if bytes.len() <= MAX {
            serializer.serialize_str(&hex::encode(bytes))
        } else {
            let head = hex::encode(&bytes[..MAX]);
            serializer.serialize_str(&format!("{head}…(+{} bytes)", bytes.len() - MAX))
        }
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
    where
        D: Deserializer<'de>,
    {
        let s = String::deserialize(deserializer)?;
        if let Some((head, _)) = s.split_once('…') {
            hex::decode(head).map_err(serde::de::Error::custom)
        } else {
            hex::decode(&s).map_err(serde::de::Error::custom)
        }
    }
}

// Tiny hex helpers without an extra dependency.
mod hex {
    pub fn encode(bytes: &[u8]) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(bytes.len() * 2);
        for &b in bytes {
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
        out
    }

    pub fn decode(s: &str) -> Result<Vec<u8>, String> {
        if s.len() % 2 != 0 {
            return Err("odd hex length".into());
        }
        let mut out = Vec::with_capacity(s.len() / 2);
        let bytes = s.as_bytes();
        for i in (0..bytes.len()).step_by(2) {
            let hi = from_hex(bytes[i])?;
            let lo = from_hex(bytes[i + 1])?;
            out.push((hi << 4) | lo);
        }
        Ok(out)
    }

    fn from_hex(b: u8) -> Result<u8, String> {
        match b {
            b'0'..=b'9' => Ok(b - b'0'),
            b'a'..=b'f' => Ok(b - b'a' + 10),
            b'A'..=b'F' => Ok(b - b'A' + 10),
            _ => Err(format!("invalid hex digit: {}", b as char)),
        }
    }
}
