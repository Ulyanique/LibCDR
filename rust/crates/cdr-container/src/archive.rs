//! High-level ZIP/ZCF archive handle.

use crate::entry::ArchiveEntry;
use crate::filetype::EntryKind;
use crate::mimetype::MimeType;
use crate::tree::ArchiveTree;
use crate::unpack::UnpackOptions;
use camino::{Utf8Path, Utf8PathBuf};
use cdr_core::{Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use tracing::{debug, info};
use zip::ZipArchive;

/// Corel ZIP container layout, distinguished by how the RIFF stream and the
/// payload streams are laid out (see `knowledge/chunks/CH00025`).
///
/// # Verified
///
/// - **Modern** (`CDRG`+, CorelDRAW X8 / 2017 / … / 2026): RIFF in
///   `content/root.dat`; payload streams under `content/data/`, resolved via
///   `content/dataFileList.dat` (size-16 indirection model).
/// - **Legacy** (`CDRF`, CorelDRAW X7 / CoreVersion 1500): RIFF in
///   `content/riffData.cdr`; **no** `content/data/` directory and **no**
///   `content/dataFileList.dat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContainerLayout {
    /// `content/root.dat` + `content/data/` + `content/dataFileList.dat`.
    Modern,
    /// `content/riffData.cdr`, no `content/data/` (CorelDRAW X7 / CoreVersion 1500).
    Legacy,
    /// Layout not yet recognized.
    Unknown,
}

impl ContainerLayout {
    /// Stable short label for CLI / JSON.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Modern => "modern",
            Self::Legacy => "legacy_x7",
            Self::Unknown => "unknown",
        }
    }
}

impl std::fmt::Display for ContainerLayout {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Opened Corel ZIP container.
pub struct Archive {
    path: Utf8PathBuf,
    zip: ZipArchive<File>,
    mimetype: MimeType,
    entries: Vec<ArchiveEntry>,
}

impl Archive {
    /// Open a document from a filesystem path.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        let utf_path = Utf8PathBuf::from_path_buf(path.to_path_buf())
            .map_err(|_| Error::InvalidArchive(format!("non-UTF8 path: {}", path.display())))?;

        let file = File::open(path)?;
        let mut zip = ZipArchive::new(file)
            .map_err(|e| Error::InvalidArchive(format!("not a ZIP archive ({}): {e}", utf_path)))?;

        let mimetype = read_mimetype(&mut zip)?;
        mimetype.validate_known()?;

        let entries = collect_entries(&mut zip)?;
        info!(path = %utf_path, entries = entries.len(), mime = %mimetype, "opened archive");

        Ok(Self {
            path: utf_path,
            zip,
            mimetype,
            entries,
        })
    }

    /// Filesystem path of the archive.
    pub fn path(&self) -> &Utf8Path {
        &self.path
    }

    /// Validated MIME type.
    pub fn mimetype(&self) -> &MimeType {
        &self.mimetype
    }

    /// Flat list of entries.
    pub fn entries(&self) -> &[ArchiveEntry] {
        &self.entries
    }

    /// Hierarchical tree of entries.
    pub fn tree(&self) -> ArchiveTree {
        ArchiveTree::from_entries(&self.entries)
    }

    /// Peek entry headers and refine [`ArchiveEntry::kind`] using magic bytes.
    ///
    /// Reads at most `peek_bytes` from each non-directory entry.
    pub fn classify_deep(&mut self, peek_bytes: usize) -> Result<Vec<ClassifiedEntry>> {
        let peek_bytes = peek_bytes.max(16);
        let paths: Vec<(usize, String, u64, bool)> = self
            .entries
            .iter()
            .enumerate()
            .map(|(i, e)| (i, e.path.clone(), e.size, e.is_dir))
            .collect();

        let mut out = Vec::with_capacity(paths.len());
        for (index, path, size, is_dir) in paths {
            if is_dir {
                out.push(ClassifiedEntry {
                    path,
                    kind: EntryKind::Directory,
                    size,
                    peek: Vec::new(),
                });
                continue;
            }
            let bytes = self.read(&path)?;
            let peek_len = peek_bytes.min(bytes.len());
            let peek = bytes[..peek_len].to_vec();
            self.entries[index].classify_with_bytes(&bytes);
            out.push(ClassifiedEntry {
                path,
                kind: self.entries[index].kind,
                size,
                peek,
            });
        }
        Ok(out)
    }

    /// Count entries by detected kind.
    pub fn kind_histogram(&self) -> BTreeMap<EntryKind, usize> {
        let mut map = BTreeMap::new();
        for entry in &self.entries {
            *map.entry(entry.kind).or_default() += 1;
        }
        map
    }

    /// High-level summary suitable for `cdr info`.
    pub fn info(&self) -> ArchiveInfo {
        ArchiveInfo {
            path: self.path.clone(),
            mimetype: self.mimetype.as_str().to_owned(),
            entry_count: self.entries.len(),
            total_uncompressed: self.entries.iter().map(|e| e.size).sum(),
            total_compressed: self.entries.iter().map(|e| e.compressed_size).sum(),
            dat_files: self.entries.iter().filter(|e| e.is_dat()).count(),
            xml_files: self.entries.iter().filter(|e| e.is_xml()).count(),
            preview_files: self.entries.iter().filter(|e| e.is_preview()).count(),
            has_root_dat: self.contains("content/root.dat"),
            has_riff_data_cdr: self.contains("content/riffData.cdr"),
            has_data_file_list: self.contains("content/dataFileList.dat"),
            layout: self.container_layout(),
            has_metadata: self.contains("META-INF/metadata.xml"),
            has_thumbnail: self.contains("previews/thumbnail.png"),
            kind_counts: self
                .kind_histogram()
                .into_iter()
                .map(|(k, n)| (k.as_str().to_owned(), n))
                .collect(),
        }
    }

    /// Aggregate statistics.
    pub fn statistics(&self) -> ArchiveStatistics {
        let info = self.info();
        ArchiveStatistics {
            entry_count: info.entry_count,
            total_uncompressed: info.total_uncompressed,
            total_compressed: info.total_compressed,
            dat_files: info.dat_files,
            xml_files: info.xml_files,
            preview_files: info.preview_files,
            largest_entry: self
                .entries
                .iter()
                .max_by_key(|e| e.size)
                .map(|e| e.path.clone()),
            largest_entry_size: self.entries.iter().map(|e| e.size).max().unwrap_or(0),
        }
    }

    /// Detect the container layout from entry structure.
    pub fn container_layout(&self) -> ContainerLayout {
        if self.contains("content/root.dat") {
            ContainerLayout::Modern
        } else if self.contains("content/riffData.cdr") {
            ContainerLayout::Legacy
        } else {
            ContainerLayout::Unknown
        }
    }

    /// Returns `true` when `content/riffData.cdr` is present (CorelDRAW X7 layout).
    pub fn has_riff_data_cdr(&self) -> bool {
        self.contains("content/riffData.cdr")
    }

    /// Path of the primary RIFF stream (`content/root.dat` for modern layouts,
    /// `content/riffData.cdr` for CorelDRAW X7 / legacy). `None` when absent.
    pub fn riff_entry_path(&self) -> Option<&'static str> {
        match self.container_layout() {
            ContainerLayout::Modern => Some("content/root.dat"),
            ContainerLayout::Legacy => Some("content/riffData.cdr"),
            ContainerLayout::Unknown => None,
        }
    }

    /// Returns `true` when `content/dataFileList.dat` is present (modern layout).
    pub fn has_data_file_list(&self) -> bool {
        self.contains("content/dataFileList.dat")
    }

    /// Parse `content/dataFileList.dat` (newline-separated basenames under
    /// `content/data/`). Returns an empty vec when absent (legacy layout).
    pub fn data_file_list(&mut self) -> Result<Vec<String>> {
        if !self.has_data_file_list() {
            return Ok(Vec::new());
        }
        let text = self.read_text("content/dataFileList.dat")?;
        Ok(text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect())
    }

    /// Returns `true` if an entry exists at `path`.
    pub fn contains(&self, path: &str) -> bool {
        self.entries.iter().any(|e| e.path == path)
    }

    /// Read an entry's bytes by path.
    pub fn read(&mut self, path: &str) -> Result<Vec<u8>> {
        let mut file = self
            .zip
            .by_name(path)
            .map_err(|_| Error::MissingEntry(path.to_owned()))?;
        let mut buf = Vec::with_capacity(file.size() as usize);
        file.read_to_end(&mut buf)?;
        Ok(buf)
    }

    /// Read an entry as UTF-8 text.
    pub fn read_text(&mut self, path: &str) -> Result<String> {
        let bytes = self.read(path)?;
        String::from_utf8(bytes).map_err(|e| Error::msg(format!("UTF-8 error in {path}: {e}")))
    }

    /// Unpack the archive to `destination`.
    pub fn unpack(
        &mut self,
        destination: impl AsRef<Path>,
        options: &UnpackOptions,
    ) -> Result<usize> {
        let destination = destination.as_ref();
        fs::create_dir_all(destination)?;
        let mut written = 0usize;

        for index in 0..self.zip.len() {
            let mut file = self
                .zip
                .by_index(index)
                .map_err(|e| Error::InvalidArchive(e.to_string()))?;
            let name = file
                .enclosed_name()
                .ok_or_else(|| Error::InvalidArchive("illegal zip entry path".into()))?
                .to_owned();

            let name_str = name.to_string_lossy().replace('\\', "/");
            if let Some(prefix) = &options.prefix
                && !name_str.starts_with(prefix)
            {
                continue;
            }

            let out_path = destination.join(&name);
            if file.is_dir() {
                fs::create_dir_all(&out_path)?;
                continue;
            }

            if out_path.exists() && !options.overwrite {
                continue;
            }

            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)?;
            }

            let mut out = File::create(&out_path)?;
            std::io::copy(&mut file, &mut out)?;
            out.flush()?;
            written += 1;
            debug!(entry = %name_str, "extracted");
        }

        Ok(written)
    }

    /// List entry paths matching a predicate.
    pub fn find<F>(&self, mut predicate: F) -> Vec<&ArchiveEntry>
    where
        F: FnMut(&ArchiveEntry) -> bool,
    {
        self.entries.iter().filter(|e| predicate(e)).collect()
    }
}

/// Summary returned by [`Archive::info`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveInfo {
    /// Path to the archive file.
    pub path: Utf8PathBuf,
    /// MIME type string.
    pub mimetype: String,
    /// Number of entries.
    pub entry_count: usize,
    /// Sum of uncompressed sizes.
    pub total_uncompressed: u64,
    /// Sum of compressed sizes.
    pub total_compressed: u64,
    /// Count of `.dat` files.
    pub dat_files: usize,
    /// Count of `.xml` files.
    pub xml_files: usize,
    /// Count of preview files.
    pub preview_files: usize,
    /// Whether `content/root.dat` exists.
    pub has_root_dat: bool,
    /// Whether `content/riffData.cdr` exists (CorelDRAW X7 layout).
    pub has_riff_data_cdr: bool,
    /// Whether `content/dataFileList.dat` exists (modern layout).
    pub has_data_file_list: bool,
    /// Detected container layout.
    pub layout: ContainerLayout,
    /// Whether metadata XML exists.
    pub has_metadata: bool,
    /// Whether a thumbnail exists.
    pub has_thumbnail: bool,
    /// Counts by detected entry kind.
    pub kind_counts: Vec<(String, usize)>,
}

/// Result of deep content classification for one entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassifiedEntry {
    /// Archive path.
    pub path: String,
    /// Detected kind.
    pub kind: EntryKind,
    /// Uncompressed size.
    pub size: u64,
    /// Peeked header bytes (not serialized as raw by default consumers).
    #[serde(skip)]
    pub peek: Vec<u8>,
}

/// Aggregate archive statistics.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveStatistics {
    /// Number of entries.
    pub entry_count: usize,
    /// Sum of uncompressed sizes.
    pub total_uncompressed: u64,
    /// Sum of compressed sizes.
    pub total_compressed: u64,
    /// Count of `.dat` files.
    pub dat_files: usize,
    /// Count of `.xml` files.
    pub xml_files: usize,
    /// Count of preview files.
    pub preview_files: usize,
    /// Path of the largest entry.
    pub largest_entry: Option<String>,
    /// Size of the largest entry.
    pub largest_entry_size: u64,
}

fn read_mimetype<R: Read + std::io::Seek>(zip: &mut ZipArchive<R>) -> Result<MimeType> {
    let mut file = zip
        .by_name("mimetype")
        .map_err(|_| Error::MissingEntry("mimetype".into()))?;
    let mut raw = String::new();
    file.read_to_string(&mut raw)?;
    MimeType::parse(&raw)
}

fn collect_entries<R: Read + std::io::Seek>(zip: &mut ZipArchive<R>) -> Result<Vec<ArchiveEntry>> {
    let mut entries = Vec::with_capacity(zip.len());
    for index in 0..zip.len() {
        let file = zip
            .by_index(index)
            .map_err(|e| Error::InvalidArchive(e.to_string()))?;
        let path = file
            .enclosed_name()
            .ok_or_else(|| Error::InvalidArchive("illegal zip entry path".into()))?
            .to_string_lossy()
            .replace('\\', "/");
        entries.push(ArchiveEntry::new(
            path,
            file.size(),
            file.compressed_size(),
            file.is_dir(),
        ));
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}
