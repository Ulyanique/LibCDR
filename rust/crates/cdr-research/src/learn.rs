//! Corpus-level learning across many CDR samples.
//!
//! Beyond chunk histograms, `learn` extracts Document Graph **features** and
//! reports chunk ↔ feature correlations (lift / precision) to guide RE.

use crate::scan::{ScanOptions, scan_bytes};
use camino::{Utf8Path, Utf8PathBuf};
use cdr_container::Archive;
use cdr_core::{Confidence, Result};
use cdr_dat::RiffFile;
use cdr_model::{Document, ObjectKind, ShapeGeometry};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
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
    /// RIFF LIST / form-type frequencies (`page`, `grp`, `obj`, …).
    pub form_types: BTreeMap<String, ChunkStat>,
    /// Document Graph feature frequencies.
    pub features: BTreeMap<String, usize>,
    /// Strongest chunk ↔ feature associations.
    pub correlations: Vec<FeatureCorrelation>,
    /// Archive entry path frequencies.
    pub entry_paths: BTreeMap<String, usize>,
    /// Generated format-note Markdown fragment.
    pub format_notes_markdown: String,
}

/// Statistics for a chunk id or form type.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkStat {
    /// Documents (files) containing this id at least once.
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

/// Association between a Document Graph feature and a chunk / form id.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeatureCorrelation {
    /// Feature name (`has_text`, `has_group`, …).
    pub feature: String,
    /// Correlated symbol (`chunk:txsm`, `form:grp`, …).
    pub symbol: String,
    /// Documents with the feature.
    pub feature_docs: usize,
    /// Documents with the symbol.
    pub symbol_docs: usize,
    /// Documents with both.
    pub both: usize,
    /// `both / feature_docs`.
    pub precision: f64,
    /// `both / symbol_docs`.
    pub recall: f64,
    /// `precision / (symbol_docs / total)`.
    pub lift: f64,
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

#[derive(Default)]
struct Acc {
    docs: BTreeSet<usize>,
    occurrences: usize,
    sizes: Vec<u32>,
}

/// Analyze all `.cdr` files in a directory (non-recursive by default).
pub fn learn_directory(dir: impl AsRef<std::path::Path>) -> Result<LearnReport> {
    let directory = Utf8PathBuf::from_path_buf(dir.as_ref().to_path_buf()).map_err(|_| {
        cdr_core::Error::msg(format!("non-UTF8 directory: {}", dir.as_ref().display()))
    })?;

    let paths = list_cdr_files(&directory)?;
    let documents = paths.len();

    let mut mimetypes = BTreeMap::<String, usize>::new();
    let mut riff_forms = BTreeMap::<String, usize>::new();
    let mut entry_paths = BTreeMap::<String, usize>::new();
    let mut chunk_acc = BTreeMap::<String, Acc>::new();
    let mut form_acc = BTreeMap::<String, Acc>::new();
    let mut feature_docs = BTreeMap::<String, BTreeSet<usize>>::new();
    let mut doc_chunks = Vec::<BTreeSet<String>>::with_capacity(documents);
    let mut doc_forms = Vec::<BTreeSet<String>>::with_capacity(documents);
    let mut doc_features = Vec::<BTreeSet<String>>::with_capacity(documents);

    for (doc_index, path) in paths.iter().enumerate() {
        let mut archive = match Archive::open(path) {
            Ok(a) => a,
            Err(err) => {
                warn!(path = %path, error = %err, "skip unreadable sample");
                doc_chunks.push(BTreeSet::new());
                doc_forms.push(BTreeSet::new());
                doc_features.push(BTreeSet::new());
                continue;
            }
        };

        *mimetypes
            .entry(archive.mimetype().as_str().to_owned())
            .or_default() += 1;

        for entry in archive.entries() {
            *entry_paths.entry(entry.path.clone()).or_default() += 1;
        }

        let mut chunks_here = BTreeSet::<String>::new();
        let mut forms_here = BTreeSet::<String>::new();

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
                    let id = chunk.id.trim().to_owned();
                    if id.is_empty() {
                        continue;
                    }
                    chunks_here.insert(id.clone());
                    let acc = chunk_acc.entry(id).or_default();
                    acc.docs.insert(doc_index);
                    acc.occurrences += 1;
                    acc.sizes.push(chunk.size);

                    if chunk.id == "LIST" {
                        if let Some(form) = chunk.form_type.as_deref().map(str::trim) {
                            if !form.is_empty() {
                                forms_here.insert(form.to_owned());
                                let acc = form_acc.entry(form.to_owned()).or_default();
                                acc.docs.insert(doc_index);
                                acc.occurrences += 1;
                                acc.sizes.push(chunk.size);
                            }
                        }
                    }
                }
            }
        }

        let features = extract_features(path, &archive, &forms_here);
        for f in &features {
            feature_docs.entry(f.clone()).or_default().insert(doc_index);
        }

        doc_chunks.push(chunks_here);
        doc_forms.push(forms_here);
        doc_features.push(features);
    }

    let chunk_ids = finalize_stats(chunk_acc, documents, hypothesize_chunk);
    let form_types = finalize_stats(form_acc, documents, hypothesize_form);
    let features: BTreeMap<String, usize> = feature_docs
        .iter()
        .map(|(k, v)| (k.clone(), v.len()))
        .collect();

    let correlations = correlate(
        documents,
        &doc_features,
        &doc_chunks,
        &doc_forms,
        &feature_docs,
        &chunk_ids,
        &form_types,
    );

    let format_notes_markdown = render_format_notes(
        documents,
        &mimetypes,
        &riff_forms,
        &chunk_ids,
        &form_types,
        &features,
        &correlations,
        &entry_paths,
    );

    Ok(LearnReport {
        directory,
        documents,
        mimetypes,
        riff_forms,
        chunk_ids,
        form_types,
        features,
        correlations,
        entry_paths,
        format_notes_markdown,
    })
}

fn extract_features(
    path: &Utf8Path,
    archive: &Archive,
    forms: &BTreeSet<String>,
) -> BTreeSet<String> {
    let mut feats = BTreeSet::new();
    let stem = path
        .file_stem()
        .unwrap_or("")
        .to_ascii_lowercase();

    // Filename cues from the RE corpus naming convention.
    for (needle, feature) in [
        ("group", "name_group"),
        ("text", "name_text"),
        ("ellipse", "name_ellipse"),
        ("page2", "name_page2"),
        ("rotated", "name_rotated"),
        ("outline", "name_outline"),
        ("bezier", "name_bezier"),
        ("fill", "name_fill"),
        ("scale", "name_scale"),
    ] {
        if stem.contains(needle) {
            feats.insert(feature.into());
        }
    }

    if archive.contains("content/data/page2.dat") {
        feats.insert("has_page2_dat".into());
    }
    if forms.contains("grp") {
        feats.insert("has_form_grp".into());
    }
    if forms.contains("obj") {
        feats.insert("has_form_obj".into());
    }

    if let Ok(doc) = Document::open(path.as_std_path()) {
        if doc.pages.len() > 1 {
            feats.insert("has_multipage".into());
        }
        let mut objects = 0usize;
        let mut walk = |obj: &cdr_model::Object| {
            objects += 1;
            match obj.kind {
                ObjectKind::Group => {
                    feats.insert("has_group".into());
                }
                ObjectKind::Text => {
                    feats.insert("has_text".into());
                }
                ObjectKind::Shape | ObjectKind::Curve => {
                    feats.insert("has_shape".into());
                }
                ObjectKind::Bitmap => {
                    feats.insert("has_bitmap".into());
                }
                ObjectKind::Unknown => {}
            }
            if obj.fill.is_some() {
                feats.insert("has_fill".into());
            }
            if obj.stroke.is_some() {
                feats.insert("has_stroke".into());
            }
            if let Some(text) = &obj.text {
                feats.insert("has_text_content".into());
                if text.font_family.is_some() {
                    feats.insert("has_font_family".into());
                }
                if text.font_size_pt.is_some() {
                    feats.insert("has_font_size".into());
                }
            }
            if let Some(geom) = &obj.geometry {
                match geom {
                    ShapeGeometry::Ellipse { .. } => {
                        feats.insert("has_ellipse_geom".into());
                    }
                    ShapeGeometry::Rectangle { .. } => {
                        feats.insert("has_rect_geom".into());
                    }
                    ShapeGeometry::Path {
                        has_bezier: true, ..
                    } => {
                        feats.insert("has_bezier_path".into());
                        feats.insert("has_path_geom".into());
                    }
                    ShapeGeometry::Path { .. } => {
                        feats.insert("has_path_geom".into());
                    }
                }
            }
            if obj
                .transform
                .as_ref()
                .and_then(|t| t.rotation_deg())
                .is_some_and(|r| r.abs() > 1.0)
            {
                feats.insert("has_rotation".into());
            }
            if !obj.unknown.is_empty() {
                feats.insert("has_unknown_props".into());
            }
        };
        for page in &doc.pages {
            for layer in &page.layers {
                for obj in &layer.objects {
                    walk_object(obj, &mut walk);
                }
            }
        }
        if objects == 0 {
            feats.insert("empty_page_objects".into());
        } else if objects >= 2 {
            feats.insert("multi_object".into());
        }
    }

    feats
}

fn walk_object(obj: &cdr_model::Object, f: &mut impl FnMut(&cdr_model::Object)) {
    f(obj);
    for child in &obj.children {
        walk_object(child, f);
    }
}

fn finalize_stats(
    acc: BTreeMap<String, Acc>,
    documents: usize,
    hypothesize: fn(&str, f64, &SizeStats) -> (Confidence, String),
) -> BTreeMap<String, ChunkStat> {
    let mut out = BTreeMap::new();
    for (id, a) in acc {
        let size_stats = summarize_sizes(&a.sizes);
        let coverage = a.docs.len() as f64 / documents.max(1) as f64;
        let (confidence, claim) = hypothesize(&id, coverage, &size_stats);
        out.insert(
            id,
            ChunkStat {
                documents: a.docs.len(),
                occurrences: a.occurrences,
                sizes: size_stats,
                confidence,
                claim,
            },
        );
    }
    out
}

fn correlate(
    documents: usize,
    doc_features: &[BTreeSet<String>],
    doc_chunks: &[BTreeSet<String>],
    doc_forms: &[BTreeSet<String>],
    feature_docs: &BTreeMap<String, BTreeSet<usize>>,
    chunk_ids: &BTreeMap<String, ChunkStat>,
    form_types: &BTreeMap<String, ChunkStat>,
) -> Vec<FeatureCorrelation> {
    let total = documents.max(1) as f64;
    let mut out = Vec::new();

    for (feature, fdocs) in feature_docs {
        let feature_n = fdocs.len();
        if feature_n < 2 {
            continue;
        }
        // Chunk correlations.
        for (chunk, stat) in chunk_ids {
            if matches!(chunk.as_str(), "RIFF" | "LIST") {
                continue;
            }
            push_corr(
                &mut out,
                feature,
                &format!("chunk:{chunk}"),
                feature_n,
                stat.documents,
                count_both(fdocs, doc_chunks, chunk),
                total,
            );
        }
        // Form-type correlations.
        for (form, stat) in form_types {
            push_corr(
                &mut out,
                feature,
                &format!("form:{form}"),
                feature_n,
                stat.documents,
                count_both(fdocs, doc_forms, form),
                total,
            );
        }
        let _ = doc_features; // reserved for feature↔feature later
    }

    out.retain(|c| {
        c.both >= 2
            && (c.lift >= 1.4 || c.precision >= 0.9)
            && c.precision >= 0.5
    });
    out.sort_by(|a, b| {
        b.lift
            .partial_cmp(&a.lift)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.both.cmp(&a.both))
            .then_with(|| a.feature.cmp(&b.feature))
    });
    out.truncate(80);
    out
}

fn count_both(fdocs: &BTreeSet<usize>, per_doc: &[BTreeSet<String>], key: &str) -> usize {
    fdocs
        .iter()
        .filter(|&&i| per_doc.get(i).is_some_and(|s| s.contains(key)))
        .count()
}

fn push_corr(
    out: &mut Vec<FeatureCorrelation>,
    feature: &str,
    symbol: &str,
    feature_docs: usize,
    symbol_docs: usize,
    both: usize,
    total: f64,
) {
    if both == 0 || feature_docs == 0 || symbol_docs == 0 {
        return;
    }
    let precision = both as f64 / feature_docs as f64;
    let recall = both as f64 / symbol_docs as f64;
    let base = symbol_docs as f64 / total;
    let lift = if base > 0.0 { precision / base } else { 0.0 };
    out.push(FeatureCorrelation {
        feature: feature.to_owned(),
        symbol: symbol.to_owned(),
        feature_docs,
        symbol_docs,
        both,
        precision,
        recall,
        lift,
    });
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
        "txsm" => (
            Confidence::Likely,
            "Text story payload (correlates with has_text)".into(),
        ),
        "trfd" => (
            Confidence::Likely,
            "Transform descriptor (affine matrix)".into(),
        ),
        "loda" => (
            Confidence::Likely,
            "Object / layer data blob".into(),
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

fn hypothesize_form(id: &str, coverage: f64, sizes: &SizeStats) -> (Confidence, String) {
    match id {
        "page" => (Confidence::Verified, "Page LIST form".into()),
        "grp" => (Confidence::Likely, "Group container LIST".into()),
        "obj" => (Confidence::Likely, "Drawable object LIST".into()),
        "layr" => (Confidence::Likely, "Layer LIST".into()),
        "gobj" => (Confidence::Likely, "Page graphics object LIST".into()),
        "doc" => (Confidence::Likely, "Document LIST".into()),
        _ if coverage >= 0.5 => (
            Confidence::Hypothesis,
            format!(
                "LIST form (coverage {:.0}%, mean size {:.1})",
                coverage * 100.0,
                sizes.mean
            ),
        ),
        _ => (
            Confidence::Unknown,
            format!("Sparse LIST form (coverage {:.0}%)", coverage * 100.0),
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn render_format_notes(
    documents: usize,
    mimetypes: &BTreeMap<String, usize>,
    riff_forms: &BTreeMap<String, usize>,
    chunk_ids: &BTreeMap<String, ChunkStat>,
    form_types: &BTreeMap<String, ChunkStat>,
    features: &BTreeMap<String, usize>,
    correlations: &[FeatureCorrelation],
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

    md.push_str("\n## Document features\n\n");
    let mut feats: Vec<_> = features.iter().collect();
    feats.sort_by_key(|b| std::cmp::Reverse(*b.1));
    for (name, count) in feats {
        let coverage = *count as f64 / documents.max(1) as f64 * 100.0;
        md.push_str(&format!(
            "- `{name}` — {count}/{documents} ({coverage:.0}%)\n"
        ));
    }

    md.push_str("\n## Chunk ↔ feature correlations\n\n");
    md.push_str(
        "_Sorted by lift. Precision = P(symbol|feature); lift vs corpus base rate._\n\n",
    );
    if correlations.is_empty() {
        md.push_str("_No strong correlations (need a larger / more varied corpus)._\n");
    } else {
        for c in correlations.iter().take(40) {
            md.push_str(&format!(
                "- **{feat}** ↔ `{sym}` — both {both}/{fd}, precision {p:.0}%, recall {r:.0}%, lift {lift:.2}\n",
                feat = c.feature,
                sym = c.symbol,
                both = c.both,
                fd = c.feature_docs,
                p = c.precision * 100.0,
                r = c.recall * 100.0,
                lift = c.lift
            ));
        }
    }

    md.push_str("\n## LIST form types\n\n");
    let mut forms: Vec<_> = form_types.iter().collect();
    forms.sort_by_key(|b| std::cmp::Reverse(b.1.documents));
    for (id, stat) in forms {
        md.push_str(&format!(
            "### Form `{id}`\n\n- Status: **{}**\n- Claim: {}\n- Documents: {}/{documents}\n- Occurrences: {}\n\n",
            stat.confidence.as_str(),
            stat.claim,
            stat.documents,
            stat.occurrences
        ));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn learns_correlations_on_samples_corpus() {
        let dir = Utf8PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples");
        if !dir.join("re02_rect.cdr").exists() {
            return;
        }
        let report = learn_directory(&dir).expect("learn");
        assert!(report.documents >= 10);
        assert!(report.features.contains_key("has_shape") || report.features.contains_key("has_text"));
        assert!(
            !report.correlations.is_empty(),
            "expected chunk↔feature correlations"
        );
        // Text samples should lift txsm / has_text.
        let text_txsm = report.correlations.iter().any(|c| {
            c.feature.contains("text") && c.symbol.contains("txsm") && c.lift >= 1.2
        });
        let group_grp = report.correlations.iter().any(|c| {
            (c.feature.contains("group") || c.feature == "has_form_grp")
                && c.symbol.contains("grp")
                && c.lift >= 1.2
        });
        assert!(
            text_txsm || group_grp,
            "expected text↔txsm or group↔grp, got {:?}",
            report
                .correlations
                .iter()
                .take(10)
                .map(|c| format!("{}↔{}", c.feature, c.symbol))
                .collect::<Vec<_>>()
        );
    }
}
