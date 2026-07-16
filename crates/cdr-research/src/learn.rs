//! Corpus-level learning across many CDR samples.

use crate::scan::{ScanOptions, scan_bytes};
use camino::{Utf8Path, Utf8PathBuf};
use cdr_container::Archive;
use cdr_core::{Confidence, Result};
use cdr_dat::RiffFile;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use tracing::warn;

/// Aggregated learning report over a sample corpus.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LearnReport {
    /// Directory that was scanned.
    pub directory: Utf8PathBuf,
    /// Number of `.cdr` files analyzed.
    pub documents: usize,
    /// MIME types observed.
    pub mimetypes: BTreeMap<String, usize>,
    /// App/core versions observed from metadata paths are deferred; count RIFF forms.
    pub riff_forms: BTreeMap<String, usize>,
    /// Chunk FourCC frequencies across all DAT files.
    pub chunk_ids: BTreeMap<String, ChunkStat>,
    /// Archive entry path frequencies.
    pub entry_paths: BTreeMap<String, usize>,
    /// Generated format-note Markdown fragment.
    pub format_notes_markdown: String,
}

/// Statistics for a chunk id.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkStat {
    /// Documents (files) containing this chunk id at least once.
    pub documents: usize,
    /// Total occurrences.
    pub occurrences: usize,
    /// Observed payload sizes.
    pub sizes: SizeStats,
    /// Confidence suggestion.
    pub confidence: Confidence,
    /// Heuristic claim.
    pub claim: String,
}

/// Size distribution helpers.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SizeStats {
    /// Minimum observed size.
    pub min: u32,
    /// Maximum observed size.
    pub max: u32,
    /// Approximate mean.
    pub mean: f64,
    /// Sample count used for mean.
    pub samples: usize,
}

/// Analyze all `.cdr` files in a directory (non-recursive by default).
pub fn learn_directory(dir: impl AsRef<std::path::Path>) -> Result<LearnReport> {
    let directory = Utf8PathBuf::from_path_buf(dir.as_ref().to_path_buf()).map_err(|_| {
        cdr_core::Error::msg(format!("non-UTF8 directory: {}", dir.as_ref().display()))
    })?;

    let paths = list_cdr_files(&directory)?;
    let documents = paths.len();

    // Process sequentially for archive mutation simplicity; DAT scans can be parallel later.
    let mut mimetypes = BTreeMap::<String, usize>::new();
    let mut riff_forms = BTreeMap::<String, usize>::new();
    let mut entry_paths = BTreeMap::<String, usize>::new();
    let mut chunk_doc_sets = BTreeMap::<String, std::collections::BTreeSet<usize>>::new();
    let mut chunk_occurrences = BTreeMap::<String, usize>::new();
    let mut chunk_sizes = BTreeMap::<String, Vec<u32>>::new();

    for (doc_index, path) in paths.iter().enumerate() {
        let mut archive = match Archive::open(path) {
            Ok(a) => a,
            Err(err) => {
                warn!(path = %path, error = %err, "skip unreadable sample");
                continue;
            }
        };

        *mimetypes
            .entry(archive.mimetype().as_str().to_owned())
            .or_default() += 1;

        for entry in archive.entries() {
            *entry_paths.entry(entry.path.clone()).or_default() += 1;
        }

        let dat_entries: Vec<_> = archive
            .entries()
            .iter()
            .filter(|e| e.is_dat())
            .cloned()
            .collect();

        for entry in dat_entries {
            let Ok(bytes) = archive.read(&entry.path) else {
                continue;
            };
            // Touch scan pipeline so detectors stay exercised on corpora.
            let _ = scan_bytes(
                &bytes,
                format!("{}::{}", path, entry.path),
                &ScanOptions {
                    hex: false,
                    full_scan: false,
                    ..ScanOptions::default()
                },
            );

            if let Ok(riff) = RiffFile::parse(&bytes) {
                if let Some(form) = &riff.root.form_type {
                    *riff_forms.entry(form.clone()).or_default() += 1;
                }
                for chunk in riff.chunks() {
                    let id = chunk.id.clone();
                    chunk_doc_sets
                        .entry(id.clone())
                        .or_default()
                        .insert(doc_index);
                    *chunk_occurrences.entry(id.clone()).or_default() += 1;
                    chunk_sizes.entry(id).or_default().push(chunk.size);
                }
            }
        }
    }

    let mut chunk_ids = BTreeMap::new();
    for (id, docs) in chunk_doc_sets {
        let occurrences = *chunk_occurrences.get(&id).unwrap_or(&0);
        let sizes = chunk_sizes.remove(&id).unwrap_or_default();
        let size_stats = summarize_sizes(&sizes);
        let coverage = docs.len() as f64 / documents.max(1) as f64;
        let (confidence, claim) = hypothesize_chunk(&id, coverage, &size_stats);
        chunk_ids.insert(
            id,
            ChunkStat {
                documents: docs.len(),
                occurrences,
                sizes: size_stats,
                confidence,
                claim,
            },
        );
    }

    let format_notes_markdown =
        render_format_notes(documents, &mimetypes, &riff_forms, &chunk_ids, &entry_paths);

    Ok(LearnReport {
        directory,
        documents,
        mimetypes,
        riff_forms,
        chunk_ids,
        entry_paths,
        format_notes_markdown,
    })
}

fn list_cdr_files(dir: &Utf8Path) -> Result<Vec<Utf8PathBuf>> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("cdr"))
        {
            if let Ok(utf) = Utf8PathBuf::from_path_buf(path) {
                out.push(utf);
            }
        }
    }
    out.sort();
    Ok(out)
}

fn summarize_sizes(sizes: &[u32]) -> SizeStats {
    if sizes.is_empty() {
        return SizeStats::default();
    }
    let min = *sizes.iter().min().unwrap_or(&0);
    let max = *sizes.iter().max().unwrap_or(&0);
    let mean = sizes.iter().map(|s| f64::from(*s)).sum::<f64>() / sizes.len() as f64;
    SizeStats {
        min,
        max,
        mean,
        samples: sizes.len(),
    }
}

fn hypothesize_chunk(id: &str, coverage: f64, sizes: &SizeStats) -> (Confidence, String) {
    match id {
        "RIFF" => (Confidence::Verified, "RIFF container header".into()),
        "LIST" => (Confidence::Verified, "RIFF LIST container".into()),
        "vrsn" | "fver" => (
            Confidence::Likely,
            "Version-related chunk (observed widely)".into(),
        ),
        "cmpr" => (
            Confidence::Hypothesis,
            "Possibly compressed payload marker".into(),
        ),
        _ if coverage >= 0.95 => (
            Confidence::Likely,
            format!(
                "Near-universal chunk (coverage {:.0}%, size {}..{})",
                coverage * 100.0,
                sizes.min,
                sizes.max
            ),
        ),
        _ if coverage >= 0.5 => (
            Confidence::Hypothesis,
            format!(
                "Common chunk (coverage {:.0}%, mean size {:.1})",
                coverage * 100.0,
                sizes.mean
            ),
        ),
        _ => (
            Confidence::Unknown,
            format!(
                "Sparse chunk (coverage {:.0}%) — purpose unknown",
                coverage * 100.0
            ),
        ),
    }
}

fn render_format_notes(
    documents: usize,
    mimetypes: &BTreeMap<String, usize>,
    riff_forms: &BTreeMap<String, usize>,
    chunk_ids: &BTreeMap<String, ChunkStat>,
    entry_paths: &BTreeMap<String, usize>,
) -> String {
    let mut md = String::new();
    md.push_str("# Auto-generated format notes\n\n");
    md.push_str(&format!(
        "_Generated by `cdr-lab learn` from {documents} documents._\n\n"
    ));
    md.push_str("## MIME types\n\n");
    for (mime, count) in mimetypes {
        md.push_str(&format!("- `{mime}` — {count}\n"));
    }
    md.push_str("\n## RIFF form types\n\n");
    for (form, count) in riff_forms {
        md.push_str(&format!("- `{form}` — {count}\n"));
    }
    md.push_str("\n## Archive entry frequency\n\n");
    let mut entries: Vec<_> = entry_paths.iter().collect();
    entries.sort_by_key(|b| std::cmp::Reverse(*b.1));
    for (path, count) in entries.into_iter().take(40) {
        let coverage = *count as f64 / documents.max(1) as f64 * 100.0;
        md.push_str(&format!(
            "- `{path}` — {count}/{documents} ({coverage:.0}%)\n"
        ));
    }
    md.push_str("\n## Chunk IDs\n\n");
    let mut chunks: Vec<_> = chunk_ids.iter().collect();
    chunks.sort_by_key(|b| std::cmp::Reverse(b.1.documents));
    for (id, stat) in chunks {
        md.push_str(&format!(
            "### Chunk `{id}`\n\n- Status: **{}**\n- Claim: {}\n- Documents: {}/{documents}\n- Occurrences: {}\n- Size: {}..{} (mean {:.1})\n\n",
            stat.confidence.as_str(),
            stat.claim,
            stat.documents,
            stat.occurrences,
            stat.sizes.min,
            stat.sizes.max,
            stat.sizes.mean
        ));
    }
    md
}
