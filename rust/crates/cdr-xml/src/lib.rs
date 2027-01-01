//! XML readers for CorelDRAW ZCF sidecar files.
//!
//! Parsing is intentionally tolerant: missing optional fields become `None`,
//! and the raw XML is preserved for research.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

mod color;
mod container;
mod metadata;
mod util;

pub use color::ColorInfo;
pub use container::{ContainerInfo, RootFile};
pub use metadata::DocumentMetadata;
