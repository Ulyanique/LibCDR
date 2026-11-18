//! Core types, errors and traits for the `cdr-rs` ecosystem.
//!
//! This crate defines the shared vocabulary used by every other crate:
//! identifiers, confidence levels for reverse-engineering hypotheses,
//! opaque unknown payload preservation, and common traits.
//!
//! # Design rules
//!
//! - No format-specific parsing lives here.
//! - Unknown data is never discarded.
//! - Hypotheses are labeled; verified facts are rare and explicit.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

pub mod error;
pub mod hypothesis;
pub mod id;
pub mod traits;
pub mod unknown;

pub use error::{Error, Result};
pub use hypothesis::{Confidence, Evidence, HypothesisStatus};
pub use id::{LayerId, ObjectId, PageId, ResourceId};
pub use traits::{Inspectable, Named, Readable};
pub use unknown::UnknownBytes;
