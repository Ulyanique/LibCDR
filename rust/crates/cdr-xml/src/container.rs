//! `META-INF/container.xml` reader.

use crate::util::local_name;
use cdr_core::{Error, Result};
use quick_xml::Reader;
use quick_xml::events::Event;
use serde::{Deserialize, Serialize};

/// Parsed container rootfile table.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ContainerInfo {
    /// Container format version attribute, if present.
    pub version: Option<String>,
    /// Declared root files (main data, thumbnails, page previews, …).
    pub rootfiles: Vec<RootFile>,
    /// Raw XML.
    pub raw_xml: String,
}

/// A single `rootfile` declaration.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RootFile {
    /// Path inside the archive.
    pub full_path: String,
    /// Media type.
    pub media_type: Option<String>,
    /// Corel file kind (`main`, `thumbnail`, `page`, …).
    pub file_kind: Option<String>,
    /// Optional page index.
    pub index: Option<u32>,
    /// Optional image width.
    pub image_width: Option<u32>,
    /// Optional image height.
    pub image_height: Option<u32>,
    /// Optional caption.
    pub caption: Option<String>,
}

impl ContainerInfo {
    /// Parse `container.xml`.
    pub fn parse(xml: impl AsRef<str>) -> Result<Self> {
        let raw_xml = xml.as_ref().to_owned();
        let mut reader = Reader::from_str(&raw_xml);
        reader.config_mut().trim_text(true);

        let mut version = None;
        let mut rootfiles = Vec::new();
        let mut buf = Vec::new();

        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                    let name = local_name(e.name().as_ref());
                    if name == "container" {
                        for attr in e.attributes().flatten() {
                            if local_name(attr.key.as_ref()) == "version" {
                                version = Some(
                                    attr.unescape_value()
                                        .map_err(|err| Error::Xml(err.to_string()))?
                                        .into_owned(),
                                );
                            }
                        }
                    } else if name == "rootfile" {
                        let mut rf = RootFile::default();
                        for attr in e.attributes().flatten() {
                            let key = local_name(attr.key.as_ref());
                            let value = attr
                                .unescape_value()
                                .map_err(|err| Error::Xml(err.to_string()))?
                                .into_owned();
                            match key.as_str() {
                                "full-path" => rf.full_path = value,
                                "media-type" => rf.media_type = Some(value),
                                "file-kind" => rf.file_kind = Some(value),
                                "index" => rf.index = value.parse().ok(),
                                "image-width" => rf.image_width = value.parse().ok(),
                                "image-height" => rf.image_height = value.parse().ok(),
                                "caption" => rf.caption = Some(value),
                                _ => {}
                            }
                        }
                        if !rf.full_path.is_empty() {
                            rootfiles.push(rf);
                        }
                    }
                }
                Ok(Event::Eof) => break,
                Err(e) => return Err(Error::Xml(e.to_string())),
                _ => {}
            }
            buf.clear();
        }

        Ok(Self {
            version,
            rootfiles,
            raw_xml,
        })
    }

    /// Path of the main document data file, if declared.
    pub fn main_path(&self) -> Option<&str> {
        self.rootfiles
            .iter()
            .find(|r| r.file_kind.as_deref() == Some("main"))
            .map(|r| r.full_path.as_str())
    }

    /// Thumbnail path, if declared.
    pub fn thumbnail_path(&self) -> Option<&str> {
        self.rootfiles
            .iter()
            .find(|r| r.file_kind.as_deref() == Some("thumbnail"))
            .map(|r| r.full_path.as_str())
    }
}
