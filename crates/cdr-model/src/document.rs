//! Document Graph root and loader.

use crate::geometry::{BoundingBox, CmykColor};
use crate::layer::Layer;
use crate::page::Page;
use crate::resource::{Resource, ResourceKind};
use crate::write_context::ArchiveWriteContext;
use camino::{Utf8Path, Utf8PathBuf};
use crate::object::Object;
use cdr_container::{Archive, PackReport, pack_entries, read_zip_entries, rewrite_archive};
use cdr_core::{Error, LayerId, ObjectId, PageId, ResourceId, Result};
use crate::object::PayloadRef;
use cdr_dat::{
    AffineMatrix, OUTLINE_UNITS_PER_POINT, RiffFile, mm_to_units, patch_bbox_translate,
    patch_loda_fill_cmyk, patch_loda_outline_width, patch_trfd_matrix,
};
use cdr_version::{FileGeneration, VersionAdapter};
use cdr_xml::{ColorInfo, ContainerInfo, DocumentMetadata};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tracing::debug;

/// Options controlling how a document is opened.
#[derive(Debug, Clone)]
pub struct DocumentOpenOptions {
    /// Parse RIFF structure of `.dat` files (does not decode objects).
    pub parse_riff: bool,
    /// Lower `LIST grp` / `obj` from `root.dat` into page layers.
    pub enrich_objects: bool,
    /// Require a known Corel MIME type (default: true via archive open).
    pub strict_mimetype: bool,
    /// Retain full ZIP entry payloads for [`Document::write`] / surgical patch.
    ///
    /// Default `true`. Disable for inspect-only opens of very large archives.
    pub retain_archive: bool,
}

impl Default for DocumentOpenOptions {
    fn default() -> Self {
        Self {
            parse_riff: true,
            enrich_objects: true,
            strict_mimetype: true,
            retain_archive: true,
        }
    }
}

/// How [`Document::write`] produces a `.cdr`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum DocumentWriteMode {
    /// Lossless ZIP payload round-trip (no DAT/RIFF rebuild from typed fields).
    ///
    /// Prefers [`Document::write_context`] when retained at open; otherwise
    /// rewrites from [`Document::path`]. Future modes will patch retained DAT
    /// buffers / emit from typed fields.
    #[default]
    LosslessContainer,
}

/// Options for [`Document::write_with`].
#[derive(Debug, Clone, Default)]
pub struct DocumentWriteOptions {
    /// Write strategy.
    pub mode: DocumentWriteMode,
}

/// Root of the Document Graph.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Document {
    /// Source path.
    pub path: Utf8PathBuf,
    /// MIME type string.
    pub mimetype: String,
    /// Parsed metadata when present.
    pub metadata: Option<DocumentMetadata>,
    /// Container rootfile table when present.
    pub container: Option<ContainerInfo>,
    /// Color context when present.
    pub color: Option<ColorInfo>,
    /// Pages (structural; object trees may be empty in Phase 1).
    pub pages: Vec<Page>,
    /// Shared resources / assets discovered from the archive.
    pub resources: Vec<Resource>,
    /// Archive entry paths for convenience.
    pub archive_entries: Vec<String>,
    /// RIFF summaries keyed by archive path.
    pub riff_summaries: Vec<RiffSummary>,
    /// Retained ZIP payloads for write / patch (skipped in JSON export).
    #[serde(skip)]
    pub write_context: Option<ArchiveWriteContext>,
}

/// Lightweight RIFF summary attached to the document.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RiffSummary {
    /// Archive path of the `.dat` file.
    pub path: String,
    /// Root form type (`CDRT`, …).
    pub form_type: Option<String>,
    /// Total chunk nodes.
    pub chunk_count: usize,
    /// Top-level child count.
    pub top_level_children: usize,
}

impl Document {
    /// Open a CorelDRAW document and lower it into a Document Graph.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::open_with(path, &DocumentOpenOptions::default())
    }

    /// Open with explicit options.
    pub fn open_with(path: impl AsRef<Path>, options: &DocumentOpenOptions) -> Result<Self> {
        let mut archive = Archive::open(path.as_ref())?;
        Self::from_archive(&mut archive, options)
    }

    /// Build a document graph from an already opened archive.
    pub fn from_archive(archive: &mut Archive, options: &DocumentOpenOptions) -> Result<Self> {
        let metadata = if archive.contains("META-INF/metadata.xml") {
            let xml = archive.read_text("META-INF/metadata.xml")?;
            Some(DocumentMetadata::parse(&xml)?)
        } else {
            None
        };

        let container = if archive.contains("META-INF/container.xml") {
            let xml = archive.read_text("META-INF/container.xml")?;
            Some(ContainerInfo::parse(&xml)?)
        } else {
            None
        };

        let color = if archive.contains("color/color.xml") {
            let xml = archive.read_text("color/color.xml")?;
            Some(ColorInfo::parse(&xml)?)
        } else {
            None
        };

        let mut pages = build_pages(&metadata, &container, archive);
        let resources = build_resources(archive);
        let archive_entries = archive
            .entries()
            .iter()
            .map(|e| e.path.clone())
            .collect::<Vec<_>>();

        let mut riff_summaries = Vec::new();
        if options.parse_riff {
            // Include the primary RIFF stream (content/root.dat or, for CorelDRAW
            // X7 / CDRF, content/riffData.cdr) plus any other .dat entries.
            let mut dat_paths: Vec<String> = archive
                .entries()
                .iter()
                .filter(|e| e.is_dat())
                .map(|e| e.path.clone())
                .collect();
            if let Some(riff) = archive.riff_entry_path()
                && !dat_paths.iter().any(|p| p == riff)
            {
                dat_paths.push(riff.to_owned());
            }
            for path in dat_paths {
                match archive.read(&path) {
                    Ok(bytes) => match RiffFile::parse_named(&bytes, Some(path.clone())) {
                        Ok(riff) => {
                            riff_summaries.push(RiffSummary {
                                path,
                                form_type: riff.root.form_type.clone(),
                                chunk_count: riff.root.node_count(),
                                top_level_children: riff.root.children.len(),
                            });
                        }
                        Err(err) => {
                            debug!(path = %path, error = %err, "RIFF parse skipped");
                        }
                    },
                    Err(err) => debug!(path = %path, error = %err, "read failed"),
                }
            }
        }

        if options.enrich_objects && archive.contains("content/root.dat") {
            if let (Ok(root), Ok(list_bytes)) = (
                archive.read("content/root.dat"),
                archive.read("content/dataFileList.dat"),
            ) {
                let list = crate::enrich::parse_list_bytes(&list_bytes);
                let mut files = std::collections::BTreeMap::new();
                for basename in &list {
                    let path = format!("content/data/{basename}");
                    if let Ok(bytes) = archive.read(&path) {
                        files.insert(basename.clone(), bytes);
                    }
                }
                crate::enrich::enrich_from_root(&mut pages, &root, &list, &files);
            }
        }

        let write_context = if options.retain_archive {
            match read_zip_entries(archive.path().as_std_path()) {
                Ok(entries) => Some(ArchiveWriteContext::new(entries)),
                Err(err) => {
                    debug!(error = %err, "retain_archive skipped");
                    None
                }
            }
        } else {
            None
        };

        Ok(Self {
            path: archive.path().to_owned(),
            mimetype: archive.mimetype().as_str().to_owned(),
            metadata,
            container,
            color,
            pages,
            resources,
            archive_entries,
            riff_summaries,
            write_context,
        })
    }

    /// Source path.
    pub fn path(&self) -> &Utf8Path {
        &self.path
    }

    /// Retained ZIP payloads when opened with [`DocumentOpenOptions::retain_archive`].
    pub fn write_context(&self) -> Option<&ArchiveWriteContext> {
        self.write_context.as_ref()
    }

    /// Mutable write context for surgical payload patch.
    pub fn write_context_mut(&mut self) -> Option<&mut ArchiveWriteContext> {
        self.write_context.as_mut()
    }

    /// Replace a retained entry payload (requires write context).
    pub fn replace_entry_payload(
        &mut self,
        path: &str,
        data: impl Into<Vec<u8>>,
    ) -> Result<()> {
        let ctx = self.write_context.as_mut().ok_or_else(|| {
            Error::msg("no write context; open with DocumentOpenOptions::retain_archive")
        })?;
        ctx.replace_payload(path, data)
    }

    /// Write a `.cdr` for this document (default: lossless container rewrite).
    ///
    /// Does **not** rebuild `root.dat` / `page*.dat` from typed Document Graph
    /// fields yet. When a write context is retained, packs from memory (source
    /// file need not exist). Otherwise rewrites from [`Document::path`].
    pub fn write(&self, destination: impl AsRef<Path>) -> Result<PackReport> {
        self.write_with(destination, &DocumentWriteOptions::default())
    }

    /// Write with explicit options.
    pub fn write_with(
        &self,
        destination: impl AsRef<Path>,
        options: &DocumentWriteOptions,
    ) -> Result<PackReport> {
        match options.mode {
            DocumentWriteMode::LosslessContainer => {
                if let Some(ctx) = &self.write_context {
                    pack_entries(ctx.entries(), destination, None)
                } else {
                    rewrite_archive(self.path.as_std_path(), destination)
                }
            }
        }
    }

    /// Alias for [`Document::write`].
    pub fn save_as(&self, destination: impl AsRef<Path>) -> Result<PackReport> {
        self.write(destination)
    }

    /// Find an object by id (depth-first, including group children).
    pub fn find_object(&self, id: ObjectId) -> Option<&Object> {
        for page in &self.pages {
            for layer in &page.layers {
                if let Some(o) = find_object_in(&layer.objects, id) {
                    return Some(o);
                }
            }
        }
        None
    }

    /// Mutable object lookup (depth-first, including group children).
    pub fn find_object_mut(&mut self, id: ObjectId) -> Option<&mut Object> {
        for page in &mut self.pages {
            for layer in &mut page.layers {
                if let Some(o) = find_object_in_mut(&mut layer.objects, id) {
                    return Some(o);
                }
            }
        }
        None
    }

    /// Translate an object by `(dx_mm, dy_mm)` in retained page streams.
    ///
    /// Patches `trfd` (required) and `bbox` (when [`Object::bbox_ref`] is set)
    /// in-place. Updates typed graph fields. Does not rewrite `root.dat`.
    pub fn translate_object_mm(
        &mut self,
        id: ObjectId,
        dx_mm: f64,
        dy_mm: f64,
    ) -> Result<()> {
        let dx_units = mm_to_units(dx_mm);
        let dy_units = mm_to_units(dy_mm);
        let dx_i = dx_units.round() as i32;
        let dy_i = dy_units.round() as i32;

        let (trfd_ref, bbox_ref, matrix) = {
            let obj = self
                .find_object(id)
                .ok_or_else(|| Error::msg(format!("object {id} not found")))?;
            let trfd_ref = obj.trfd_ref.clone().ok_or_else(|| {
                Error::msg(format!("object {id} has no trfd_ref (cannot patch)"))
            })?;
            let m = obj
                .transform
                .as_ref()
                .and_then(|t| t.matrix.as_ref())
                .ok_or_else(|| Error::msg(format!("object {id} has no transform matrix")))?;
            let matrix = AffineMatrix {
                xx: m.m[0],
                xy: m.m[1],
                tx: m.m[4] + dx_units,
                yx: m.m[2],
                yy: m.m[3],
                ty: m.m[5] + dy_units,
            };
            (trfd_ref, obj.bbox_ref.clone(), matrix)
        };

        if self.write_context.is_none() {
            return Err(Error::msg(
                "no write context; open with DocumentOpenOptions::retain_archive",
            ));
        }
        self.patch_stream_range(&trfd_ref, |slice| patch_trfd_matrix(slice, &matrix))?;
        if let Some(bbox_ref) = bbox_ref.as_ref() {
            self.patch_stream_range(bbox_ref, |slice| {
                patch_bbox_translate(slice, dx_i, dy_i)
            })?;
        }

        let obj = self
            .find_object_mut(id)
            .ok_or_else(|| Error::msg(format!("object {id} not found")))?;
        if let Some(t) = obj.transform.as_mut() {
            if let Some(m) = t.matrix.as_mut() {
                m.m[4] = matrix.tx;
                m.m[5] = matrix.ty;
            }
        }
        if let Some(b) = obj.bbox.as_mut() {
            b.x += dx_mm;
            b.y += dy_mm;
        }
        Ok(())
    }

    /// Set the per-object solid fill (0..=255 / CMYK100) by patching the object's
    /// own `loda` inline `CMYK100,USER,C,M,Y,K,…` fill in place.
    ///
    /// The object's appearance lives in its `loda` (see `knowledge/CH00029`), not
    /// the doc-level `fild` (shared style). Requires the new channel digit widths
    /// to match the existing ones for a byte-identical round-trip
    /// ([`patch_loda_fill_cmyk`] errors otherwise). Updates [`Object::fill`] on
    /// success.
    pub fn set_fill_cmyk(&mut self, id: ObjectId, c: u8, m: u8, y: u8, k: u8) -> Result<()> {
        let loda_ref = self
            .find_object(id)
            .ok_or_else(|| Error::msg(format!("object {id} not found")))?
            .loda_ref
            .clone()
            .ok_or_else(|| Error::msg(format!("object {id} has no loda_ref (cannot patch fill)")))?;
        self.patch_stream_range(&loda_ref, |slice| patch_loda_fill_cmyk(slice, [c, m, y, k]))?;
        if let Some(obj) = self.find_object_mut(id) {
            obj.fill = Some(CmykColor { c, m, y, k });
        }
        Ok(())
    }

    /// Set the per-object outline width (in points) by patching the object's own
    /// `loda` inline `"outline":{"width":<raw>}` value in place.
    ///
    /// Width is converted to page units via [`OUTLINE_UNITS_PER_POINT`]. Requires
    /// preserving the digit width of the width string for a byte-identical
    /// round-trip. Updates [`Object::stroke`] width on success.
    pub fn set_outline_width_pt(&mut self, id: ObjectId, width_pt: f64) -> Result<()> {
        let loda_ref = self
            .find_object(id)
            .ok_or_else(|| Error::msg(format!("object {id} not found")))?
            .loda_ref
            .clone()
            .ok_or_else(|| {
                Error::msg(format!("object {id} has no loda_ref (cannot patch width)"))
            })?;
        let raw = (width_pt * OUTLINE_UNITS_PER_POINT).round() as u32;
        self.patch_stream_range(&loda_ref, |slice| patch_loda_outline_width(slice, raw))?;
        if let Some(obj) = self.find_object_mut(id) {
            if let Some(s) = obj.stroke.as_mut() {
                s.width_pt = Some(width_pt);
            }
        }
        Ok(())
    }

    fn patch_stream_range(
        &mut self,
        loc: &PayloadRef,
        patch: impl FnOnce(&mut [u8]) -> Result<()>,
    ) -> Result<()> {
        let ctx = self.write_context.as_mut().ok_or_else(|| {
            Error::msg("no write context; open with DocumentOpenOptions::retain_archive")
        })?;
        let buf = ctx
            .payload_mut(&loc.stream)
            .ok_or_else(|| Error::MissingEntry(loc.stream.clone()))?;
        let start = loc.offset as usize;
        let end = start
            .checked_add(loc.size as usize)
            .ok_or_else(|| Error::msg("payload range overflow"))?;
        if end > buf.len() {
            return Err(Error::binary(
                loc.offset,
                format!(
                    "range {start}..{end} exceeds stream {} ({} bytes)",
                    loc.stream,
                    buf.len()
                ),
            ));
        }
        patch(&mut buf[start..end])
    }

    /// Default output path for [`Document::write`] (`<stem>.written.cdr`).
    pub fn default_write_destination(source: impl AsRef<Path>) -> PathBuf {
        let source = source.as_ref();
        let parent = source.parent().unwrap_or_else(|| Path::new("."));
        let stem = source
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("document");
        parent.join(format!("{stem}.written.cdr"))
    }

    /// Core / app version string when available.
    pub fn version(&self) -> Option<&str> {
        self.metadata
            .as_ref()
            .and_then(|m| m.app_version.as_deref().or(m.core_version.as_deref()))
    }

    /// The per-generation format adapter for this document, derived from
    /// `cdr:CoreVersion` (falls back to the modern layout when unknown).
    ///
    /// # Examples
    ///
    /// ```
    /// use cdr_version::FileGeneration;
    /// # fn f(doc: &cdr_model::Document) {
    /// let gen = doc.generation();
    /// let _ = gen.as_str();
    /// let adapter = doc.adapter();
    /// let _ = adapter.riff_entry_path();
    /// # }
    /// ```
    pub fn generation(&self) -> FileGeneration {
        self.core_version_u32()
            .map(FileGeneration::from_core_version)
            .unwrap_or(FileGeneration::Modern)
    }

    /// Boxed [`VersionAdapter`] for this document's generation.
    pub fn adapter(&self) -> Box<dyn VersionAdapter> {
        self.core_version_u32()
            .map(cdr_version::adapter_for_core_version)
            .unwrap_or_else(|| Box::new(cdr_version::UnknownAdapter))
    }

    /// `cdr:CoreVersion` parsed as `u32`, if present.
    pub fn core_version_u32(&self) -> Option<u32> {
        self.metadata
            .as_ref()
            .and_then(|m| m.core_version.as_deref())
            .and_then(|s| s.parse().ok())
    }

    /// Iterate pages.
    pub fn pages(&self) -> &[Page] {
        &self.pages
    }

    /// Short human summary.
    pub fn summary(&self) -> String {
        let pages = self
            .metadata
            .as_ref()
            .and_then(|m| m.num_pages)
            .unwrap_or(self.pages.len() as u32);
        let layers = self
            .metadata
            .as_ref()
            .and_then(|m| m.num_layers)
            .unwrap_or_else(|| self.pages.iter().map(|p| p.layers.len() as u32).sum());
        let version = self.version().unwrap_or("unknown");
        format!(
            "{}  version={}  pages={}  layers={}  resources={}  riff_files={}",
            self.path,
            version,
            pages,
            layers,
            self.resources.len(),
            self.riff_summaries.len()
        )
    }

    /// Render a structural tree (pages / layers / resources).
    pub fn render_tree(&self) -> String {
        let mut lines = Vec::new();
        lines.push(format!(
            "Document  ({})",
            self.path.file_name().unwrap_or("?")
        ));
        if let Some(meta) = &self.metadata {
            if let Some(v) = meta.app_version.as_ref().or(meta.core_version.as_ref()) {
                lines.push(format!("├── version: {v}"));
            }
            if let Some(size) = &meta.page_size_name {
                lines.push(format!("├── page size: {size}"));
            }
        }
        lines.push("├── Pages".to_owned());
        for (pi, page) in self.pages.iter().enumerate() {
            let last_page = pi + 1 == self.pages.len();
            let branch = if last_page { "└──" } else { "├──" };
            let name = page
                .name
                .clone()
                .unwrap_or_else(|| format!("Page{}", page.index.unwrap_or(pi as u32 + 1)));
            lines.push(format!("│   {branch} {name}"));
            for (li, layer) in page.layers.iter().enumerate() {
                let last_layer = li + 1 == page.layers.len();
                let lbranch = if last_layer { "└──" } else { "├──" };
                let lname = layer
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("Layer{}", li + 1));
                let objs = layer.objects.len();
                lines.push(format!("│   │   {lbranch} {lname}  (objects: {objs})"));
                for (oi, obj) in layer.objects.iter().enumerate() {
                    let last_obj = oi + 1 == layer.objects.len();
                    let obranch = if last_obj { "└──" } else { "├──" };
                    let oname = obj.name.clone().unwrap_or_else(|| format!("{:?}", obj.kind));
                    let kids = if obj.children.is_empty() {
                        String::new()
                    } else {
                        format!("  children={}", obj.children.len())
                    };
                    lines.push(format!(
                        "│   │   │   {obranch} {:?} {oname}{kids}",
                        obj.kind
                    ));
                    for (ci, child) in obj.children.iter().enumerate() {
                        let last_c = ci + 1 == obj.children.len();
                        let cbranch = if last_c { "└──" } else { "├──" };
                        let cname = child
                            .name
                            .clone()
                            .unwrap_or_else(|| format!("{:?}", child.kind));
                        lines.push(format!(
                            "│   │   │   │   {cbranch} {:?} {cname}",
                            child.kind
                        ));
                    }
                }
            }
        }
        lines.push("└── Resources".to_owned());
        for (i, res) in self.resources.iter().enumerate() {
            let last = i + 1 == self.resources.len();
            let branch = if last { "└──" } else { "├──" };
            let label = res
                .path
                .as_deref()
                .or(res.name.as_deref())
                .unwrap_or("resource");
            lines.push(format!("    {branch} {:?}  {label}", res.kind));
        }
        lines.join("\n")
    }
}

fn build_pages(
    metadata: &Option<DocumentMetadata>,
    container: &Option<ContainerInfo>,
    archive: &Archive,
) -> Vec<Page> {
    let mut pages = Vec::new();

    // Prefer container-declared page previews to discover page indices.
    if let Some(container) = container {
        for rf in container
            .rootfiles
            .iter()
            .filter(|r| r.file_kind.as_deref() == Some("page"))
        {
            let index = rf.index.unwrap_or((pages.len() as u32) + 1);
            let data_path = format!("content/data/page{index}.dat");
            let data_path = if archive.contains(&data_path) {
                Some(data_path)
            } else {
                None
            };
            pages.push(Page {
                id: PageId::new(index as u64),
                index: Some(index),
                name: rf.caption.clone().or_else(|| Some(format!("Page {index}"))),
                size: page_size_from_metadata(metadata),
                layers: default_layers(metadata),
                spreads: Vec::new(),
                data_path,
                preview_path: Some(rf.full_path.clone()),
                unknown: Vec::new(),
            });
        }
    }

    // Fallback: discover page*.dat files.
    if pages.is_empty() {
        let mut page_dats: Vec<_> = archive
            .entries()
            .iter()
            .filter(|e| {
                let name = e.file_name().to_ascii_lowercase();
                name.starts_with("page") && name.ends_with(".dat")
            })
            .cloned()
            .collect();
        page_dats.sort_by(|a, b| a.path.cmp(&b.path));
        for (i, entry) in page_dats.into_iter().enumerate() {
            let index = (i as u32) + 1;
            pages.push(Page {
                id: PageId::new(index as u64),
                index: Some(index),
                name: Some(format!("Page {index}")),
                size: page_size_from_metadata(metadata),
                layers: default_layers(metadata),
                spreads: Vec::new(),
                data_path: Some(entry.path),
                preview_path: None,
                unknown: Vec::new(),
            });
        }
    }

    // Still empty: synthesize a single page from metadata counts.
    if pages.is_empty() {
        pages.push(Page {
            id: PageId::new(1),
            index: Some(1),
            name: Some("Page 1".into()),
            size: page_size_from_metadata(metadata),
            layers: default_layers(metadata),
            spreads: Vec::new(),
            data_path: None,
            preview_path: None,
            unknown: Vec::new(),
        });
    }

    pages
}

fn default_layers(metadata: &Option<DocumentMetadata>) -> Vec<Layer> {
    let count = metadata
        .as_ref()
        .and_then(|m| m.num_layers)
        .unwrap_or(1)
        .max(1);
    (0..count)
        .map(|i| Layer {
            id: LayerId::new((i + 1) as u64),
            name: Some(format!("Layer {}", i + 1)),
            visible: Some(true),
            locked: Some(false),
            objects: Vec::new(),
            unknown: Vec::new(),
        })
        .collect()
}

fn page_size_from_metadata(metadata: &Option<DocumentMetadata>) -> Option<BoundingBox> {
    let meta = metadata.as_ref()?;
    let width = meta.page_width? as f64;
    let height = meta.page_height? as f64;
    Some(BoundingBox {
        x: 0.0,
        y: 0.0,
        width,
        height,
    })
}

fn build_resources(archive: &Archive) -> Vec<Resource> {
    let mut resources = Vec::new();
    let mut next_id = 1u64;

    for entry in archive.entries() {
        let kind = classify_resource(&entry.path);
        if matches!(kind, ResourceKind::Other) && !entry.path.starts_with("embed/") {
            continue;
        }
        resources.push(Resource {
            id: ResourceId::new(next_id),
            kind,
            path: Some(entry.path.clone()),
            name: Some(entry.file_name().to_owned()),
            size: Some(entry.size),
            unknown: Vec::new(),
        });
        next_id += 1;
    }

    // Always include styles if present even if classifier missed it.
    if archive.contains("styles/document.cdss")
        && !resources
            .iter()
            .any(|r| r.path.as_deref() == Some("styles/document.cdss"))
    {
        resources.push(Resource {
            id: ResourceId::new(next_id),
            kind: ResourceKind::Style,
            path: Some("styles/document.cdss".into()),
            name: Some("document.cdss".into()),
            size: archive
                .entries()
                .iter()
                .find(|e| e.path == "styles/document.cdss")
                .map(|e| e.size),
            unknown: Vec::new(),
        });
    }

    resources
}

fn classify_resource(path: &str) -> ResourceKind {
    let lower = path.to_ascii_lowercase();
    if lower.starts_with("embed/") {
        ResourceKind::Embedded
    } else if lower.contains("bitmap") || lower.ends_with(".png") || lower.ends_with(".jpg") {
        ResourceKind::Bitmap
    } else if lower.starts_with("font/") {
        ResourceKind::Font
    } else if lower.starts_with("color/") {
        ResourceKind::ColorProfile
    } else if lower.starts_with("styles/") || lower.ends_with(".cdss") {
        ResourceKind::Style
    } else {
        ResourceKind::Other
    }
}

impl Document {
    /// Count drawable objects across all pages (including group children).
    pub fn object_count(&self) -> usize {
        fn count(objects: &[Object]) -> usize {
            objects.iter().map(|o| 1 + count(&o.children)).sum()
        }
        self.pages
            .iter()
            .flat_map(|p| p.layers.iter())
            .map(|l| count(&l.objects))
            .sum()
    }
}

fn find_object_in(objects: &[Object], id: ObjectId) -> Option<&Object> {
    for obj in objects {
        if obj.id == id {
            return Some(obj);
        }
        if let Some(found) = find_object_in(&obj.children, id) {
            return Some(found);
        }
    }
    None
}

fn find_object_in_mut(objects: &mut [Object], id: ObjectId) -> Option<&mut Object> {
    for obj in objects {
        if obj.id == id {
            return Some(obj);
        }
        if let Some(found) = find_object_in_mut(&mut obj.children, id) {
            return Some(found);
        }
    }
    None
}
