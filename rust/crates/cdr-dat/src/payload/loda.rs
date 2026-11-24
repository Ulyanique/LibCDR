//! Object / layer data blob (`loda`) — structural + geometry probe.
//!
//! # Header (Likely — RE corpus)
//!
//! ```text
//! u32 total_size          // equals payload length
//! u32 section_count
//! u32 … offset table …
//! u32 type_code @16       // 1=rect primitive, 2=ellipse, 3=path (Hypothesis)
//! ```
//!
//! # Geometry chunk (Hypothesis)
//!
//! Prefer the **last** `09 00 00 00` marker (the first often collides with TOC).
//! Grouped objects (`re10` / `re13` / `re24`) may use `0A` / `0B` instead — take the
//! last such tag in the trailing half of the blob.
//!
//! - **path** (`type=3`): `u32 count` + `count × (i32 x, i32 y)` + `count` flag bytes
//!   - high bits `flag & 0xC0` (Camelot/Xara): `00` move, `40` line, `80` curve, `C0` control
//!   - `flag & 0x08` = close attribute (`re02`)
//!   - cubic: two controls then a curve knot (`re16`)
//! - **ellipse** (`type=2`): radii + micro-degree angles
//! - **rect** (`type=1`): two `f64` + scale pair + `0x0202` corner records (`f64` radius)

use super::fild::FillColor;
use super::outl::OUTLINE_UNITS_PER_POINT;
use super::trfd::UNITS_PER_MM;
use super::utf16::extract_utf16le_strings;
use cdr_core::{Error, Result, UnknownBytes};
use serde::{Deserialize, Serialize};

/// Coarse object kind guessed from `loda` type code.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LodaObjectKind {
    /// Rectangle primitive (`type_code == 1`).
    Rectangle,
    /// Ellipse (`2`).
    Ellipse,
    /// Path / curve / polyline (`3`).
    Path,
    /// Artistic / paragraph text (`4` — `re19`).
    Text,
    /// Unrecognized code.
    Unknown,
}

impl LodaObjectKind {
    /// Map a raw type code.
    pub fn from_code(code: u32) -> Self {
        match code {
            1 => Self::Rectangle,
            2 => Self::Ellipse,
            3 => Self::Path,
            4 => Self::Text,
            _ => Self::Unknown,
        }
    }
}

/// A 2D point in page units.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PointI32 {
    /// X in page units.
    pub x: i32,
    /// Y in page units.
    pub y: i32,
}

impl PointI32 {
    /// X in millimetres.
    pub fn x_mm(self) -> f64 {
        f64::from(self.x) / UNITS_PER_MM
    }

    /// Y in millimetres.
    pub fn y_mm(self) -> f64 {
        f64::from(self.y) / UNITS_PER_MM
    }
}

/// One path vertex with a Corel point-role flag.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathPoint {
    /// Vertex / control point.
    pub point: PointI32,
    /// Raw flag byte after the point list.
    pub flag: u8,
}

/// High-bit path coordinate type (`flag & 0xC0`) — Verified vs Camelot `cdrform.h`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathCoordType {
    /// Move / subpath start (`0x00`).
    Move,
    /// Straight segment end (`0x40`).
    LineTo,
    /// Cubic Bézier end knot (`0x80`); uses the two preceding controls.
    CurveTo,
    /// Cubic control point (`0xC0`).
    Control,
}

/// Close-path attribute bit in a point flag.
pub const PATH_ATTR_CLOSE: u8 = 0x08;

impl PathPoint {
    /// Coordinate type from the high two bits.
    pub fn coord_type(self) -> PathCoordType {
        match self.flag & 0xC0 {
            0x40 => PathCoordType::LineTo,
            0x80 => PathCoordType::CurveTo,
            0xC0 => PathCoordType::Control,
            _ => PathCoordType::Move,
        }
    }

    /// True when this point participates in a cubic (control or curve knot).
    pub fn is_bezier_role(self) -> bool {
        matches!(
            self.coord_type(),
            PathCoordType::Control | PathCoordType::CurveTo
        )
    }

    /// True when the close-path attribute is set.
    pub fn closes_path(self) -> bool {
        self.flag & PATH_ATTR_CLOSE != 0
    }
}

/// Flattened drawing command from Corel path points.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PathCommand {
    /// Move to absolute point.
    MoveTo {
        /// X page units.
        x: i32,
        /// Y page units.
        y: i32,
    },
    /// Line to absolute point.
    LineTo {
        /// X page units.
        x: i32,
        /// Y page units.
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

/// Convert Corel point+flag list into move/line/cubic commands (Camelot algorithm).
pub fn path_commands(points: &[PathPoint]) -> Vec<PathCommand> {
    let mut out = Vec::new();
    let mut control1: Option<usize> = None;
    let mut control2: Option<usize> = None;
    let mut need_move = true;

    for (i, pt) in points.iter().enumerate() {
        let ty = pt.coord_type();
        // Ensure every subpath starts with a move (Camelot `NeedMoveTo`).
        if need_move && ty != PathCoordType::Move {
            out.push(PathCommand::MoveTo {
                x: pt.point.x,
                y: pt.point.y,
            });
        }
        need_move = false;

        match ty {
            PathCoordType::Move => {
                out.push(PathCommand::MoveTo {
                    x: pt.point.x,
                    y: pt.point.y,
                });
                control1 = None;
                control2 = None;
            }
            PathCoordType::LineTo => {
                out.push(PathCommand::LineTo {
                    x: pt.point.x,
                    y: pt.point.y,
                });
            }
            PathCoordType::CurveTo => {
                if let (Some(i1), Some(i2)) = (control1, control2) {
                    let c1 = points[i1].point;
                    let c2 = points[i2].point;
                    out.push(PathCommand::CubicTo {
                        c1x: c1.x,
                        c1y: c1.y,
                        c2x: c2.x,
                        c2y: c2.y,
                        x: pt.point.x,
                        y: pt.point.y,
                    });
                } else {
                    // Missing controls — degrade to line (**Hypothesis**).
                    out.push(PathCommand::LineTo {
                        x: pt.point.x,
                        y: pt.point.y,
                    });
                }
                control1 = None;
                control2 = None;
            }
            PathCoordType::Control => {
                control1 = control2;
                control2 = Some(i);
            }
        }
    }
    out
}

/// Geometry extracted from the `09 00 00 00` chunk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LodaGeometry {
    /// Path / polyline / Bézier points.
    Path {
        /// Vertices with flags.
        points: Vec<PathPoint>,
        /// Closed path heuristic (repeated first/last or close flags).
        closed: bool,
        /// At least one Bézier-looking flag present.
        has_bezier: bool,
    },
    /// Ellipse-like parameters.
    Ellipse {
        /// First signed value (radius-like).
        a: i32,
        /// Second signed value (often `-a`).
        b: i32,
        /// Start angle in micro-degrees (`270_000_000` = 270°).
        angle0: i32,
        /// End angle in micro-degrees.
        angle1: i32,
    },
    /// Rectangle path stub with embedded scales.
    Rectangle {
        /// First `f64` after marker — local width in page units before matrix scale.
        v0: f64,
        /// Second `f64` — local height in page units (often negative).
        v1: f64,
        /// Scale-like pair (matches `trfd` sx/sy on samples).
        scale_x: f64,
        /// Scale Y.
        scale_y: f64,
        /// Corner radius from `0x0202` records when present (`0.1` on `re18`).
        corner_radius: Option<f64>,
        /// Number of `0x0202` point tags found.
        point_tags: usize,
    },
    /// Unrecognized geometry chunk.
    Unknown {
        /// Hex preview.
        hex_preview: String,
    },
}

/// Stroke / outline style embedded in object `loda` JSON (**Likely**).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LodaOutline {
    /// Stroke color when recognized.
    pub color: Option<FillColor>,
    /// Raw width integer (same units as `outl.width_raw`).
    pub width_raw: Option<u32>,
    /// Width in typographic points when known.
    pub width_pt: Option<f64>,
}

/// Structural view of a `loda` payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LodaPayload {
    /// First `u32` when it equals the blob length.
    pub declared_size: Option<u32>,
    /// Section count when header looks like a TOC.
    pub section_count: Option<u32>,
    /// Offset table entries (byte offsets into this blob).
    pub offsets: Vec<u32>,
    /// Early type code (Hypothesis).
    pub type_code: Option<u32>,
    /// Interpreted object kind.
    pub object_kind: LodaObjectKind,
    /// Geometry chunk after `09 00 00 00`, when found.
    pub geometry: Option<LodaGeometry>,
    /// Solid fill from embedded `CMYK100,USER,…` ASCII (`re03`/`re04`).
    pub fill: Option<FillColor>,
    /// Outline from embedded `"outline":{…}` JSON (`re02`/`re15`/`re21`).
    pub outline: Option<LodaOutline>,
    /// Font family from embedded `"font":"…"` JSON (text objects, `re19`).
    pub font_family: Option<String>,
    /// UTF-16LE strings found in the blob.
    pub strings: Vec<String>,
    /// Entire original payload.
    pub raw: UnknownBytes,
}

impl LodaGeometry {
    /// Local rectangle size in millimetres: `|v| * scale / 10000` (**Likely**).
    pub fn rect_size_mm(&self) -> Option<(f64, f64)> {
        match self {
            Self::Rectangle {
                v0,
                v1,
                scale_x,
                scale_y,
                ..
            } => Some((
                v0.abs() * scale_x.abs() / UNITS_PER_MM,
                v1.abs() * scale_y.abs() / UNITS_PER_MM,
            )),
            _ => None,
        }
    }
}

/// Decode a `loda` blob into a structural summary.
pub fn decode_loda(bytes: &[u8]) -> Result<LodaPayload> {
    if bytes.len() < 8 {
        return Err(Error::binary(
            0,
            format!("loda payload too small: {} bytes", bytes.len()),
        ));
    }

    let first = u32::from_le_bytes(bytes[0..4].try_into().unwrap_or([0; 4]));
    let second = u32::from_le_bytes(bytes[4..8].try_into().unwrap_or([0; 4]));

    let declared_size = if first as usize == bytes.len() {
        Some(first)
    } else {
        None
    };

    let mut section_count = None;
    let mut offsets = Vec::new();
    let mut type_code = None;

    if declared_size.is_some() && second > 0 && second < 64 {
        section_count = Some(second);
        let mut i = 8usize;
        while i + 4 <= bytes.len() && offsets.len() < (second as usize + 8) {
            let v = u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap_or([0; 4]));
            if (v as usize) <= bytes.len() {
                offsets.push(v);
            } else {
                break;
            }
            i += 4;
        }
        if bytes.len() >= 20 {
            let code = u32::from_le_bytes(bytes[16..20].try_into().unwrap_or([0; 4]));
            if code > 0 && code < 32 {
                type_code = Some(code);
            }
        }
    }

    let object_kind = type_code
        .map(LodaObjectKind::from_code)
        .unwrap_or(LodaObjectKind::Unknown);

    let geometry = find_geometry_chunk(bytes).map(|chunk| parse_geometry(chunk, object_kind));

    Ok(LodaPayload {
        declared_size,
        section_count,
        offsets,
        type_code,
        object_kind,
        geometry,
        fill: extract_cmyk100_fill(bytes),
        outline: extract_outline(bytes),
        font_family: extract_embedded_font_family(bytes),
        strings: extract_utf16le_strings(bytes, 2)
            .into_iter()
            .filter(|s| s.len() <= 80)
            .take(16)
            .collect(),
        raw: UnknownBytes::at(0, bytes.to_vec()),
    })
}

/// Patch the inline `CMYK100,USER,C,M,Y,K,<alpha>,<guid>,…` fill of an object
/// `loda` blob **in place** (channels 0..=255).
///
/// # Byte-identical round-trip
///
/// The fill is variable-length ASCII. To keep the stream byte-identical apart
/// from the edited values, each channel's digit count must be preserved. Returns
/// [`Error`] if a new channel needs a different number of digits (callers can
/// then fall back to a length-prefix-aware writer). Validated on `re03`:
/// `255,0,0,0 → 200,0,0,0` (`research/python/patch_loda_fill_outline.py`).
///
/// See `knowledge/CH00029` — object appearance lives in the object's `loda`,
/// not the doc-level `fild`.
pub fn patch_loda_fill_cmyk(bytes: &mut [u8], cmyk: [u8; 4]) -> Result<()> {
    const PREFIX: &[u8] = b"CMYK100,USER,";
    let at = bytes
        .windows(PREFIX.len())
        .position(|w| w == PREFIX)
        .ok_or_else(|| Error::binary(0, "no CMYK100 fill found in loda payload"))?;
    // Parse the four comma-separated channel fields after the prefix.
    let mut field = 0usize;
    let mut seg_start = at + PREFIX.len();
    for i in at + PREFIX.len()..=bytes.len() {
        let at_comma = i == bytes.len() || bytes[i] == b',';
        if at_comma {
            let seg = &bytes[seg_start..i];
            if field < 4 {
                let new = cmyk[field].to_string();
                if seg.len() != new.len() {
                    return Err(Error::binary(
                        0,
                        format!(
                            "CMYK100 channel {field} digit width must be preserved: {} → {}",
                            seg.len(),
                            new.len()
                        ),
                    ));
                }
                bytes[seg_start..i].copy_from_slice(new.as_bytes());
            }
            field += 1;
            seg_start = i + 1;
        }
    }
    Ok(())
}

/// Patch the inline outline width `"width":"<raw>"` of an object `loda` blob
/// **in place**. Width is in the same raw page units as `outl`
/// (`pt = raw * 72 / 254000`).
///
/// # Byte-identical round-trip
///
/// Requires preserving the digit width of the width string. Validated on `re02`
/// (`1764` kept as-is). See `knowledge/CH00029`.
pub fn patch_loda_outline_width(bytes: &mut [u8], width_raw: u32) -> Result<()> {
    const KEY: &[u8] = b"\"width\":\"";
    let start = bytes
        .windows(KEY.len())
        .position(|w| w == KEY)
        .ok_or_else(|| Error::binary(0, "no outline width found in loda payload"))?
        + KEY.len();
    let end_rel = bytes[start..]
        .iter()
        .position(|&b| b == b'"')
        .ok_or_else(|| Error::binary(0, "unterminated outline width in loda"))?;
    let end = start + end_rel;
    let old = &bytes[start..end];
    let new = width_raw.to_string();
    if old.len() != new.len() {
        return Err(Error::binary(
            0,
            format!("outline width digit width must be preserved: {} → {}", old.len(), new.len()),
        ));
    }
    bytes[start..end].copy_from_slice(new.as_bytes());
    Ok(())
}

/// Parse `CMYK100,USER,C,M,Y,K,…` ASCII embedded in object `loda`.
fn extract_cmyk100_fill(bytes: &[u8]) -> Option<FillColor> {
    const PREFIX: &[u8] = b"CMYK100,USER,";
    let at = bytes.windows(PREFIX.len()).position(|w| w == PREFIX)? + PREFIX.len();
    let end = bytes.len().min(at + 32);
    let tail = std::str::from_utf8(&bytes[at..end]).ok()?;
    let mut parts = tail.split(',');
    let c: u8 = parts.next()?.trim().parse().ok()?;
    let m: u8 = parts.next()?.trim().parse().ok()?;
    let y: u8 = parts.next()?.trim().parse().ok()?;
    let k: u8 = parts.next()?.trim().parse().ok()?;
    Some(FillColor::Cmyk { c, m, y, k })
}

/// Parse `"font":"FamilyName"` from embedded ASCII JSON (`loda` / `txsm`).
pub fn extract_embedded_font_family(bytes: &[u8]) -> Option<String> {
    const KEY: &[u8] = b"\"font\"";
    let mut search_from = 0usize;
    while search_from + KEY.len() < bytes.len() {
        let Some(rel) = bytes[search_from..]
            .windows(KEY.len())
            .position(|w| w == KEY)
        else {
            break;
        };
        let at = search_from + rel;
        let after = &bytes[at + KEY.len()..];
        let text = String::from_utf8_lossy(after);
        let trimmed = text.trim_start();
        // Skip `"font_axes"` / other keys that start with the same prefix after quote.
        // We matched `"font"` exactly; next non-space should be `:`.
        let Some(rest) = trimmed.strip_prefix(':') else {
            search_from = at + KEY.len();
            continue;
        };
        let rest = rest.trim_start();
        let Some(rest) = rest.strip_prefix('"') else {
            search_from = at + KEY.len();
            continue;
        };
        let end = rest.find('"')?;
        let name = rest[..end].trim();
        if name.len() >= 2
            && name.len() <= 64
            && name
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
        {
            return Some(name.to_owned());
        }
        search_from = at + KEY.len();
    }
    None
}

/// Parse `"outline":{"color":"…","width":"N"}` from object `loda` ASCII.
///
/// Color models observed:
/// - `CMYK255,USER,C,M,Y,K` — channels 0..=255 (`re21`)
/// - `CMYK,USER,C,M,Y,K` — channels 0..=100, scaled to 0..=255 (`re02`/`re15`)
///
/// `width: "0"` means no stroke (**Likely**, `re03`).
fn extract_outline(bytes: &[u8]) -> Option<LodaOutline> {
    const KEY: &[u8] = b"\"outline\"";
    let at = bytes.windows(KEY.len()).position(|w| w == KEY)?;
    let region = &bytes[at..bytes.len().min(at + 512)];
    let text = String::from_utf8_lossy(region);

    let width_raw = parse_json_u32_field(&text, "width");
    // Explicit zero-width outline → no stroke.
    if width_raw == Some(0) {
        return None;
    }
    let width_pt = width_raw.map(|w| f64::from(w) / OUTLINE_UNITS_PER_POINT);
    let color = parse_outline_color(&text);

    if width_raw.is_none() && color.is_none() {
        return None;
    }
    Some(LodaOutline {
        color,
        width_raw,
        width_pt,
    })
}

fn parse_json_u32_field(text: &str, field: &str) -> Option<u32> {
    let key = format!("\"{field}\"");
    let at = text.find(&key)?;
    let after = &text[at + key.len()..];
    let colon = after.find(':')?;
    let rest = after[colon + 1..].trim_start();
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

fn parse_outline_color(text: &str) -> Option<FillColor> {
    if let Some(at) = text.find("CMYK255,USER,") {
        let tail = &text[at + "CMYK255,USER,".len()..];
        let (c, m, y, k) = parse_four_u8(tail)?;
        return Some(FillColor::Cmyk { c, m, y, k });
    }
    if let Some(at) = text.find("CMYK,USER,") {
        let tail = &text[at + "CMYK,USER,".len()..];
        let (c, m, y, k) = parse_four_u8(tail)?;
        // 0..=100 → 0..=255
        return Some(FillColor::Cmyk {
            c: scale_cmyk100(c),
            m: scale_cmyk100(m),
            y: scale_cmyk100(y),
            k: scale_cmyk100(k),
        });
    }
    None
}

fn parse_four_u8(tail: &str) -> Option<(u8, u8, u8, u8)> {
    let mut parts = tail.split(',');
    let c: u8 = parts.next()?.trim().parse().ok()?;
    let m: u8 = parts.next()?.trim().parse().ok()?;
    let y: u8 = parts.next()?.trim().parse().ok()?;
    let k: u8 = parts.next()?.trim().parse().ok()?;
    Some((c, m, y, k))
}

fn scale_cmyk100(v: u8) -> u8 {
    // 100 → 255; clamp if a file already stored 0..=255 under CMYK,USER.
    if v > 100 {
        v
    } else {
        ((u16::from(v) * 255) / 100) as u8
    }
}

/// Locate the geometry section tag that precedes radii / path points.
///
/// - **Likely:** last `09 00 00 00` (standalone objects; first may alias TOC).
/// - **Likely:** else last `0A` / `0B` in the trailing half (grouped objects).
fn find_geometry_chunk(bytes: &[u8]) -> Option<&[u8]> {
    if let Some(at) = find_last_tag(bytes, &[0x09, 0x00, 0x00, 0x00]) {
        return Some(&bytes[at..]);
    }
    let half = bytes.len() / 2;
    for tag in [[0x0A, 0x00, 0x00, 0x00], [0x0B, 0x00, 0x00, 0x00]] {
        if let Some(at) = find_last_tag(bytes, &tag).filter(|at| *at >= half) {
            return Some(&bytes[at..]);
        }
    }
    None
}

fn find_last_tag(bytes: &[u8], needle: &[u8; 4]) -> Option<usize> {
    let mut last = None;
    let mut i = 0usize;
    while i + 4 <= bytes.len() {
        if bytes[i..i + 4] == *needle {
            last = Some(i);
        }
        i += 1;
    }
    last
}

fn parse_geometry(chunk: &[u8], kind: LodaObjectKind) -> LodaGeometry {
    let body = &chunk[4.min(chunk.len())..];
    match kind {
        LodaObjectKind::Path if body.len() >= 4 => {
            if let Some(geom) = parse_path(body) {
                return geom;
            }
        }
        LodaObjectKind::Ellipse if body.len() >= 16 => {
            let a = i32::from_le_bytes(body[0..4].try_into().unwrap_or([0; 4]));
            let b = i32::from_le_bytes(body[4..8].try_into().unwrap_or([0; 4]));
            let angle0 = i32::from_le_bytes(body[8..12].try_into().unwrap_or([0; 4]));
            let angle1 = i32::from_le_bytes(body[12..16].try_into().unwrap_or([0; 4]));
            if angle0.abs() >= 1_000_000 || angle1.abs() >= 1_000_000 {
                return LodaGeometry::Ellipse {
                    a,
                    b,
                    angle0,
                    angle1,
                };
            }
        }
        LodaObjectKind::Rectangle if body.len() >= 32 => {
            let v0 = f64::from_le_bytes(body[0..8].try_into().unwrap_or([0; 8]));
            let v1 = f64::from_le_bytes(body[8..16].try_into().unwrap_or([0; 8]));
            let scale_x = f64::from_le_bytes(body[16..24].try_into().unwrap_or([0; 8]));
            let scale_y = f64::from_le_bytes(body[24..32].try_into().unwrap_or([0; 8]));
            let point_tags = body.windows(2).filter(|w| *w == [0x02, 0x02]).count();
            let corner_radius = extract_corner_radius(body);
            if scale_x.is_finite() && scale_y.is_finite() && scale_x.abs() < 100.0 {
                return LodaGeometry::Rectangle {
                    v0,
                    v1,
                    scale_x,
                    scale_y,
                    corner_radius,
                    point_tags,
                };
            }
        }
        LodaObjectKind::Unknown
        | LodaObjectKind::Path
        | LodaObjectKind::Ellipse
        | LodaObjectKind::Rectangle
        | LodaObjectKind::Text => {}
    }

    // Fallback: path-shaped chunk even if type_code missing/wrong.
    if let Some(geom) = parse_path(body) {
        return geom;
    }

    LodaGeometry::Unknown {
        hex_preview: body
            .iter()
            .take(32)
            .map(|b| format!("{b:02X}"))
            .collect::<Vec<_>>()
            .join(" "),
    }
}

fn parse_path(body: &[u8]) -> Option<LodaGeometry> {
    if body.len() < 4 {
        return None;
    }
    let count = u32::from_le_bytes(body[0..4].try_into().ok()?) as usize;
    if !(2..=64).contains(&count) {
        return None;
    }
    let pts_end = 4 + count * 8;
    if pts_end > body.len() {
        return None;
    }
    let mut coords = Vec::with_capacity(count);
    let mut o = 4usize;
    for _ in 0..count {
        let x = i32::from_le_bytes(body[o..o + 4].try_into().ok()?);
        let y = i32::from_le_bytes(body[o + 4..o + 8].try_into().ok()?);
        coords.push(PointI32 { x, y });
        o += 8;
    }
    let flags = if pts_end + count <= body.len() {
        body[pts_end..pts_end + count].to_vec()
    } else {
        vec![0u8; count]
    };
    let points: Vec<PathPoint> = coords
        .into_iter()
        .zip(flags)
        .map(|(point, flag)| PathPoint { point, flag })
        .collect();
    let closed = points.len() >= 2
        && (points.iter().any(|p| p.closes_path())
            || points.first().map(|p| p.point) == points.last().map(|p| p.point));
    let has_bezier = points.iter().any(|p| p.is_bezier_role());
    Some(LodaGeometry::Path {
        points,
        closed,
        has_bezier,
    })
}

fn extract_corner_radius(body: &[u8]) -> Option<f64> {
    // After scales: `00 00 00 00 | 02 02 00 00 | f64 radius | …` (`re18` → 0.1).
    let mut i = 32usize;
    while i + 14 <= body.len() {
        if body[i..i + 2] == [0x02, 0x02] {
            let radius_at = i + 4;
            if radius_at + 8 <= body.len() {
                let r = f64::from_le_bytes(body[radius_at..radius_at + 8].try_into().ok()?);
                if r.is_finite() && (0.0..1.5).contains(&r) {
                    return Some(r);
                }
            }
        }
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_tiny() {
        assert!(decode_loda(&[0; 4]).is_err());
    }

    #[test]
    fn extracts_font_family_json() {
        let bytes = br#"{"font":"Arial","font_axes":"","italic":"0"}"#;
        assert_eq!(
            extract_embedded_font_family(bytes).as_deref(),
            Some("Arial")
        );
    }

    #[test]
    fn patch_loda_fill_preserves_digit_width() {
        let mut blob = b"CMYK100,USER,255,0,0,0,100,00000000-0000-0000-0000-000000000000".to_vec();
        let tail = blob[blob.len() - 8..].to_vec();
        patch_loda_fill_cmyk(&mut blob, [200, 0, 0, 0]).unwrap();
        let s = String::from_utf8_lossy(&blob);
        assert!(s.contains("CMYK100,USER,200,0,0,0"), "got {s}");
        // tail preserved
        assert_eq!(&blob[blob.len() - 8..], tail.as_slice());
        assert_eq!(extract_cmyk100_fill(&blob), Some(FillColor::Cmyk { c: 200, m: 0, y: 0, k: 0 }));
    }

    #[test]
    fn patch_loda_fill_rejects_digit_width_change() {
        // 255 has 3 digits; cannot shrink to 1 digit ("0") without resizing.
        let mut blob = b"CMYK100,USER,255,0,0,0,100".to_vec();
        assert!(patch_loda_fill_cmyk(&mut blob, [0, 0, 0, 0]).is_err());
    }

    #[test]
    fn patch_loda_outline_width_roundtrips() {
        let mut blob = br#"{"outline":{"color":"CMYK,USER,0,0,0,100","width":"1764"}}"#.to_vec();
        patch_loda_outline_width(&mut blob, 2000).unwrap();
        let s = String::from_utf8_lossy(&blob);
        assert!(s.contains("\"width\":\"2000\""), "got {s}");
    }

    #[test]
    fn geometry_tag_0a_decodes_ellipse() {
        // Trailing half must contain the tag (header-area 0A is ignored).
        let mut bytes = vec![0u8; 64];
        bytes[0..4].copy_from_slice(&64u32.to_le_bytes());
        bytes[4..8].copy_from_slice(&5u32.to_le_bytes());
        bytes[16..20].copy_from_slice(&2u32.to_le_bytes()); // ellipse
        let at = 40usize;
        bytes[at..at + 4].copy_from_slice(&0x0Au32.to_le_bytes());
        bytes[at + 4..at + 8].copy_from_slice(&464_674i32.to_le_bytes());
        bytes[at + 8..at + 12].copy_from_slice(&(-464_674i32).to_le_bytes());
        bytes[at + 12..at + 16].copy_from_slice(&270_000_000i32.to_le_bytes());
        bytes[at + 16..at + 20].copy_from_slice(&270_000_000i32.to_le_bytes());
        let loda = decode_loda(&bytes).expect("decode");
        assert_eq!(loda.object_kind, LodaObjectKind::Ellipse);
        match loda.geometry {
            Some(LodaGeometry::Ellipse { a, b, angle0, .. }) => {
                assert_eq!(a, 464_674);
                assert_eq!(b, -464_674);
                assert_eq!(angle0, 270_000_000);
            }
            other => panic!("expected ellipse, got {other:?}"),
        }
    }

    #[test]
    fn path_commands_groups_cubics() {
        let pts = [
            PathPoint {
                point: PointI32 { x: 0, y: 0 },
                flag: 0x04,
            },
            PathPoint {
                point: PointI32 { x: 1, y: 1 },
                flag: 0xC0,
            },
            PathPoint {
                point: PointI32 { x: 2, y: 2 },
                flag: 0xC0,
            },
            PathPoint {
                point: PointI32 { x: 3, y: 3 },
                flag: 0x94,
            },
            PathPoint {
                point: PointI32 { x: 4, y: 4 },
                flag: 0xC0,
            },
            PathPoint {
                point: PointI32 { x: 5, y: 5 },
                flag: 0xC0,
            },
            PathPoint {
                point: PointI32 { x: 6, y: 6 },
                flag: 0x84,
            },
        ];
        let cmds = path_commands(&pts);
        assert_eq!(cmds.len(), 3);
        assert!(matches!(cmds[0], PathCommand::MoveTo { x: 0, y: 0 }));
        assert!(matches!(
            cmds[1],
            PathCommand::CubicTo {
                c1x: 1,
                c1y: 1,
                c2x: 2,
                c2y: 2,
                x: 3,
                y: 3
            }
        ));
        assert!(matches!(
            cmds[2],
            PathCommand::CubicTo {
                c1x: 4,
                c1y: 4,
                c2x: 5,
                c2y: 5,
                x: 6,
                y: 6
            }
        ));
    }
}
