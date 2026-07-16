//! Endian-aware binary reader with offset tracking.

use cdr_core::{Error, Result};

/// Cursor over a byte slice with little-endian helpers (Corel RIFF is LE).
#[derive(Debug, Clone)]
pub struct BinaryReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BinaryReader<'a> {
    /// Create a reader at offset 0.
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    /// Create a reader starting at `offset`.
    pub fn at(data: &'a [u8], offset: usize) -> Result<Self> {
        if offset > data.len() {
            return Err(Error::binary(
                offset as u64,
                format!("offset past end (len={})", data.len()),
            ));
        }
        Ok(Self { data, pos: offset })
    }

    /// Current absolute offset.
    pub fn position(&self) -> usize {
        self.pos
    }

    /// Remaining bytes.
    pub fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    /// Underlying buffer.
    pub fn data(&self) -> &'a [u8] {
        self.data
    }

    /// Seek to an absolute offset.
    pub fn seek(&mut self, offset: usize) -> Result<()> {
        if offset > self.data.len() {
            return Err(Error::binary(
                offset as u64,
                format!("seek past end (len={})", self.data.len()),
            ));
        }
        self.pos = offset;
        Ok(())
    }

    /// Skip `n` bytes.
    pub fn skip(&mut self, n: usize) -> Result<()> {
        self.seek(self.pos.saturating_add(n))
    }

    /// Returns `true` when no bytes remain.
    pub fn is_eof(&self) -> bool {
        self.pos >= self.data.len()
    }

    /// Read exactly `n` bytes.
    pub fn read_exact(&mut self, n: usize) -> Result<&'a [u8]> {
        if self.remaining() < n {
            return Err(Error::binary(
                self.pos as u64,
                format!("need {n} bytes, have {}", self.remaining()),
            ));
        }
        let start = self.pos;
        self.pos += n;
        Ok(&self.data[start..self.pos])
    }

    /// Peek `n` bytes without advancing.
    pub fn peek(&self, n: usize) -> Result<&'a [u8]> {
        if self.remaining() < n {
            return Err(Error::binary(
                self.pos as u64,
                format!("peek needs {n} bytes, have {}", self.remaining()),
            ));
        }
        Ok(&self.data[self.pos..self.pos + n])
    }

    /// Read a FourCC / chunk id as a 4-byte ASCII-ish string.
    pub fn read_fourcc(&mut self) -> Result<[u8; 4]> {
        let bytes = self.read_exact(4)?;
        Ok([bytes[0], bytes[1], bytes[2], bytes[3]])
    }

    /// Read `u8`.
    pub fn read_u8(&mut self) -> Result<u8> {
        Ok(self.read_exact(1)?[0])
    }

    /// Read little-endian `u16`.
    pub fn read_u16_le(&mut self) -> Result<u16> {
        let b = self.read_exact(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    /// Read little-endian `u32`.
    pub fn read_u32_le(&mut self) -> Result<u32> {
        let b = self.read_exact(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    /// Read little-endian `u64`.
    pub fn read_u64_le(&mut self) -> Result<u64> {
        let b = self.read_exact(8)?;
        Ok(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    /// Read little-endian `i16`.
    pub fn read_i16_le(&mut self) -> Result<i16> {
        Ok(self.read_u16_le()? as i16)
    }

    /// Read little-endian `i32`.
    pub fn read_i32_le(&mut self) -> Result<i32> {
        Ok(self.read_u32_le()? as i32)
    }

    /// Read little-endian `f32`.
    pub fn read_f32_le(&mut self) -> Result<f32> {
        let b = self.read_exact(4)?;
        Ok(f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    /// Read little-endian `f64`.
    pub fn read_f64_le(&mut self) -> Result<f64> {
        let b = self.read_exact(8)?;
        Ok(f64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    /// Slice from `start` to `start+len` without moving the cursor.
    pub fn slice(&self, start: usize, len: usize) -> Result<&'a [u8]> {
        let end = start.saturating_add(len);
        if end > self.data.len() {
            return Err(Error::binary(
                start as u64,
                format!(
                    "slice [{start}..{end}] out of bounds (len={})",
                    self.data.len()
                ),
            ));
        }
        Ok(&self.data[start..end])
    }
}
