//! `color/color.xml` reader.

use crate::util::collect_text_by_local_name;
use cdr_core::Result;
use serde::{Deserialize, Serialize};

/// High-level color context from `color/color.xml`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ColorInfo {
    /// Document color model (`Cmyk`, `Rgb`, …).
    pub color_model: Option<String>,
    /// Rendering intent.
    pub rendering_intent: Option<String>,
    /// Whether RGB objects are present.
    pub has_rgb_objects: Option<bool>,
    /// Whether CMYK objects are present.
    pub has_cmyk_objects: Option<bool>,
    /// Whether grayscale objects are present.
    pub has_grayscale_objects: Option<bool>,
    /// Raw XML.
    pub raw_xml: String,
}

impl ColorInfo {
    /// Parse `color.xml`.
    pub fn parse(xml: impl AsRef<str>) -> Result<Self> {
        let raw_xml = xml.as_ref().to_owned();
        let fields = collect_text_by_local_name(
            &raw_xml,
            &[
                "ColorModel",
                "RenderingIntent",
                "HasRgbObjects",
                "HasCmykObjects",
                "HasGrayscaleObjects",
            ],
        )?;

        Ok(Self {
            color_model: fields.get("ColorModel").cloned(),
            rendering_intent: fields.get("RenderingIntent").cloned(),
            has_rgb_objects: parse_bool(fields.get("HasRgbObjects")),
            has_cmyk_objects: parse_bool(fields.get("HasCmykObjects")),
            has_grayscale_objects: parse_bool(fields.get("HasGrayscaleObjects")),
            raw_xml,
        })
    }
}

fn parse_bool(value: Option<&String>) -> Option<bool> {
    value.and_then(|v| match v.to_ascii_lowercase().as_str() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    })
}
