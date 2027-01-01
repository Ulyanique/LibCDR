//! `cdr` — inspect, unpack and export CorelDRAW documents.

use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use camino::Utf8PathBuf;
use cdr_container::{
    Archive, EntryKind, PackOptions, UnpackOptions, default_rewrite_destination, detect_entry_kind,
    pack_directory, rewrite_archive,
};
use cdr_dat::{
    DecodedPayload, FillColor, HexDumpOptions, LodaGeometry, LodaObjectKind, RiffFile,
    StreamBuffers, decode_indirected_chunks, hex_dump, parse_data_file_list,
};
use cdr_diff::diff_files;
use cdr_export_json::{archive_info_to_json, archive_tree_to_json, document_to_json, write_json};
use cdr_export_svg::{SvgExportOptions, document_to_svg};
use cdr_model::Document;
use cdr_preview::{extract_all, write_all, write_thumbnail};
use cdr_research::events_for_buffer;
use clap::{Parser, Subcommand};
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "cdr",
    version,
    about = "Modern Rust toolkit for CorelDRAW documents",
    long_about = "Inspect, unpack and analyze CorelDRAW (*.cdr) ZIP/ZCF documents.\n\
For reverse-engineering lab commands, see `cdr-lab`."
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Show exhaustive document / archive information.
    Info {
        /// Path to a `.cdr` file.
        file: PathBuf,
        /// Emit JSON instead of text.
        #[arg(long)]
        json: bool,
    },
    /// Print the archive entry tree (and document tree).
    Tree {
        /// Path to a `.cdr` file.
        file: PathBuf,
        /// Export archive tree as JSON.
        #[arg(long)]
        json: bool,
        /// Write JSON/text to this path instead of stdout.
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Unpack the ZIP/ZCF container preserving internal structure.
    Unpack {
        /// Path to a `.cdr` file.
        file: PathBuf,
        /// Destination directory (default: `<file>.unpacked`).
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Rewrite a `.cdr` ZIP (payload round-trip; foundation for future edit/write).
    Rewrite {
        /// Source `.cdr` file.
        file: PathBuf,
        /// Output path (default: `<file>.rewritten.cdr`).
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Open Document Graph then write a `.cdr` (lossless container today).
    Write {
        /// Source `.cdr` file.
        file: PathBuf,
        /// Output path (default: `<file>.written.cdr`).
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Translate an object's `trfd` (mm) and write a patched `.cdr`.
    Translate {
        /// Source `.cdr` file.
        file: PathBuf,
        /// Object id (`ObjectId` from Document Graph; default: first shape/text).
        #[arg(long)]
        object: Option<u64>,
        /// Delta X in millimetres.
        #[arg(long, default_value_t = 0.0)]
        dx: f64,
        /// Delta Y in millimetres.
        #[arg(long, default_value_t = 0.0)]
        dy: f64,
        /// Output path (default: `<file>.translated.cdr`).
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Pack an unpacked directory tree into a `.cdr` ZIP/ZCF archive.
    Pack {
        /// Directory containing `mimetype` and archive entries.
        dir: PathBuf,
        /// Output `.cdr` path.
        #[arg(short, long)]
        out: PathBuf,
    },
    /// Dump archive info as JSON (or Document Graph with `--document`).
    Dump {
        /// Path to a `.cdr` file.
        file: PathBuf,
        /// Export Document Graph instead of raw archive info.
        #[arg(long)]
        document: bool,
        /// Write JSON to this path instead of stdout.
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Inspect any container entry or standalone file (type, metadata, hex).
    Inspect {
        /// Path to a file, or `file.cdr:entry/path`.
        target: String,
        /// Max hex bytes to print.
        #[arg(long, default_value_t = 256)]
        hex_bytes: usize,
        /// Also emit research event log (for page*.dat RE).
        #[arg(long)]
        events: bool,
    },
    /// Extract preview / thumbnail images.
    Preview {
        /// Path to a `.cdr` file.
        file: PathBuf,
        /// Output path for the primary thumbnail, or directory with `--all`.
        #[arg(short, long)]
        out: Option<PathBuf>,
        /// List all previews instead of writing.
        #[arg(long)]
        list: bool,
        /// Extract every preview into an output directory.
        #[arg(long)]
        all: bool,
    },
    /// Export Document Graph JSON.
    #[command(name = "export-json")]
    ExportJson {
        /// Path to a `.cdr` file.
        file: PathBuf,
        /// Output path (default: stdout).
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Export a preview SVG from the Document Graph.
    #[command(name = "export-svg")]
    ExportSvg {
        /// Path to a `.cdr` file.
        file: PathBuf,
        /// Output `.svg` path (default: `<file>.preview.svg`).
        #[arg(short, long)]
        out: Option<PathBuf>,
        /// 1-based page index to export (`pageN.dat`). Omit to export all pages.
        #[arg(long)]
        page: Option<u32>,
    },
    /// Compare two `.cdr` archives.
    Diff {
        /// Left file.
        left: PathBuf,
        /// Right file.
        right: PathBuf,
    },
    /// Hex-dump a file or archive entry.
    Hex {
        /// Path to a file, or `archive.cdr:entry/path`.
        target: String,
        /// Max bytes.
        #[arg(long, default_value_t = 512)]
        max: usize,
        /// Base offset to display.
        #[arg(long, default_value_t = 0)]
        offset: u64,
    },
    /// Print archive / RIFF statistics.
    Stats {
        /// Path to a `.cdr` file.
        file: PathBuf,
    },
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Info { file, json } => cmd_info(file, json),
        Commands::Tree { file, json, out } => cmd_tree(file, json, out),
        Commands::Unpack { file, out } => cmd_unpack(file, out),
        Commands::Rewrite { file, out } => cmd_rewrite(file, out),
        Commands::Write { file, out } => cmd_write(file, out),
        Commands::Translate {
            file,
            object,
            dx,
            dy,
            out,
        } => cmd_translate(file, object, dx, dy, out),
        Commands::Pack { dir, out } => cmd_pack(dir, out),
        Commands::Dump {
            file,
            document,
            out,
        } => cmd_dump(file, document, out),
        Commands::Inspect {
            target,
            hex_bytes,
            events,
        } => cmd_inspect(target, hex_bytes, events),
        Commands::Preview {
            file,
            out,
            list,
            all,
        } => cmd_preview(file, out, list, all),
        Commands::ExportJson { file, out } => cmd_export_json(file, out),
        Commands::ExportSvg { file, out, page } => cmd_export_svg(file, out, page),
        Commands::Diff { left, right } => cmd_diff(left, right),
        Commands::Hex {
            target,
            max,
            offset,
        } => cmd_hex(target, max, offset),
        Commands::Stats { file } => cmd_stats(file),
    }
}

fn cmd_info(file: PathBuf, json: bool) -> Result<()> {
    let mut archive = Archive::open(&file)?;
    let _ = archive.classify_deep(64)?;
    let info = archive.info();
    let doc = Document::from_archive(&mut archive, &Default::default())?;

    if json {
        let payload = serde_json::json!({
            "archive": info,
            "document_summary": doc.summary(),
            "version": doc.version(),
            "metadata": doc.metadata,
            "container": doc.container,
            "color": doc.color,
            "pages": doc.pages.iter().map(|p| serde_json::json!({
                "index": p.index,
                "name": p.name,
                "data_path": p.data_path,
                "preview_path": p.preview_path,
                "layers": p.layers.len(),
                "spreads": p.spreads.len(),
            })).collect::<Vec<_>>(),
            "resources": doc.resources,
            "riff_summaries": doc.riff_summaries,
            "entries": archive.entries(),
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }

    println!("=== Archive ===");
    println!("file:            {}", info.path);
    println!("mimetype:        {}", info.mimetype);
    println!("entries:         {}", info.entry_count);
    println!(
        "size:            {} uncompressed / {} compressed",
        info.total_uncompressed, info.total_compressed
    );
    println!("dat files:       {}", info.dat_files);
    println!("xml files:       {}", info.xml_files);
    println!("preview files:   {}", info.preview_files);
    println!("has root.dat:    {}", info.has_root_dat);
    println!("has metadata:    {}", info.has_metadata);
    println!("has thumbnail:   {}", info.has_thumbnail);
    println!("entry kinds:");
    for (kind, count) in &info.kind_counts {
        println!("  {kind:16} {count}");
    }

    println!();
    println!("=== Document ===");
    if let Some(meta) = &doc.metadata {
        println!(
            "product:         {}",
            meta.product_name.as_deref().unwrap_or("—")
        );
        println!(
            "core version:    {}",
            meta.core_version.as_deref().unwrap_or("—")
        );
        println!(
            "app version:     {}",
            meta.app_version.as_deref().unwrap_or("—")
        );
        println!(
            "build:           {}",
            meta.build_number.as_deref().unwrap_or("—")
        );
        println!(
            "document id:     {}",
            meta.document_id.as_deref().unwrap_or("—")
        );
        println!(
            "creator:         {}",
            meta.creator.as_deref().unwrap_or("—")
        );
        println!(
            "created:         {}",
            meta.create_date.as_deref().unwrap_or("—")
        );
        println!(
            "modified:        {}",
            meta.modify_date.as_deref().unwrap_or("—")
        );
        println!(
            "pages:           {}",
            meta.num_pages
                .map(|n| n.to_string())
                .unwrap_or_else(|| doc.pages.len().to_string())
        );
        println!(
            "layers:          {}",
            meta.num_layers
                .map(|n| n.to_string())
                .unwrap_or_else(|| "—".into())
        );
        println!(
            "page size:       {}",
            meta.page_size_name.as_deref().unwrap_or("—")
        );
        println!(
            "dimensions:      {}",
            meta.page_dimensions.as_deref().unwrap_or("—")
        );
        if let (Some(w), Some(h)) = (meta.page_width, meta.page_height) {
            println!("page units:      {w} x {h}");
        }
        if let (Some(x), Some(y)) = (meta.resolution_x, meta.resolution_y) {
            println!("resolution:      {x} x {y} dpi");
        }
        if !meta.fonts_used.is_empty() {
            println!("fonts:           {}", meta.fonts_used.join(", "));
        }
        if let Some(embedded) = meta.fonts_embedded {
            println!("fonts embedded:  {embedded}");
        }
    } else {
        println!("metadata:        (missing)");
    }

    if let Some(color) = &doc.color {
        println!();
        println!("=== Color ===");
        println!(
            "model:           {}",
            color.color_model.as_deref().unwrap_or("—")
        );
        println!(
            "intent:          {}",
            color.rendering_intent.as_deref().unwrap_or("—")
        );
        println!("has RGB:         {:?}", color.has_rgb_objects);
        println!("has CMYK:        {:?}", color.has_cmyk_objects);
    }

    if let Some(container) = &doc.container {
        println!();
        println!("=== Container rootfiles ===");
        for rf in &container.rootfiles {
            println!(
                "  {}  kind={:?}  media={:?}  index={:?}",
                rf.full_path, rf.file_kind, rf.media_type, rf.index
            );
        }
    }

    println!();
    println!("=== Pages ===");
    for page in &doc.pages {
        println!(
            "  #{}  {}  data={:?}  preview={:?}  layers={}  spreads={}",
            page.index.unwrap_or(0),
            page.name.as_deref().unwrap_or("Page"),
            page.data_path,
            page.preview_path,
            page.layers.len(),
            page.spreads.len()
        );
    }

    println!();
    println!("=== Resources ({}) ===", doc.resources.len());
    for res in &doc.resources {
        println!(
            "  {:?}  {}  size={:?}",
            res.kind,
            res.path.as_deref().unwrap_or("?"),
            res.size
        );
    }

    println!();
    println!("=== RIFF summaries ({}) ===", doc.riff_summaries.len());
    for summary in &doc.riff_summaries {
        println!(
            "  {}  form={:?}  chunks={}  top_level={}",
            summary.path, summary.form_type, summary.chunk_count, summary.top_level_children
        );
    }

    Ok(())
}

fn cmd_tree(file: PathBuf, json: bool, out: Option<PathBuf>) -> Result<()> {
    let mut archive = Archive::open(&file)?;
    let _ = archive.classify_deep(64)?;

    if json {
        let json = archive_tree_to_json(&archive)?;
        if let Some(path) = out {
            write_json(&path, &json)?;
            println!("wrote {}", path.display());
        } else {
            println!("{json}");
        }
        return Ok(());
    }

    let mut text = String::new();
    text.push_str(&archive.tree().render());
    text.push_str("\n\n");
    let doc = Document::from_archive(&mut archive, &Default::default())?;
    text.push_str(&doc.render_tree());
    text.push('\n');

    if let Some(path) = out {
        fs::write(&path, &text)?;
        println!("wrote {}", path.display());
    } else {
        print!("{text}");
    }
    Ok(())
}

fn cmd_write(file: PathBuf, out: Option<PathBuf>) -> Result<()> {
    let destination = out.unwrap_or_else(|| Document::default_write_destination(&file));
    let doc = Document::open(&file).with_context(|| format!("open {}", file.display()))?;
    let report = doc
        .write(&destination)
        .with_context(|| format!("write {}", destination.display()))?;
    let via = if doc.write_context().is_some() {
        "retained ZIP payloads"
    } else {
        "source path rewrite"
    };
    println!(
        "wrote {} (entries={}, mimetype_first={}, via {via})",
        report.output, report.entries_written, report.mimetype_first
    );
    println!(
        "note: lossless container stage; typed DAT/RIFF rebuild from Graph fields is not yet enabled"
    );
    Ok(())
}

fn cmd_translate(
    file: PathBuf,
    object: Option<u64>,
    dx: f64,
    dy: f64,
    out: Option<PathBuf>,
) -> Result<()> {
    use cdr_model::{ObjectId, ObjectKind};

    let destination = out.unwrap_or_else(|| {
        let parent = file.parent().unwrap_or_else(|| std::path::Path::new("."));
        let stem = file
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("document");
        parent.join(format!("{stem}.translated.cdr"))
    });

    let mut doc = Document::open(&file).with_context(|| format!("open {}", file.display()))?;
    let id = if let Some(raw) = object {
        ObjectId::new(raw)
    } else {
        doc.pages
            .iter()
            .flat_map(|p| p.layers.iter())
            .flat_map(|l| l.objects.iter())
            .find(|o| {
                matches!(
                    o.kind,
                    ObjectKind::Shape | ObjectKind::Text | ObjectKind::Curve
                ) && o.trfd_ref.is_some()
            })
            .map(|o| o.id)
            .context("no shape/text object with trfd_ref; pass --object <id>")?
    };

    doc.translate_object_mm(id, dx, dy)
        .with_context(|| format!("translate object {id}"))?;
    let report = doc
        .write(&destination)
        .with_context(|| format!("write {}", destination.display()))?;
    println!(
        "translated object {} by ({dx}, {dy}) mm → {} (entries={})",
        id.get(),
        report.output,
        report.entries_written
    );
    Ok(())
}

fn cmd_rewrite(file: PathBuf, out: Option<PathBuf>) -> Result<()> {
    let destination = out.unwrap_or_else(|| default_rewrite_destination(&file));
    let report = rewrite_archive(&file, &destination)
        .with_context(|| format!("rewrite {}", file.display()))?;
    println!(
        "wrote {}  ({} entries, mimetype stored+first)",
        report.output, report.entries_written
    );
    Ok(())
}

fn cmd_pack(dir: PathBuf, out: PathBuf) -> Result<()> {
    let report = pack_directory(&dir, &out, &PackOptions::default())
        .with_context(|| format!("pack {}", dir.display()))?;
    println!(
        "wrote {}  ({} entries)",
        report.output, report.entries_written
    );
    Ok(())
}

fn cmd_unpack(file: PathBuf, out: Option<PathBuf>) -> Result<()> {
    let mut archive = Archive::open(&file)?;
    let destination = match out {
        Some(p) => p,
        None => {
            let stem = file.file_stem().and_then(|s| s.to_str()).unwrap_or("cdr");
            file.parent()
                .unwrap_or_else(|| std::path::Path::new("."))
                .join(format!("{stem}.unpacked"))
        }
    };
    let count = archive.unpack(&destination, &UnpackOptions::default())?;
    println!("unpacked {count} files → {}", destination.display());
    println!("structure preserved under destination root");
    Ok(())
}

fn cmd_dump(file: PathBuf, document: bool, out: Option<PathBuf>) -> Result<()> {
    let mut archive = Archive::open(&file)?;
    let _ = archive.classify_deep(64)?;
    let json = if document {
        let doc = Document::from_archive(&mut archive, &Default::default())?;
        document_to_json(&doc)?
    } else {
        archive_info_to_json(&archive)?
    };
    if let Some(path) = out {
        write_json(&path, &json)?;
        println!("wrote {}", path.display());
    } else {
        println!("{json}");
    }
    Ok(())
}

fn cmd_inspect(target: String, hex_bytes: usize, events: bool) -> Result<()> {
    let (label, bytes, entry_path) = read_target_detailed(&target)?;
    let kind = detect_entry_kind(entry_path.as_deref().unwrap_or(&label), Some(&bytes), false);

    println!("=== Inspect ===");
    println!("target:     {label}");
    println!("size:       {} bytes", bytes.len());
    println!("kind:       {kind}");
    if let Some(path) = &entry_path {
        println!("entry:      {path}");
    }

    match kind {
        EntryKind::RiffDat => match RiffFile::parse_named(&bytes, Some(label.clone())) {
            Ok(riff) => {
                println!("RIFF form:  {:?}", riff.root.form_type);
                println!("chunks:     {}", riff.root.node_count());
                println!();
                println!("{}", riff.tree());
                println!();
                println!("chunk histogram:");
                for (id, count) in riff.id_histogram().into_iter().take(40) {
                    println!("  {id}: {count}");
                }
                let file_list = load_data_file_list(&target);
                let inds = if let Some(list) = file_list.as_ref() {
                    riff.indirections_with_list(&bytes, list).ok()
                } else {
                    riff.indirections(&bytes).ok()
                };
                if let Some(inds) = inds {
                    if let Some(list) = file_list.as_ref() {
                        println!();
                        println!("dataFileList: {list:?}");
                    }
                    println!();
                    println!("indirections (size-16 leaves): {}", inds.len());
                    for ind in inds.iter().take(40) {
                        println!(
                            "  @0x{:08X}  {:<4}  {}  target={:?}  [{}]",
                            ind.chunk_offset,
                            ind.chunk_id,
                            ind.record.summary(),
                            ind.target,
                            ind.confidence
                        );
                    }
                    if inds.len() > 40 {
                        println!("  … {} more", inds.len() - 40);
                    }

                    if let Some(decoded) = try_decode_root_payloads(&target, &inds) {
                        print_decoded_payloads(&decoded);
                    }
                }
            }
            Err(err) => println!("RIFF parse error: {err}"),
        },
        EntryKind::Xml | EntryKind::MimeType | EntryKind::Text => {
            let text = String::from_utf8_lossy(&bytes);
            let preview: String = text.chars().take(2000).collect();
            println!();
            println!("--- text preview ---");
            println!("{preview}");
            if text.chars().count() > 2000 {
                println!("…");
            }
        }
        EntryKind::Png => {
            println!("PNG signature: OK");
            if bytes.len() >= 24 {
                // IHDR width/height at bytes 16..24 big-endian after 8-byte sig + 8-byte chunk hdr
                let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
                let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
                println!("IHDR size:   {w} x {h}");
            }
        }
        EntryKind::BinaryDat => {
            println!("binary DAT:  not RIFF (payload stream — decoding deferred)");
            println!(
                "header:      {}",
                hex_preview(&bytes[..bytes.len().min(16)])
            );
        }
        other => {
            println!("notes:       classified as {other}");
        }
    }

    if events || matches!(kind, EntryKind::BinaryDat | EntryKind::RiffDat) {
        println!();
        let log = events_for_buffer(&label, &bytes);
        println!("{}", log.render());
    }

    println!();
    println!("--- hex ---");
    println!(
        "{}",
        hex_dump(
            &bytes,
            &HexDumpOptions {
                width: 16,
                base_offset: 0,
                max_bytes: Some(hex_bytes),
            }
        )
    );
    Ok(())
}

fn cmd_preview(file: PathBuf, out: Option<PathBuf>, list: bool, all: bool) -> Result<()> {
    let mut archive = Archive::open(&file)?;
    let previews = extract_all(&mut archive)?;

    if list || (!all && out.is_none() && previews.len() > 1) {
        println!("previews: {}", previews.len());
        for preview in &previews {
            println!(
                "  {}  kind={}  size={}  page={:?}",
                preview.path, preview.kind, preview.size, preview.page_index
            );
        }
        if list {
            return Ok(());
        }
    }

    if all {
        let destination = out.unwrap_or_else(|| {
            let stem = file.file_stem().and_then(|s| s.to_str()).unwrap_or("cdr");
            file.parent()
                .unwrap_or_else(|| std::path::Path::new("."))
                .join(format!("{stem}.previews"))
        });
        // Re-open because extract_all already consumed reads; write_all reads again.
        let mut archive = Archive::open(&file)?;
        let written = write_all(&mut archive, &destination)?;
        println!(
            "wrote {} preview(s) → {}",
            written.len(),
            destination.display()
        );
        for path in written {
            println!("  {path}");
        }
        return Ok(());
    }

    let destination = out.unwrap_or_else(|| file.with_extension("preview.png"));
    let mut archive = Archive::open(&file)?;
    let size = write_thumbnail(&mut archive, &destination)?;
    println!("wrote {size} bytes → {}", destination.display());
    Ok(())
}

fn cmd_export_json(file: PathBuf, out: Option<PathBuf>) -> Result<()> {
    let doc = Document::open(&file)?;
    let json = document_to_json(&doc)?;
    if let Some(path) = out {
        write_json(&path, &json)?;
        println!("wrote {}", path.display());
    } else {
        println!("{json}");
    }
    Ok(())
}

fn cmd_export_svg(file: PathBuf, out: Option<PathBuf>, page: Option<u32>) -> Result<()> {
    let doc = Document::open(&file)?;
    let svg = document_to_svg(
        &doc,
        &SvgExportOptions {
            page_index: page,
            ..SvgExportOptions::default()
        },
    );
    let path = out.unwrap_or_else(|| {
        let mut p = file.clone();
        p.set_extension("preview.svg");
        p
    });
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(&path, svg).with_context(|| format!("write {}", path.display()))?;
    println!("wrote {}", path.display());
    Ok(())
}

fn cmd_diff(left: PathBuf, right: PathBuf) -> Result<()> {
    let diff = diff_files(&left, &right)?;
    println!("{}", diff.render());
    Ok(())
}

fn cmd_hex(target: String, max: usize, offset: u64) -> Result<()> {
    let (label, bytes, _) = read_target_detailed(&target)?;
    let start = offset as usize;
    if start > bytes.len() {
        bail!("offset {offset} past end ({})", bytes.len());
    }
    println!("target: {label}");
    println!(
        "{}",
        hex_dump(
            &bytes[start..],
            &HexDumpOptions {
                width: 16,
                base_offset: offset,
                max_bytes: Some(max),
            }
        )
    );
    Ok(())
}

fn cmd_stats(file: PathBuf) -> Result<()> {
    let mut archive = Archive::open(&file)?;
    let _ = archive.classify_deep(64)?;
    let stats = archive.statistics();
    println!("{}", serde_json::to_string_pretty(&stats)?);
    let doc = Document::from_archive(&mut archive, &Default::default())?;
    println!("riff summaries:");
    for summary in &doc.riff_summaries {
        println!(
            "  {}  form={:?}  chunks={}  top_level={}",
            summary.path, summary.form_type, summary.chunk_count, summary.top_level_children
        );
    }
    Ok(())
}

fn read_target_detailed(target: &str) -> Result<(String, Vec<u8>, Option<String>)> {
    if let Some((archive_path, entry)) = target.split_once(':')
        && archive_path.to_ascii_lowercase().ends_with(".cdr")
    {
        let mut archive =
            Archive::open(archive_path).with_context(|| format!("open archive {archive_path}"))?;
        let bytes = archive
            .read(entry)
            .with_context(|| format!("read entry {entry}"))?;
        return Ok((target.to_owned(), bytes, Some(entry.to_owned())));
    }

    let path = Utf8PathBuf::from(target);
    let bytes = fs::read(&path).with_context(|| format!("read {path}"))?;
    Ok((path.to_string(), bytes, Some(path.to_string())))
}

fn print_decoded_payloads(decoded: &[cdr_dat::DecodedIndirection]) {
    let fonts: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Font(_)))
        .collect();
    let bboxes: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::BBox(_)))
        .collect();
    let filds: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Fild(_)))
        .collect();
    let outls: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Outl(_)))
        .collect();
    let lodas: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Loda(_)))
        .collect();
    let trfds: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Trfd(_)))
        .collect();
    let stlts: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Stlt(_)))
        .collect();
    let txsms: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Txsm(_)))
        .collect();
    let spnds: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Spnd(_)))
        .collect();
    let txtjs: Vec<_> = decoded
        .iter()
        .filter(|d| matches!(d.payload, DecodedPayload::Txtj(_)))
        .collect();
    let interesting_raw: Vec<_> = decoded
        .iter()
        .filter_map(|d| match &d.payload {
            DecodedPayload::Raw {
                chunk_id, strings, ..
            } => {
                let id = chunk_id.trim();
                if id == "bmp" {
                    return None;
                }
                let clean: Vec<_> = strings
                    .iter()
                    .filter(|s| s.len() >= 4 && s.len() <= 80)
                    .take(3)
                    .cloned()
                    .collect();
                if clean.is_empty() {
                    None
                } else {
                    Some((id.to_owned(), clean, d.confidence))
                }
            }
            _ => None,
        })
        .collect();

    println!();
    println!(
        "decoded payloads: {} (fonts={} bbox={} fild={} outl={} loda={} trfd={} stlt={} txsm={} spnd={} txtj={} raw_with_strings={})",
        decoded.len(),
        fonts.len(),
        bboxes.len(),
        filds.len(),
        outls.len(),
        lodas.len(),
        trfds.len(),
        stlts.len(),
        txsms.len(),
        spnds.len(),
        txtjs.len(),
        interesting_raw.len()
    );
    for item in fonts
        .iter()
        .chain(filds.iter())
        .chain(outls.iter())
        .chain(stlts.iter())
        .chain(txsms.iter())
        .chain(spnds.iter())
        .chain(txtjs.iter())
        .chain(trfds.iter())
        .chain(lodas.iter())
        .chain(bboxes.iter())
        .take(80)
    {
        match &item.payload {
            DecodedPayload::Font(font) => {
                println!(
                    "  font  family={:?} script={:?} ps={:?}  [{}]",
                    font.family, font.script, font.postscript_name, item.confidence
                );
            }
            DecodedPayload::Fild(fild) => {
                let color = match &fild.color {
                    Some(FillColor::Cmyk { c, m, y, k }) => {
                        format!("CMYK({c},{m},{y},{k})")
                    }
                    Some(FillColor::None) => "none".into(),
                    None => "unknown".into(),
                };
                println!(
                    "  fild  id={} color={color}  [{}]",
                    fild.fill_id, item.confidence
                );
            }
            DecodedPayload::Outl(outl) => {
                let width = outl
                    .width_pt
                    .map(|w| format!("{w:.3}pt"))
                    .unwrap_or_else(|| "?".into());
                let color = match &outl.color {
                    Some(FillColor::Cmyk { c, m, y, k }) => {
                        format!(" CMYK({c},{m},{y},{k})")
                    }
                    Some(FillColor::None) => " none".into(),
                    None => String::new(),
                };
                println!(
                    "  outl  id={} width={width}{color}  [{}]",
                    outl.outline_id, item.confidence
                );
            }
            DecodedPayload::Stlt(stlt) => {
                let size = stlt
                    .font_size_pt
                    .map(|s| format!("{s:.1}pt"))
                    .unwrap_or_else(|| "?".into());
                println!("  stlt  font_size={size}  [{}]", item.confidence);
            }
            DecodedPayload::Txsm(txsm) => {
                let texts: Vec<_> = txsm.strings.iter().map(|s| s.text.as_str()).collect();
                println!("  txsm  strings={texts:?}  [{}]", item.confidence);
            }
            DecodedPayload::Spnd(spnd) => {
                println!(
                    "  spnd  value={} size={}  [{}]",
                    spnd.value, spnd.declared_size, item.confidence
                );
            }
            DecodedPayload::Txtj(txtj) => {
                println!(
                    "  txtj  header={:#x} field={} code_units={}  [{}]",
                    txtj.header,
                    txtj.field,
                    txtj.code_unit_count(),
                    item.confidence
                );
            }
            DecodedPayload::Trfd(trfd) => {
                if let Some(m) = trfd.matrix() {
                    println!(
                        "  trfd  tx={:.3}mm ty={:.3}mm rot={:.2}° sx={:.4} sy={:.4}  [{}]",
                        m.tx_mm(),
                        m.ty_mm(),
                        m.rotation_deg(),
                        m.scale_x(),
                        m.scale_y(),
                        item.confidence
                    );
                } else {
                    println!("  trfd  (no matrix)  [{}]", item.confidence);
                }
            }
            DecodedPayload::Loda(loda) => {
                let kind = match loda.object_kind {
                    LodaObjectKind::Rectangle => "rect",
                    LodaObjectKind::Ellipse => "ellipse",
                    LodaObjectKind::Path => "path",
                    LodaObjectKind::Text => "text",
                    LodaObjectKind::Unknown => "unknown",
                };
                let geom = match &loda.geometry {
                    Some(LodaGeometry::Path {
                        points,
                        closed,
                        has_bezier,
                    }) => {
                        let cmds = cdr_dat::path_commands(points);
                        let cubics = cmds
                            .iter()
                            .filter(|c| matches!(c, cdr_dat::PathCommand::CubicTo { .. }))
                            .count();
                        let pts: Vec<_> = points
                            .iter()
                            .take(4)
                            .map(|p| {
                                format!("({:.1},{:.1})", p.point.x_mm(), p.point.y_mm())
                            })
                            .collect();
                        let mut s = format!(
                            " pts={} cmds={} cubics={cubics} {}",
                            points.len(),
                            cmds.len(),
                            pts.join("→")
                        );
                        if *closed {
                            s.push_str(" closed");
                        }
                        if *has_bezier {
                            s.push_str(" bezier");
                        }
                        s
                    }
                    Some(LodaGeometry::Ellipse {
                        a,
                        b,
                        angle0,
                        angle1,
                    }) => format!(
                        " ellipse a={:.1}mm b={:.1}mm ang={}/{}°",
                        f64::from(*a) / 10_000.0,
                        f64::from(*b) / 10_000.0,
                        *angle0 / 1_000_000,
                        *angle1 / 1_000_000
                    ),
                    Some(LodaGeometry::Rectangle {
                        scale_x,
                        scale_y,
                        corner_radius,
                        point_tags,
                        ..
                    }) => {
                        let r = corner_radius
                            .map(|v| format!(" r={v:.3}"))
                            .unwrap_or_default();
                        format!(" rect sx={scale_x:.4} sy={scale_y:.4}{r} tags={point_tags}")
                    }
                    Some(LodaGeometry::Unknown { .. }) => " geom=?".into(),
                    None => String::new(),
                };
                let strings = if loda.strings.is_empty() {
                    String::new()
                } else {
                    format!(" strings={:?}", loda.strings.iter().take(2).collect::<Vec<_>>())
                };
                let outline = match &loda.outline {
                    Some(o) => {
                        let w = o
                            .width_pt
                            .map(|v| format!("{v:.2}pt"))
                            .unwrap_or_else(|| "?".into());
                        let c = match &o.color {
                            Some(FillColor::Cmyk { c, m, y, k }) => {
                                format!(" cmyk={c},{m},{y},{k}")
                            }
                            _ => String::new(),
                        };
                        format!(" outline={w}{c}")
                    }
                    None => String::new(),
                };
                println!(
                    "  loda  kind={kind}{geom}{outline}{strings}  [{}]",
                    item.confidence
                );
            }
            DecodedPayload::BBox(bbox) => {
                println!(
                    "  bbox  ({}, {}) - ({}, {})  {:.1}×{:.1}mm  [{}]",
                    bbox.x1,
                    bbox.y1,
                    bbox.x2,
                    bbox.y2,
                    bbox.width_mm(),
                    bbox.height_mm(),
                    item.confidence
                );
            }
            DecodedPayload::Raw { .. } => {}
        }
    }
    for (id, strings, conf) in interesting_raw.iter().take(12) {
        println!("  raw:{id}  strings={strings:?}  [{conf}]");
    }
}

fn load_data_file_list(target: &str) -> Option<Vec<String>> {
    let (archive_path, _) = target.split_once(':')?;
    if !archive_path.to_ascii_lowercase().ends_with(".cdr") {
        return None;
    }
    let mut archive = Archive::open(archive_path).ok()?;
    let text = archive.read("content/dataFileList.dat").ok()?;
    Some(parse_data_file_list(&String::from_utf8_lossy(&text)))
}

fn try_decode_root_payloads(
    target: &str,
    inds: &[cdr_dat::IndirectedChunk],
) -> Option<Vec<cdr_dat::DecodedIndirection>> {
    let (archive_path, entry) = target.split_once(':')?;
    if !archive_path.to_ascii_lowercase().ends_with(".cdr") {
        return None;
    }
    let entry_norm = entry.replace('\\', "/");
    if !entry_norm.ends_with("root.dat") {
        return None;
    }

    let mut archive = Archive::open(archive_path).ok()?;
    let list_bytes = archive.read("content/dataFileList.dat").ok()?;
    let list = parse_data_file_list(&String::from_utf8_lossy(&list_bytes));
    let mut files = std::collections::BTreeMap::new();
    let mut owned: Vec<(String, Vec<u8>)> = Vec::new();
    for basename in &list {
        let path = format!("content/data/{basename}");
        if let Ok(bytes) = archive.read(&path) {
            owned.push((basename.clone(), bytes));
        }
    }
    for (basename, bytes) in &owned {
        files.insert(basename.clone(), bytes.as_slice());
    }
    let streams = StreamBuffers::from_data_files(&list, &files);
    let decoded = decode_indirected_chunks(inds, &streams);
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn hex_preview(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(" ")
}
