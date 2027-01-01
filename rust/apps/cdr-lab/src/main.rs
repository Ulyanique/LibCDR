//! `cdr-lab` — reverse-engineering laboratory for CorelDRAW.

use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result};
use cdr_container::Archive;
use cdr_dat::{
    DetectionKind, HexDumpOptions, analyze_entropy, detect_floats, detect_matrices, detect_offsets,
    detect_strings, hex_dump, render_sparkline,
};
use cdr_diff::diff_files;
use cdr_research::{ScanOptions, learn_directory, scan_bytes, scan_dat_file};
use clap::{Parser, Subcommand};
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(
    name = "cdr-lab",
    version,
    about = "Reverse-engineering lab for CorelDRAW documents"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Full heuristic scan of a `.dat` / binary file (or `file.cdr:entry`).
    Scan {
        target: String,
        #[arg(long)]
        json: bool,
    },
    /// Compare two CDR archives.
    Compare {
        left: PathBuf,
        right: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Shannon entropy analysis.
    Entropy {
        target: String,
        #[arg(long, default_value_t = 256)]
        window: usize,
        #[arg(long, default_value_t = 128)]
        step: usize,
    },
    /// Byte histogram.
    Histogram { target: String },
    /// Detect plausible float runs.
    Floats { target: String },
    /// Detect candidate matrices.
    Matrices { target: String },
    /// Extract ASCII / UTF-16 strings.
    Strings {
        target: String,
        #[arg(long, default_value_t = 4)]
        min: usize,
    },
    /// Detect candidate u32 offsets.
    Offsets { target: String },
    /// Print RIFF / detection graph summary.
    Graph { target: String },
    /// Guess structure (alias of scan with concise output).
    Guess { target: String },
    /// Learn patterns across a directory of `.cdr` samples.
    Learn {
        /// Directory containing `.cdr` files.
        samples: PathBuf,
        /// Optional path to write generated FORMAT notes Markdown.
        #[arg(long)]
        write_notes: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Emit a JSON research report for a target.
    Report {
        target: String,
        #[arg(short, long)]
        out: Option<PathBuf>,
    },
    /// Hex dump helper.
    Hex {
        target: String,
        #[arg(long, default_value_t = 512)]
        max: usize,
    },
    /// Chunk statistics for a RIFF `.dat`.
    Chunks { target: String },
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Scan { target, json } => {
            let report = scan_target(&target)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("{}", report.render());
            }
            Ok(())
        }
        Commands::Compare { left, right, json } => {
            let diff = diff_files(&left, &right)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&diff)?);
            } else {
                println!("{}", diff.render());
            }
            Ok(())
        }
        Commands::Entropy {
            target,
            window,
            step,
        } => {
            let (_, data) = read_target(&target)?;
            let report = analyze_entropy(&data, window, step);
            println!("{}", render_sparkline(&report));
            for w in report.windows.iter().take(32) {
                println!("  @0x{:08X}  len={}  H={:.3}", w.offset, w.len, w.entropy);
            }
            Ok(())
        }
        Commands::Histogram { target } => {
            let (_, data) = read_target(&target)?;
            let mut counts = [0u64; 256];
            for &b in &data {
                counts[b as usize] += 1;
            }
            let mut ranked: Vec<_> = counts.iter().enumerate().filter(|(_, c)| **c > 0).collect();
            ranked.sort_by(|a, b| b.1.cmp(a.1));
            for (byte, count) in ranked.into_iter().take(32) {
                println!("  0x{byte:02X}  {count}");
            }
            Ok(())
        }
        Commands::Floats { target } => {
            let (_, data) = read_target(&target)?;
            for det in detect_floats(&data, 3).into_iter().take(80) {
                println!(
                    "@0x{:08X}  {}  [{}]",
                    det.offset, det.summary, det.confidence
                );
            }
            Ok(())
        }
        Commands::Matrices { target } => {
            let (_, data) = read_target(&target)?;
            for det in detect_matrices(&data).into_iter().take(80) {
                println!(
                    "@0x{:08X}  {}  [{}]",
                    det.offset, det.summary, det.confidence
                );
            }
            Ok(())
        }
        Commands::Strings { target, min } => {
            let (_, data) = read_target(&target)?;
            for det in detect_strings(&data, min) {
                if matches!(
                    det.kind,
                    DetectionKind::AsciiString | DetectionKind::Utf16LeString
                ) {
                    println!("@0x{:08X}  {:?}  {}", det.offset, det.kind, det.summary);
                }
            }
            Ok(())
        }
        Commands::Offsets { target } => {
            let (_, data) = read_target(&target)?;
            for det in detect_offsets(&data).into_iter().take(100) {
                println!("@0x{:08X}  {}", det.offset, det.summary);
            }
            Ok(())
        }
        Commands::Graph { target } => {
            let report = scan_target(&target)?;
            if let Some(tree) = report.riff_tree {
                println!("{tree}");
            } else {
                println!("(no RIFF tree)");
            }
            println!("detections: {}", report.detections.len());
            for (kind, count) in report.detection_counts {
                println!("  {kind}: {count}");
            }
            Ok(())
        }
        Commands::Guess { target } => {
            let report = scan_target(&target)?;
            println!("source:   {}", report.source);
            println!("size:     {}", report.len);
            println!("entropy:  {:.3}", report.entropy);
            println!("riff:     {} {:?}", report.is_riff, report.riff_form);
            println!("guesses:");
            for det in report.detections.iter().take(25) {
                println!(
                    "  - {:?} @0x{:08X}: {} ({})",
                    det.kind, det.offset, det.summary, det.confidence
                );
            }
            Ok(())
        }
        Commands::Learn {
            samples,
            write_notes,
            json,
        } => {
            let report = learn_directory(&samples)?;
            if let Some(path) = write_notes {
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::write(&path, &report.format_notes_markdown)?;
                eprintln!("wrote notes → {}", path.display());
            }
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("documents: {}", report.documents);
                println!("mimetypes: {:?}", report.mimetypes);
                println!("riff forms: {:?}", report.riff_forms);
                println!("unique chunk ids: {}", report.chunk_ids.len());
                println!("unique form types: {}", report.form_types.len());
                println!("features: {}", report.features.len());
                println!("correlations: {}", report.correlations.len());
                println!("unique entry paths: {}", report.entry_paths.len());
                if !report.correlations.is_empty() {
                    println!("\ntop correlations:");
                    for c in report.correlations.iter().take(12) {
                        println!(
                            "  {} ↔ {}  lift={:.2}  prec={:.0}%  both={}/{}",
                            c.feature,
                            c.symbol,
                            c.lift,
                            c.precision * 100.0,
                            c.both,
                            c.feature_docs
                        );
                    }
                }
                println!();
                println!("{}", report.format_notes_markdown);
            }
            Ok(())
        }
        Commands::Report { target, out } => {
            let report = scan_target(&target)?;
            let json = serde_json::to_string_pretty(&report)?;
            if let Some(path) = out {
                fs::write(&path, json)?;
                println!("wrote {}", path.display());
            } else {
                println!("{json}");
            }
            Ok(())
        }
        Commands::Hex { target, max } => {
            let (label, data) = read_target(&target)?;
            println!("target: {label}");
            println!(
                "{}",
                hex_dump(
                    &data,
                    &HexDumpOptions {
                        width: 16,
                        base_offset: 0,
                        max_bytes: Some(max),
                    }
                )
            );
            Ok(())
        }
        Commands::Chunks { target } => {
            let report = scan_target(&target)?;
            if let Some(tree) = report.riff_tree {
                println!("{tree}");
            }
            Ok(())
        }
    }
}

fn scan_target(target: &str) -> Result<cdr_research::ScanReport> {
    if let Some((archive_path, entry)) = target.split_once(':')
        && archive_path.to_ascii_lowercase().ends_with(".cdr")
    {
        let mut archive = Archive::open(archive_path)?;
        let bytes = archive.read(entry)?;
        return Ok(scan_bytes(
            &bytes,
            target.to_owned(),
            &ScanOptions::default(),
        )?);
    }
    Ok(scan_dat_file(target, &ScanOptions::default())?)
}

fn read_target(target: &str) -> Result<(String, Vec<u8>)> {
    if let Some((archive_path, entry)) = target.split_once(':')
        && archive_path.to_ascii_lowercase().ends_with(".cdr")
    {
        let mut archive =
            Archive::open(archive_path).with_context(|| format!("open {archive_path}"))?;
        let bytes = archive.read(entry)?;
        return Ok((target.to_owned(), bytes));
    }
    let bytes = fs::read(target).with_context(|| format!("read {target}"))?;
    Ok((target.to_owned(), bytes))
}
