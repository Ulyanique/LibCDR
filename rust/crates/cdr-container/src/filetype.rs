//! Content-type detection for archive entries.
//!
//! Detection uses path heuristics first, then magic bytes when available.
//! Results are labeled for research — never treated as verified object semantics.

use serde::{Deserialize, Serialize};

/// High-level classification of a container entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    /// ZIP MIME declaration (`mimetype`).
    MimeType,
    /// XML sidecar / metadata.
    Xml,
    /// RIFF `CDR*` stream (typically `content/root.dat`).
    RiffDat,
    /// Non-RIFF binary `.dat` payload (`page*.dat`, `data1.dat`, …).
    BinaryDat,
    /// PNG image.
    Png,
    /// JPEG image.
    Jpeg,
    /// ICC / ICM color profile.
    ColorProfile,
    /// Corel style sheet (`.cdss`).
    Stylesheet,
    /// Font table / font resource.
    Font,
    /// Embedded opaque blob (`embed/*`).
    Embedded,
    /// Plain text.
    Text,
    /// Unknown / unclassified binary.
    Binary,
    /// Directory marker.
    Directory,
}

impl EntryKind {
    /// Stable short label for CLI / JSON.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MimeType => "mimetype",
            Self::Xml => "xml",
            Self::RiffDat => "riff_dat",
            Self::BinaryDat => "binary_dat",
            Self::Png => "png",
            Self::Jpeg => "jpeg",
            Self::ColorProfile => "color_profile",
            Self::Stylesheet => "stylesheet",
            Self::Font => "font",
            Self::Embedded => "embedded",
            Self::Text => "text",
            Self::Binary => "binary",
            Self::Directory => "directory",
        }
    }
}

impl std::fmt::Display for EntryKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Detect entry kind from path and optional content bytes.
pub fn detect_entry_kind(path: &str, bytes: Option<&[u8]>, is_dir: bool) -> EntryKind {
    if is_dir {
        return EntryKind::Directory;
    }

    let lower = path.replace('\\', "/").to_ascii_lowercase();

    if lower == "mimetype" {
        return EntryKind::MimeType;
    }
    if lower.starts_with("embed/") {
        return EntryKind::Embedded;
    }
    if lower.starts_with("font/") || lower.contains("fonttable") {
        return EntryKind::Font;
    }
    if lower.ends_with(".cdss") || lower.starts_with("styles/") {
        return EntryKind::Stylesheet;
    }
    if lower.ends_with(".icc") || lower.ends_with(".icm") || lower.contains("/profiles/") {
        return EntryKind::ColorProfile;
    }
    if lower.ends_with(".xml") {
        return EntryKind::Xml;
    }
    if lower.ends_with(".png") || matches_magic(bytes, b"\x89PNG\r\n\x1a\n") {
        return EntryKind::Png;
    }
    if lower.ends_with(".jpg")
        || lower.ends_with(".jpeg")
        || matches_magic(bytes, &[0xFF, 0xD8, 0xFF])
    {
        return EntryKind::Jpeg;
    }
    // CorelDRAW X7 (CoreVersion 1500) keeps the RIFF stream at
    // content/riffData.cdr instead of content/root.dat.
    if lower.ends_with("/riffdata.cdr") || lower == "content/riffdata.cdr" {
        if let Some(b) = bytes {
            return if b.len() >= 4 && &b[0..4] == b"RIFF" {
                EntryKind::RiffDat
            } else {
                EntryKind::Binary
            };
        }
        return EntryKind::RiffDat;
    }
    if lower.ends_with(".dat") {
        return match bytes {
            Some(b) if b.len() >= 4 && &b[0..4] == b"RIFF" => EntryKind::RiffDat,
            Some(_) => EntryKind::BinaryDat,
            None => {
                // Path-only heuristic for listing without reading payloads.
                if lower.ends_with("/root.dat") || lower == "content/root.dat" {
                    EntryKind::RiffDat
                } else {
                    EntryKind::BinaryDat
                }
            }
        };
    }
    if lower.ends_with(".txt") || lower.ends_with(".csv") {
        return EntryKind::Text;
    }
    if let Some(b) = bytes {
        if looks_like_xml(b) {
            return EntryKind::Xml;
        }
        if looks_like_utf8_text(b) {
            return EntryKind::Text;
        }
    }
    EntryKind::Binary
}

fn matches_magic(bytes: Option<&[u8]>, magic: &[u8]) -> bool {
    bytes.is_some_and(|b| b.starts_with(magic))
}

fn looks_like_xml(bytes: &[u8]) -> bool {
    let head = trim_bom(bytes);
    let prefix = &head[..head.len().min(64)];
    prefix.starts_with(b"<?xml") || prefix.starts_with(b"<")
}

fn looks_like_utf8_text(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let sample = &bytes[..bytes.len().min(512)];
    if sample.contains(&0) {
        return false;
    }
    std::str::from_utf8(sample).is_ok()
}

fn trim_bom(bytes: &[u8]) -> &[u8] {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &bytes[3..]
    } else {
        bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_png_and_riff() {
        assert_eq!(
            detect_entry_kind("previews/a.png", Some(b"\x89PNG\r\n\x1a\n...."), false),
            EntryKind::Png
        );
        assert_eq!(
            detect_entry_kind("content/root.dat", Some(b"RIFF....CDRT"), false),
            EntryKind::RiffDat
        );
        assert_eq!(
            detect_entry_kind("content/riffData.cdr", Some(b"RIFF....CDRF"), false),
            EntryKind::RiffDat
        );
        assert_eq!(
            detect_entry_kind("content/data/page1.dat", Some(b"\x12\x9e\xe0\x84"), false),
            EntryKind::BinaryDat
        );
    }
}
