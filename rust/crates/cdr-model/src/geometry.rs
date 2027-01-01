//! Geometry primitives for the Document Graph.

use serde::{Deserialize, Serialize};

/// 2D point.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    /// X coordinate.
    pub x: f64,
    /// Y coordinate.
    pub y: f64,
}

/// Axis-aligned bounding box.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct BoundingBox {
    /// Minimum X.
    pub x: f64,
    /// Minimum Y.
    pub y: f64,
    /// Width.
    pub width: f64,
    /// Height.
    pub height: f64,
}

/// Extended bounding boxes from an `obbx` chunk (tight + loose/control-point).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct BoundingBoxExtras {
    /// Tight box (equals the object's `bbox`), millimetres.
    pub tight: BoundingBox,
    /// Loose / control-point box, millimetres.
    pub loose: BoundingBox,
}

impl BoundingBoxExtras {
    /// Build from two `obbx` quads in page units (0.1 µm).
    pub fn from_quads(tight: [i32; 4], loose: [i32; 4]) -> Self {
        let to_box = |q: [i32; 4]| {
            let (a, b) = (q[0], q[2]);
            let (c, d) = (q[1], q[3]);
            BoundingBox {
                x: f64::from(a.min(b)) / 10_000.0,
                y: f64::from(c.min(d)) / 10_000.0,
                width: f64::from((a.max(b) - a.min(b))) / 10_000.0,
                height: f64::from((c.max(d) - c.min(d))) / 10_000.0,
            }
        };
        Self {
            tight: to_box(tight),
            loose: to_box(loose),
        }
    }
}

/// 2D affine matrix in row form `[xx, xy, yx, yy, tx, ty]` (page units for tx/ty).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Matrix2d {
    /// Matrix components.
    pub m: [f64; 6],
}

impl Matrix2d {
    /// Identity matrix.
    pub const IDENTITY: Self = Self {
        m: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
    };

    /// Components as `(xx, xy, yx, yy, tx, ty)`.
    pub fn components(&self) -> (f64, f64, f64, f64, f64, f64) {
        let [xx, xy, yx, yy, tx, ty] = self.m;
        (xx, xy, yx, yy, tx, ty)
    }

    /// Rotation angle in degrees from `atan2(yx, xx)` (**Likely**, matches `trfd`).
    pub fn rotation_deg(&self) -> f64 {
        let (xx, _xy, yx, _yy, _tx, _ty) = self.components();
        yx.atan2(xx).to_degrees()
    }

    /// X scale `hypot(xx, yx)`.
    pub fn scale_x(&self) -> f64 {
        let (xx, _xy, yx, _yy, _tx, _ty) = self.components();
        xx.hypot(yx)
    }

    /// Y scale `hypot(xy, yy)`.
    pub fn scale_y(&self) -> f64 {
        let (_xx, xy, _yx, yy, _tx, _ty) = self.components();
        xy.hypot(yy)
    }

    /// Translation X in millimetres (page units / `10_000`).
    pub fn tx_mm(&self) -> f64 {
        self.m[4] / 10_000.0
    }

    /// Translation Y in millimetres (page units / `10_000`).
    pub fn ty_mm(&self) -> f64 {
        self.m[5] / 10_000.0
    }
}

/// Object transform.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Transform {
    /// Affine matrix when known.
    pub matrix: Option<Matrix2d>,
    /// Unknown raw transform bytes, if any.
    pub unknown: Option<cdr_core::UnknownBytes>,
}

impl Transform {
    /// Rotation in degrees when a matrix is present (**Likely**).
    pub fn rotation_deg(&self) -> Option<f64> {
        self.matrix.as_ref().map(Matrix2d::rotation_deg)
    }

    /// X scale when a matrix is present.
    pub fn scale_x(&self) -> Option<f64> {
        self.matrix.as_ref().map(Matrix2d::scale_x)
    }

    /// Y scale when a matrix is present.
    pub fn scale_y(&self) -> Option<f64> {
        self.matrix.as_ref().map(Matrix2d::scale_y)
    }
}

/// Flattened path drawing command (page units).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PathCommand {
    /// Move to absolute point.
    MoveTo {
        /// X.
        x: i32,
        /// Y.
        y: i32,
    },
    /// Line to absolute point.
    LineTo {
        /// X.
        x: i32,
        /// Y.
        y: i32,
    },
    /// Cubic Bézier to absolute end via two controls.
    CubicTo {
        /// First control X.
        c1x: i32,
        /// First control Y.
        c1y: i32,
        /// Second control X.
        c2x: i32,
        /// Second control Y.
        c2y: i32,
        /// End X.
        x: i32,
        /// End Y.
        y: i32,
    },
}

/// Decoded drawable geometry attached to an object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShapeGeometry {
    /// Polyline / Bézier path in local page units (0.1 µm).
    Path {
        /// Drawing commands after Corel flag decode.
        commands: Vec<PathCommand>,
        /// Closed path.
        closed: bool,
        /// Contains at least one cubic segment.
        has_bezier: bool,
    },
    /// Axis-aligned local rectangle before `trfd` (page units).
    Rectangle {
        /// Local width in page units (`|v0|`).
        width: f64,
        /// Local height in page units (`|v1|`).
        height: f64,
        /// Relative corner radius when present.
        corner_radius: Option<f64>,
    },
    /// Ellipse radii in page units.
    Ellipse {
        /// Radius-like A (absolute).
        rx: f64,
        /// Radius-like B (absolute).
        ry: f64,
    },
}

/// CMYK color 0..=255 (Corel `CMYK100` channel bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CmykColor {
    /// Cyan.
    pub c: u8,
    /// Magenta.
    pub m: u8,
    /// Yellow.
    pub y: u8,
    /// Black.
    pub k: u8,
}

impl CmykColor {
    /// Approximate sRGB 0..=255 for previews (simple subtractive).
    pub fn to_rgb_u8(self) -> (u8, u8, u8) {
        let c = f64::from(self.c) / 255.0;
        let m = f64::from(self.m) / 255.0;
        let y = f64::from(self.y) / 255.0;
        let k = f64::from(self.k) / 255.0;
        let r = 255.0 * (1.0 - c) * (1.0 - k);
        let g = 255.0 * (1.0 - m) * (1.0 - k);
        let b = 255.0 * (1.0 - y) * (1.0 - k);
        (r.round() as u8, g.round() as u8, b.round() as u8)
    }
}

/// Stroke / outline paint attached to an object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Stroke {
    /// Stroke color when known.
    pub color: Option<CmykColor>,
    /// Width in typographic points.
    pub width_pt: Option<f64>,
}

impl Stroke {
    /// Width in millimetres (`pt * 25.4 / 72`).
    pub fn width_mm(&self) -> Option<f64> {
        self.width_pt.map(|pt| pt * 25.4 / 72.0)
    }
}

/// Decoded text run attached to a text object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TextContent {
    /// Story string (`txsm`).
    pub content: String,
    /// Font size in points when known (`stlt`).
    pub font_size_pt: Option<f64>,
    /// Font family when known (optional; preview may default).
    pub font_family: Option<String>,
    /// Immediate `spnd` value (**Hypothesis**: style / spread index).
    pub spnd: Option<u32>,
    /// Second `u32` from `txtj` (81 on current artistic-text samples).
    pub txtj_field: Option<u32>,
    /// Number of UTF-16 code units in the `txtj` table (not the story string).
    pub txtj_code_unit_count: Option<u32>,
}

impl TextContent {
    /// Font size in millimetres (`pt * 25.4 / 72`).
    pub fn font_size_mm(&self) -> Option<f64> {
        self.font_size_pt.map(|pt| pt * 25.4 / 72.0)
    }
}
