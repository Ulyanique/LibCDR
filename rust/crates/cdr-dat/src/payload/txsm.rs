//! Text story / string blob (`txsm` → page stream).
//!
//! # Trailing string (Likely — `re19` / `re09`)
//!
//! Near the end of the blob:
//!
//! ```text
//! u32 length
//! bytes[length]   // ASCII when length == char count (`Hello` → 5)
//!                 // UTF-16LE when length == byte count (`Привет` → 12)
//! ```

use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// One extracted text run from a `txsm` blob.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TxsmString {
    /// Byte offset of the `u32` length field.
    pub offset: u32,
    /// Declared length field.
    pub length: u32,
    /// Decoded text.
    pub text: String,
    /// Encoding used for decoding.
    pub encoding: TxsmEncoding,
}

/// How the trailing string bytes were interpreted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TxsmEncoding {
    /// Latin-1 / ASCII bytes, `length` = character count.
    Ascii,
    /// UTF-16LE, `length` = byte count.
    Utf16Le,
}

/// Decoded `txsm` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TxsmPayload {
    /// Extracted strings (usually one primary story string).
    pub strings: Vec<TxsmString>,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

/// Decode a `txsm` payload blob.
pub fn decode_txsm(bytes: &[u8]) -> Result<TxsmPayload> {
    if bytes.len() < 8 {
        return Err(Error::binary(
            0,
            format!("txsm payload too small: {} bytes", bytes.len()),
        ));
    }

    Ok(TxsmPayload {
        strings: extract_strings(bytes),
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

fn extract_strings(bytes: &[u8]) -> Vec<TxsmString> {
    let mut out = Vec::new();
    // Prefer trailing region — primary story string lives at the end on samples.
    let start = bytes.len().saturating_sub(256);
    let mut i = start;
    while i + 4 < bytes.len() {
        let length = u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap_or([0; 4]));
        let len = length as usize;
        if len == 0 || i + 4 + len > bytes.len() || len > 256 {
            i += 1;
            continue;
        }
        let payload = &bytes[i + 4..i + 4 + len];
        if let Some((text, encoding)) = decode_run(payload, length) {
            // Avoid JSON style blobs / tiny numeric false-positives.
            let trimmed = text.trim();
            if trimmed.chars().count() >= 2
                && trimmed.chars().any(|c| c.is_alphabetic())
                && !trimmed.starts_with('{')
                && !trimmed.starts_with('[')
            {
                out.push(TxsmString {
                    offset: i as u32,
                    length,
                    text: trimmed.to_owned(),
                    encoding,
                });
                i += 4 + len;
                continue;
            }
        }
        i += 1;
    }
    // Prefer later (trailing) hits; keep unique by text.
    out.sort_by_key(|s| std::cmp::Reverse(s.offset));
    let mut dedup = Vec::new();
    for s in out {
        if !dedup.iter().any(|p: &TxsmString| p.text == s.text) {
            dedup.push(s);
        }
    }
    dedup
}

fn decode_run(payload: &[u8], length: u32) -> Option<(String, TxsmEncoding)> {
    if payload.iter().all(|b| (0x20..=0x7E).contains(b) || *b == b'\t' || *b == b'\n') {
        let s = String::from_utf8(payload.to_vec()).ok()?;
        return Some((s, TxsmEncoding::Ascii));
    }
    if length % 2 == 0 && payload.len() >= 2 {
        let units: Vec<u16> = payload
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let s = String::from_utf16(&units).ok()?;
        if !s.is_empty() && s.chars().all(|c| !c.is_control() || c == '\n' || c == '\t') {
            return Some((s, TxsmEncoding::Utf16Le));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_tiny() {
        assert!(decode_txsm(&[0; 4]).is_err());
    }

    #[test]
    fn ascii_hello_frame() {
        let mut bytes = vec![0u8; 32];
        bytes.extend_from_slice(&5u32.to_le_bytes());
        bytes.extend_from_slice(b"Hello");
        let p = decode_txsm(&bytes).unwrap();
        assert_eq!(p.strings.len(), 1);
        assert_eq!(p.strings[0].text, "Hello");
        assert_eq!(p.strings[0].encoding, TxsmEncoding::Ascii);
    }
}
