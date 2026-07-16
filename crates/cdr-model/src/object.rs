//! Drawable / structural objects.

use crate::geometry::{BoundingBox, CmykColor, ShapeGeometry, Stroke, TextContent, Transform};
use crate::style::StyleRef;
use crate::unknown_prop::UnknownProperty;
use cdr_core::ObjectId;
use serde::{Deserialize, Serialize};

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
}
