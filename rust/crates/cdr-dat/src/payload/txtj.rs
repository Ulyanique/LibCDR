//! Text-adjacent table blob (`txtj` → page stream).
//!
//! # Layout (Hypothesis — `re19` / `re20` / `re09`)
//!
//! ```text
//! u32 header        // varies per document (hash / id?)
//! u32 field         // 81 (0x51) on current artistic-text samples
//! u16[…] code_units // UTF-16 code units; punctuation/class inventory
//! ```
//!
//! This is **not** the story string (`txsm` holds `Hello` / `Привет`).
//! `txtj` still correlates with text objects (CH00020).

use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Decoded `txtj` payload summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TxtjPayload {
    /// First `u32` (varies across documents).
    pub header: u32,
    /// Second `u32` (81 on current RE text samples).
    pub field: u32,
    /// UTF-16 code units after the 8-byte header.
    pub code_units: Vec<u16>,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

impl TxtjPayload {
    /// Number of code units.
    pub fn code_unit_count(&self) -> usize {
        self.code_units.len()
    }

    /// Unique code points (sorted).
    pub fn unique_code_units(&self) -> Vec<u16> {
        // [ОБУЧЕНИЕ/ИСПРАВЛЕНИЕ БАГА]
        // Изначально здесь было: `let mut set: Vec<u16> = self.code_units.iter().copied().collect();`
        // Линтер Clippy подсказал, что это неоптимально (предупреждение `iter_cloned_collect`).
        // Метод `to_vec()` работает быстрее, так как он использует оптимизированное
        // копирование блоков памяти под капотом (например, `memcpy` в C), вместо
        // итерации по одному элементу и выделения памяти на ходу.
        // Как делать не нужно: собирать вектор через итератор примитивов (копируемых типов),
        // если есть метод `to_vec()`.
        let mut set: Vec<u16> = self.code_units.to_vec();
        set.sort_unstable();
        set.dedup();
        set
    }
}

/// Decode a `txtj` stream payload.
pub fn decode_txtj(bytes: &[u8]) -> Result<TxtjPayload> {
    if bytes.len() < 8 {
        return Err(Error::binary(
            0,
            format!("txtj payload too small: {} bytes", bytes.len()),
        ));
    }
    let header = u32::from_le_bytes(bytes[0..4].try_into().unwrap_or([0; 4]));
    let field = u32::from_le_bytes(bytes[4..8].try_into().unwrap_or([0; 4]));
    let mut code_units = Vec::with_capacity((bytes.len() - 8) / 2);
    let mut i = 8usize;
    while i + 2 <= bytes.len() {
        code_units.push(u16::from_le_bytes(bytes[i..i + 2].try_into().unwrap_or([0; 2])));
        i += 2;
    }
    Ok(TxtjPayload {
        header,
        field,
        code_units,
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_header_and_units() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&0x1122_3344u32.to_le_bytes());
        bytes.extend_from_slice(&81u32.to_le_bytes());
        bytes.extend_from_slice(&0x0021u16.to_le_bytes()); // '!'
        bytes.extend_from_slice(&0x0025u16.to_le_bytes()); // '%'
        let t = decode_txtj(&bytes).unwrap();
        assert_eq!(t.header, 0x1122_3344);
        assert_eq!(t.field, 81);
        assert_eq!(t.code_units, vec![0x21, 0x25]);
    }
}
