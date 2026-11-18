//! Error types shared across the ecosystem.

use std::io;

use thiserror::Error;

/// Convenient result alias for `cdr-rs` crates.
pub type Result<T> = std::result::Result<T, Error>;

/// Top-level error type for the `cdr-rs` ecosystem.
#[derive(Debug, Error)]
pub enum Error {
    /// Underlying I/O failure.
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),

    /// The file is not a recognized Corel ZIP container.
    #[error("invalid archive: {0}")]
    InvalidArchive(String),

    /// Required entry is missing from the container.
    #[error("missing archive entry: {0}")]
    MissingEntry(String),

    /// Unexpected or unsupported MIME type.
    #[error("unexpected mimetype: {found:?}, expected one of {expected:?}")]
    UnexpectedMimeType {
        /// Value found in the archive.
        found: String,
        /// Accepted MIME types.
        expected: &'static [&'static str],
    },

    /// Binary / RIFF parse failure.
    #[error("binary parse error at offset 0x{offset:08X}: {message}")]
    Binary {
        /// Byte offset where parsing failed.
        offset: u64,
        /// Human-readable description.
        message: String,
    },

    /// XML parse failure.
    #[error("XML error: {0}")]
    Xml(String),

    /// JSON serialization failure.
    #[error("JSON error: {0}")]
    Json(String),

    /// Requested operation is not yet implemented.
    #[error("not implemented: {0}")]
    NotImplemented(&'static str),

    /// Generic validation failure.
    #[error("validation failed: {0}")]
    Validation(String),

    /// Other error with a free-form message.
    #[error("{0}")]
    Message(String),
}

impl Error {
    /// Create a binary parse error at `offset`.
    pub fn binary(offset: u64, message: impl Into<String>) -> Self {
        Self::Binary {
            offset,
            message: message.into(),
        }
    }

    /// Create a free-form message error.
    pub fn msg(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }
}
