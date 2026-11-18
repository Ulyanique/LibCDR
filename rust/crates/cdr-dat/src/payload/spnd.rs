//! Immediate `spnd` descriptor (text / style index — **Hypothesis**).
//!
//! Observed on artistic text objects (`re19` / `re20` / `re09`):
//!
//! ```text
//! stream_id = 0xFFFFFFFF (immediate)
//! size      = 4
//! offset    = value (1 on current samples)
//! reserved  = 0
//! ```
//!
//! Correlates strongly with text features in `cdr-lab learn` (CH00020).

use crate::indirection::IndirectionRecord;
use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Decoded immediate `spnd` value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpndPayload {
    /// Immediate value from the descriptor `offset` field.
    pub value: u32,
    /// Declared `size` field (usually 4).
    pub declared_size: u32,
    /// Original 16-byte descriptor.
    pub raw: UnknownBytes,
}

/// Decode `spnd` from its size-16 indirection record.
pub fn decode_spnd_record(record: &IndirectionRecord) -> Result<SpndPayload> {
    if !record.is_immediate() {
        return Err(Error::binary(
            0,
            format!(
                "spnd expected immediate stream_id, got {}",
                record.stream_id
            ),
        ));
    }
    Ok(SpndPayload {
        value: record.offset,
        declared_size: record.size,
        raw: UnknownBytes::new(
            format!("spnd_imm_value_{}", record.offset),
            record.to_bytes().to_vec(),
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::indirection::STREAM_IMMEDIATE;

    #[test]
    fn decodes_immediate_one() {
        let record = IndirectionRecord {
            stream_id: STREAM_IMMEDIATE,
            size: 4,
            offset: 1,
            reserved: 0,
        };
        let spnd = decode_spnd_record(&record).unwrap();
        assert_eq!(spnd.value, 1);
        assert_eq!(spnd.declared_size, 4);
    }
}
