//! JSON export helpers.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

use cdr_container::{Archive, ArchiveTree};
use cdr_core::{Error, Result};
use cdr_model::Document;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::Path;

/// Export an archive tree as pretty JSON.
pub fn archive_tree_to_json(archive: &Archive) -> Result<String> {
    to_string_pretty(&archive.tree())
}

/// Export archive info + entries as JSON.
pub fn archive_info_to_json(archive: &Archive) -> Result<String> {
    #[derive(Serialize)]
    struct Payload<'a> {
        info: cdr_container::ArchiveInfo,
        statistics: cdr_container::ArchiveStatistics,
        entries: &'a [cdr_container::ArchiveEntry],
        tree: ArchiveTree,
    }

    to_string_pretty(&Payload {
        info: archive.info(),
        statistics: archive.statistics(),
        entries: archive.entries(),
        tree: archive.tree(),
    })
}

/// Export a Document Graph as pretty JSON.
pub fn document_to_json(document: &Document) -> Result<String> {
    to_string_pretty(document)
}

/// Write JSON to a file.
pub fn write_json(path: impl AsRef<Path>, json: &str) -> Result<()> {
    if let Some(parent) = path.as_ref().parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = fs::File::create(path.as_ref())?;
    file.write_all(json.as_bytes())?;
    Ok(())
}

fn to_string_pretty<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string_pretty(value).map_err(|e| Error::Json(e.to_string()))
}
