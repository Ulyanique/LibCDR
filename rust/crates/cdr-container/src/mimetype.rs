//! MIME type validation for Corel ZIP containers.

use cdr_core::{Error, Result};
use serde::{Deserialize, Serialize};

/// Known CorelDRAW ZCF draw document MIME type.
pub const MIMETYPE_ZCF_DRAW: &str = "application/x-vnd.corel.zcf.draw.document+zip";

/// Accepted MIME types for documents this crate can open.
pub const EXPECTED_MIMETYPES: &[&str] = &[MIMETYPE_ZCF_DRAW];

/// Parsed archive MIME type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MimeType(String);

impl MimeType {
    /// Parse and validate a MIME type string.
    pub fn parse(raw: &str) -> Result<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(Error::InvalidArchive("empty mimetype".into()));
        }
        Ok(Self(trimmed.to_owned()))
    }

    /// Returns `true` if this MIME type is a known CorelDRAW ZCF document.
    pub fn is_known_cdr(&self) -> bool {
        EXPECTED_MIMETYPES
            .iter()
            .any(|expected| *expected == self.0)
    }

    /// Validate that the MIME type is an accepted CorelDRAW document type.
    pub fn validate_known(&self) -> Result<()> {
        if self.is_known_cdr() {
            Ok(())
        } else {
            Err(Error::UnexpectedMimeType {
                found: self.0.clone(),
                expected: EXPECTED_MIMETYPES,
            })
        }
    }

    /// Underlying string.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for MimeType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for MimeType {
    fn as_ref(&self) -> &str {
        &self.0
    }
}
