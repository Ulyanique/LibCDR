//! Drawable / structural objects.

use crate::geometry::{BoundingBox, BoundingBoxExtras, CmykColor, ShapeGeometry, Stroke, TextContent, Transform};
use crate::style::StyleRef;
use crate::unknown_prop::UnknownProperty;
use cdr_core::ObjectId;
use serde::{Deserialize, Serialize};

/// Location of a decoded payload inside a retained ZIP stream.
///
/// Used for surgical edit (e.g. patch `trfd` in `page1.dat` without rewriting
/// the whole RIFF TOC).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PayloadRef {
    /// Archive path (`content/data/page1.dat`, …).
    pub stream: String,
    /// Byte offset of the payload in the stream.
    pub offset: u64,
    /// Payload length in bytes.
    pub size: u32,
}

/// High-level object classification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectKind {
    /// Shape / path geometry.
    Shape,
    /// Curve.
    Curve,
    /// Text object.
    Text,
    /// Embedded or linked bitmap.
    Bitmap,
    /// Group container.
    Group,
    /// Not yet classified.
    Unknown,
}

/// A node in the page/layer object tree.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Object {
    /// Stable id within the document graph.
    pub id: ObjectId,
    /// Optional name.
    pub name: Option<String>,
    /// Classification.
    pub kind: ObjectKind,
    /// Bounding box if known (millimetres).
    pub bbox: Option<BoundingBox>,
    /// Transform if known.
    pub transform: Option<Transform>,
    /// Decoded local geometry when available.
    pub geometry: Option<ShapeGeometry>,
    /// Solid fill when decoded from object payload.
    pub fill: Option<CmykColor>,
    /// Stroke / outline when decoded from object payload.
    pub stroke: Option<Stroke>,
    /// Text story when this is a text object.
    pub text: Option<TextContent>,
    /// Style reference if known.
    pub style: Option<StyleRef>,
    /// Child objects for groups.
    pub children: Vec<Object>,
    /// Preserved unknown properties / payloads (not yet typed).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unknown: Vec<UnknownProperty>,
    /// Optional source chunk FourCC that produced this object.
    pub source_chunk: Option<String>,
    /// Locator for the object's `trfd` blob (for surgical transform edits).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trfd_ref: Option<PayloadRef>,
    /// Locator for the object's `bbox` blob (kept in sync on translate).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bbox_ref: Option<PayloadRef>,
    /// Locator for the object's own `loda` blob (per-object fill / stroke edits).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loda_ref: Option<PayloadRef>,
    /// Raw `flgs` bit-flags when decoded (page/layer/object).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flags: Option<u32>,
    /// `usdn` sequential id when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usdn: Option<u32>,
    /// Decoded `obbx` (tight + loose bounding boxes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub obbx: Option<BoundingBoxExtras>,
}
