//! Preview / thumbnail extraction.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

use camino::{Utf8Path, Utf8PathBuf};
use cdr_container::Archive;
use cdr_core::{Error, Result};
use cdr_xml::ContainerInfo;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

/// A preview image found in the archive.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewImage {
    /// Archive path.
    pub path: String,
    /// Kind (`thumbnail`, `page`, …).
    pub kind: String,
    /// Optional page index.
    pub page_index: Option<u32>,
    /// Image bytes (typically PNG).
    #[serde(skip)]
    pub bytes: Vec<u8>,
    /// Byte length.
    pub size: u64,
}

/// Extract the primary thumbnail bytes.
pub fn extract_thumbnail(archive: &mut Archive) -> Result<PreviewImage> {
    let path = resolve_thumbnail_path(archive)?;
    let bytes = archive.read(&path)?;
    let size = bytes.len() as u64;
    Ok(PreviewImage {
        path,
        kind: "thumbnail".into(),
        page_index: None,
        bytes,
        size,
    })
}

/// List and load all preview images under `previews/` plus container declarations.
pub fn extract_all(archive: &mut Archive) -> Result<Vec<PreviewImage>> {
    let mut out = Vec::new();
    let mut seen = std::collections::BTreeSet::new();

    if archive.contains("META-INF/container.xml") {
        let xml = archive.read_text("META-INF/container.xml")?;
        let container = ContainerInfo::parse(&xml)?;
        for rf in container.rootfiles {
            let is_preview = rf.media_type.as_deref() == Some("image/png")
                || rf.file_kind.as_deref() == Some("thumbnail")
                || rf.file_kind.as_deref() == Some("page");
            if is_preview && seen.insert(rf.full_path.clone()) {
                let bytes = archive.read(&rf.full_path)?;
                let size = bytes.len() as u64;
                out.push(PreviewImage {
                    path: rf.full_path,
                    kind: rf.file_kind.unwrap_or_else(|| "preview".into()),
                    page_index: rf.index,
                    bytes,
                    size,
                });
            }
        }
    }

    for entry in archive
        .entries()
        .iter()
        .filter(|e| e.is_preview())
        .cloned()
        .collect::<Vec<_>>()
    {
        if seen.insert(entry.path.clone()) {
            let bytes = archive.read(&entry.path)?;
            out.push(PreviewImage {
                path: entry.path,
                kind: "preview".into(),
                page_index: None,
                bytes,
                size: entry.size,
            });
        }
    }

    Ok(out)
}

/// Write the primary thumbnail to `destination`.
pub fn write_thumbnail(archive: &mut Archive, destination: impl AsRef<Path>) -> Result<u64> {
    let preview = extract_thumbnail(archive)?;
    if let Some(parent) = destination.as_ref().parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(destination.as_ref(), &preview.bytes)?;
    Ok(preview.size)
}

/// Extract every preview image into `directory`, preserving basenames.
///
/// Returns the list of written filesystem paths.
pub fn write_all(archive: &mut Archive, directory: impl AsRef<Path>) -> Result<Vec<Utf8PathBuf>> {
    let directory = directory.as_ref();
    fs::create_dir_all(directory)?;
    let previews = extract_all(archive)?;
    let mut written = Vec::new();
    for preview in previews {
        let name = preview.path.rsplit('/').next().unwrap_or("preview.bin");
        let out = directory.join(name);
        fs::write(&out, &preview.bytes)?;
        let utf = Utf8PathBuf::from_path_buf(out).map_err(|_| {
            Error::msg(format!(
                "non-UTF8 preview output under {}",
                directory.display()
            ))
        })?;
        written.push(utf);
    }
    Ok(written)
}

/// Write the primary thumbnail next to the source file as `<stem>.preview.png`.
pub fn write_thumbnail_beside(archive: &mut Archive) -> Result<Utf8PathBuf> {
    let src = archive.path();
    let out = src
        .parent()
        .unwrap_or_else(|| Utf8Path::new("."))
        .join(format!(
            "{}.preview.png",
            src.file_stem().unwrap_or("preview")
        ));
    write_thumbnail(archive, &out)?;
    Ok(out)
}

fn resolve_thumbnail_path(archive: &mut Archive) -> Result<String> {
    if archive.contains("META-INF/container.xml") {
        let xml = archive.read_text("META-INF/container.xml")?;
        let container = ContainerInfo::parse(&xml)?;
        if let Some(path) = container.thumbnail_path() {
            return Ok(path.to_owned());
        }
    }
    if archive.contains("previews/thumbnail.png") {
        return Ok("previews/thumbnail.png".into());
    }
    archive
        .entries()
        .iter()
        .find(|e| e.is_preview())
        .map(|e| e.path.clone())
        .ok_or_else(|| Error::MissingEntry("preview/thumbnail".into()))
}
