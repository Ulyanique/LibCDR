//! Format-agnostic Document Graph.
//!
//! Internally the library should not think in terms of "CDR files".
//! A source archive is lowered into a graph:
//!
//! ```text
//! Document
//! ├── Metadata
//! ├── Pages
//! │   ├── Spreads (optional / future)
//! │   └── Layers
//! │       └── Objects (Shape | Curve | Text | Bitmap | Group | Unknown)
//! │           └── Geometry / Node (future)
//! └── Resources / Assets
//! ```
//!
//! Phase 1 populates metadata and structural placeholders from the container
//! and XML sidecars. Binary object decoding is intentionally incomplete.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

mod document;
mod enrich;
mod geometry;
mod layer;
mod object;
mod page;
mod resource;
mod spread;
mod style;
mod unknown_prop;
mod write_context;

pub use cdr_container::PackReport;
pub use cdr_core::ObjectId;
pub use cdr_version::{FileGeneration, VersionAdapter, adapter_for_core_version};
pub use document::{Document, DocumentOpenOptions, DocumentWriteMode, DocumentWriteOptions};
pub use write_context::ArchiveWriteContext;
pub use enrich::{enrich_from_root, parse_list_bytes};
pub use geometry::{
    BoundingBox, BoundingBoxExtras, CmykColor, Matrix2d, PathCommand, Point, ShapeGeometry, Stroke,
    TextContent, Transform,
};
pub use layer::Layer;
pub use object::{Object, ObjectKind, PayloadRef};
pub use page::Page;
pub use resource::{Resource, ResourceKind};
pub use spread::Spread;
pub use style::StyleRef;
pub use unknown_prop::UnknownProperty;
