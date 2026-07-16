//! Pack / rewrite ZCF ZIP containers.
//!
//! This is the first step toward a CDR writer: lossless **container** round-trips
//! (entry order + payload bytes). Binary DAT rewriting comes later.

use crate::mimetype::{EXPECTED_MIMETYPES, MimeType};
use camino::Utf8PathBuf;
use cdr_core::{Error, Result};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tracing::info;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

/// Result of a container rewrite / pack operation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackReport {
    /// Output path written.
    pub output: Utf8PathBuf,
    /// Number of ZIP entries written (files + directory markers).
    pub entries_written: usize,
    /// Whether `mimetype` was forced to STORED.
    pub mimetype_stored: bool,
    /// Whether `mimetype` was placed first in the archive.
    pub mimetype_first: bool,
}

/// Options for packing a directory into a `.cdr` ZIP.
#[derive(Debug, Clone)]
pub struct PackOptions {
    /// Compression for non-`mimetype` files (default: Deflated).
    pub compression: CompressionMethod,
}

impl Default for PackOptions {
    fn default() -> Self {
        Self {
            compression: CompressionMethod::Deflated,
        }
    }
}

/// Rewrite a ZCF `.cdr` preserving entry order and payload bytes.
///
/// - Walks the source ZIP by index (not path-sorted).
/// - Forces `mimetype` to [`CompressionMethod::Stored`].
/// - Ensures `mimetype` is written first (reorders if a broken archive had it later).
///
/// Payload equality is the success metric; the ZIP container framing may differ
/// (deflate level, timestamps, extra fields).
pub fn rewrite_archive(
    source: impl AsRef<Path>,
    destination: impl AsRef<Path>,
) -> Result<PackReport> {
    let source = source.as_ref();
    let destination = destination.as_ref();
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }

    let file = File::open(source)?;
    let mut zip_in = ZipArchive::new(file).map_err(|e| {
        Error::InvalidArchive(format!("not a ZIP archive ({}): {e}", source.display()))
    })?;

    let mut entries = Vec::with_capacity(zip_in.len());
    for index in 0..zip_in.len() {
        let mut file = zip_in
            .by_index(index)
            .map_err(|e| Error::InvalidArchive(e.to_string()))?;
        let name = file
            .enclosed_name()
            .ok_or_else(|| Error::InvalidArchive("illegal zip entry path".into()))?
            .to_string_lossy()
            .replace('\\', "/");
        let is_dir = file.is_dir();
        let compression = file.compression();
        let mut data = Vec::new();
        if !is_dir {
            file.read_to_end(&mut data)?;
        }
        entries.push(ZipEntryDraft {
            name,
            is_dir,
            compression,
            data,
        });
    }

    validate_mimetype_entry(&entries)?;

    let out = File::create(destination)?;
    let mut zip_out = ZipWriter::new(out);
    let written = write_entries_mimetype_first(&mut zip_out, &entries, None)?;
    zip_out
        .finish()
        .map_err(|e| Error::msg(format!("finalize ZIP: {e}")))?;

    let output = Utf8PathBuf::from_path_buf(destination.to_path_buf()).map_err(|_| {
        Error::InvalidArchive(format!("non-UTF8 output path: {}", destination.display()))
    })?;

    info!(
        source = %source.display(),
        output = %output,
        entries = written,
        "rewrote ZCF archive"
    );

    Ok(PackReport {
        output,
        entries_written: written,
        mimetype_stored: true,
        mimetype_first: true,
    })
}

/// Pack an unpacked directory tree into a ZCF `.cdr`.
///
/// Requires a `mimetype` file at the directory root with a known Corel MIME type.
/// `mimetype` is always written first as STORED; other files use [`PackOptions::compression`].
pub fn pack_directory(
    source_dir: impl AsRef<Path>,
    destination: impl AsRef<Path>,
    options: &PackOptions,
) -> Result<PackReport> {
    let source_dir = source_dir.as_ref();
    let destination = destination.as_ref();
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent)?;
    }

    let mime_path = source_dir.join("mimetype");
    let mime_bytes = fs::read(&mime_path).map_err(|_| {
        Error::MissingEntry(format!(
            "mimetype (expected at {})",
            mime_path.display()
        ))
    })?;
    let mime = MimeType::parse(std::str::from_utf8(&mime_bytes).map_err(|e| {
        Error::InvalidArchive(format!("mimetype is not UTF-8: {e}"))
    })?)?;
    mime.validate_known()?;

    let mut paths = collect_files(source_dir)?;
    paths.sort();
    // Ensure mimetype is first regardless of sort (it sorts first anyway, but be explicit).
    if let Some(pos) = paths.iter().position(|p| p == "mimetype") {
        let mime_entry = paths.remove(pos);
        paths.insert(0, mime_entry);
    }

    let mut entries = Vec::with_capacity(paths.len());
    for rel in paths {
        let abs = source_dir.join(&rel);
        let data = fs::read(&abs)?;
        let compression = if rel == "mimetype" {
            CompressionMethod::Stored
        } else {
            options.compression
        };
        entries.push(ZipEntryDraft {
            name: rel,
            is_dir: false,
            compression,
            data,
        });
    }

    let out = File::create(destination)?;
    let mut zip_out = ZipWriter::new(out);
    let written = write_entries_mimetype_first(&mut zip_out, &entries, Some(options.compression))?;
    zip_out
        .finish()
        .map_err(|e| Error::msg(format!("finalize ZIP: {e}")))?;

    let output = Utf8PathBuf::from_path_buf(destination.to_path_buf()).map_err(|_| {
        Error::InvalidArchive(format!("non-UTF8 output path: {}", destination.display()))
    })?;

    Ok(PackReport {
        output,
        entries_written: written,
        mimetype_stored: true,
        mimetype_first: true,
    })
}

struct ZipEntryDraft {
    name: String,
    is_dir: bool,
    compression: CompressionMethod,
    data: Vec<u8>,
}

fn validate_mimetype_entry(entries: &[ZipEntryDraft]) -> Result<()> {
    let mime = entries
        .iter()
        .find(|e| e.name == "mimetype" && !e.is_dir)
        .ok_or_else(|| Error::MissingEntry("mimetype".into()))?;
    let text = std::str::from_utf8(&mime.data)
        .map_err(|e| Error::InvalidArchive(format!("mimetype is not UTF-8: {e}")))?;
    let parsed = MimeType::parse(text)?;
    parsed.validate_known()?;
    let _ = EXPECTED_MIMETYPES;
    Ok(())
}

fn write_entries_mimetype_first<W: Write + std::io::Seek>(
    zip_out: &mut ZipWriter<W>,
    entries: &[ZipEntryDraft],
    default_compression: Option<CompressionMethod>,
) -> Result<usize> {
    let mut ordered: Vec<&ZipEntryDraft> = Vec::with_capacity(entries.len());
    if let Some(mime) = entries.iter().find(|e| e.name == "mimetype" && !e.is_dir) {
        ordered.push(mime);
    }
    for entry in entries {
        if entry.name == "mimetype" && !entry.is_dir {
            continue;
        }
        ordered.push(entry);
    }

    let mut written = 0usize;
    for entry in ordered {
        if entry.is_dir {
            let name = if entry.name.ends_with('/') {
                entry.name.clone()
            } else {
                format!("{}/", entry.name)
            };
            zip_out
                .add_directory(name, SimpleFileOptions::default())
                .map_err(|e| Error::msg(format!("add directory: {e}")))?;
            written += 1;
            continue;
        }

        let method = if entry.name == "mimetype" {
            CompressionMethod::Stored
        } else {
            default_compression.unwrap_or_else(|| map_compression(entry.compression))
        };
        let options = SimpleFileOptions::default().compression_method(method);
        zip_out
            .start_file(&entry.name, options)
            .map_err(|e| Error::msg(format!("start_file {}: {e}", entry.name)))?;
        zip_out
            .write_all(&entry.data)
            .map_err(|e| Error::msg(format!("write {}: {e}", entry.name)))?;
        written += 1;
    }
    Ok(written)
}

fn map_compression(method: CompressionMethod) -> CompressionMethod {
    match method {
        CompressionMethod::Stored => CompressionMethod::Stored,
        CompressionMethod::Deflated => CompressionMethod::Deflated,
        _ => CompressionMethod::Deflated,
    }
}

fn collect_files(root: &Path) -> Result<Vec<String>> {
    let mut out = Vec::new();
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<()> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let path = entry.path();
            let rel = path
                .strip_prefix(root)
                .map_err(|e| Error::msg(format!("strip prefix: {e}")))?;
            let rel = rel.to_string_lossy().replace('\\', "/");
            if path.is_dir() {
                walk(root, &path, out)?;
            } else {
                out.push(rel);
            }
        }
        Ok(())
    }
    walk(root, root, &mut out)?;
    Ok(out)
}

/// Convenience: rewrite `source` next to itself as `*.rewritten.cdr` when `destination` is `None`.
pub fn default_rewrite_destination(source: &Path) -> PathBuf {
    let mut out = source.to_path_buf();
    let stem = source
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("document");
    out.set_file_name(format!("{stem}.rewritten.cdr"));
    out
}
