//! `META-INF/metadata.xml` reader.

use crate::util::{collect_text_by_local_name, local_name};
use cdr_core::{Error, Result};
use quick_xml::Reader;
use quick_xml::events::Event;
use serde::{Deserialize, Serialize};

/// Document-level metadata extracted from XMP / Corel namespaces.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DocumentMetadata {
    /// Raw XML payload (always preserved).
    pub raw_xml: String,
    /// Corel product name.
    pub product_name: Option<String>,
    /// Core version (`cdr:CoreVersion`), e.g. `"2600"`.
    pub core_version: Option<String>,
    /// Application version (`cdr:AppVersion`).
    pub app_version: Option<String>,
    /// Build number.
    pub build_number: Option<String>,
    /// Document identifier.
    pub document_id: Option<String>,
    /// Instance identifier.
    pub instance_id: Option<String>,
    /// Creator / author.
    pub creator: Option<String>,
    /// Last author.
    pub last_author: Option<String>,
    /// Create date (XMP).
    pub create_date: Option<String>,
    /// Modify date (XMP).
    pub modify_date: Option<String>,
    /// Page count.
    pub num_pages: Option<u32>,
    /// Layer count.
    pub num_layers: Option<u32>,
    /// Page width in Corel internal units (typically µm).
    pub page_width: Option<i64>,
    /// Page height in Corel internal units.
    pub page_height: Option<i64>,
    /// Human-readable page size name (e.g. `A4`).
    pub page_size_name: Option<String>,
    /// Page dimensions display string.
    pub page_dimensions: Option<String>,
    /// Horizontal resolution.
    pub resolution_x: Option<u32>,
    /// Vertical resolution.
    pub resolution_y: Option<u32>,
    /// Fonts referenced by the document.
    pub fonts_used: Vec<String>,
    /// Whether fonts are embedded.
    pub fonts_embedded: Option<bool>,
}

impl DocumentMetadata {
    /// Parse metadata XML bytes / text.
    pub fn parse(xml: impl AsRef<str>) -> Result<Self> {
        let raw_xml = xml.as_ref().to_owned();
        let fields = collect_text_by_local_name(
            &raw_xml,
            &[
                "ProductName",
                "CoreVersion",
                "AppVersion",
                "BuildNumber",
                "DocumentID",
                "InstanceID",
                "identifier",
                "creator",
                "LastAuthor",
                "CreateDate",
                "ModifyDate",
                "NumPages",
                "NumLayers",
                "PageWidth",
                "PageHeight",
                "PageSizeName",
                "PageDimensions",
                "ResolutionX",
                "ResolutionY",
                "FontsEmbedded",
            ],
        )?;

        // Fonts live under `cdrinfo:FontsUsed` → `rdf:Bag` → `rdf:li`.
        let fonts_used = extract_fonts_used(&raw_xml)?;

        Ok(Self {
            product_name: fields.get("ProductName").cloned(),
            core_version: fields.get("CoreVersion").cloned(),
            app_version: fields.get("AppVersion").cloned(),
            build_number: fields.get("BuildNumber").cloned(),
            document_id: fields
                .get("DocumentID")
                .cloned()
                .or_else(|| fields.get("identifier").cloned()),
            instance_id: fields.get("InstanceID").cloned(),
            creator: fields.get("creator").cloned(),
            last_author: fields.get("LastAuthor").cloned(),
            create_date: fields.get("CreateDate").cloned(),
            modify_date: fields.get("ModifyDate").cloned(),
            num_pages: parse_u32(fields.get("NumPages")),
            num_layers: parse_u32(fields.get("NumLayers")),
            page_width: parse_i64(fields.get("PageWidth")),
            page_height: parse_i64(fields.get("PageHeight")),
            page_size_name: fields.get("PageSizeName").cloned(),
            page_dimensions: fields.get("PageDimensions").cloned(),
            resolution_x: parse_u32(fields.get("ResolutionX")),
            resolution_y: parse_u32(fields.get("ResolutionY")),
            fonts_used,
            fonts_embedded: parse_bool(fields.get("FontsEmbedded")),
            raw_xml,
        })
    }
}

fn parse_u32(value: Option<&String>) -> Option<u32> {
    value.and_then(|v| v.parse().ok())
}

fn parse_i64(value: Option<&String>) -> Option<i64> {
    value.and_then(|v| v.parse().ok())
}

fn parse_bool(value: Option<&String>) -> Option<bool> {
    value.and_then(|v| match v.to_ascii_lowercase().as_str() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    })
}

/// Collect `li` values only inside a `FontsUsed` element.
fn extract_fonts_used(xml: &str) -> Result<Vec<String>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();
    let mut in_fonts = false;
    let mut capture_li = false;
    let mut fonts = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "FontsUsed" {
                    in_fonts = true;
                } else if in_fonts && name == "li" {
                    capture_li = true;
                }
            }
            Ok(Event::Text(t)) if capture_li => {
                let text = t
                    .unescape()
                    .map_err(|e| Error::Xml(e.to_string()))?
                    .into_owned();
                if !text.is_empty() {
                    fonts.push(text);
                }
                capture_li = false;
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "FontsUsed" {
                    in_fonts = false;
                }
                capture_li = false;
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(Error::Xml(e.to_string())),
            _ => {}
        }
        buf.clear();
    }

    Ok(fonts)
}
