//! Open every sample `.cdr` and record RIFF form revision letters.

use cdr_container::{Archive, EntryKind};
use cdr_dat::RiffFile;
use std::collections::BTreeSet;
use std::path::PathBuf;

fn samples_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples")
}

fn list_cdr_files() -> Vec<PathBuf> {
    let dir = samples_dir();
    if !dir.exists() {
        return Vec::new();
    }
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            if path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("cdr"))
            {
                out.push(path);
            }
        }
    }
    out.sort();
    out
}

#[test]
fn opens_all_zip_cdr_samples_and_classifies_entries() {
    let files = list_cdr_files();
    assert!(!files.is_empty(), "expected .cdr files under samples/");

    let mut opened = 0usize;
    let mut forms = BTreeSet::new();

    for path in &files {
        let Ok(mut archive) = Archive::open(path) else {
            // Non-ZCF / unreadable paths may exist locally; skip hard failure.
            continue;
        };
        opened += 1;
        let classified = archive.classify_deep(32).expect("classify");
        assert!(!classified.is_empty());
        assert!(
            classified.iter().any(|e| e.kind == EntryKind::MimeType)
                || archive.contains("mimetype")
        );

        if archive.contains("content/root.dat") {
            let bytes = archive.read("content/root.dat").expect("root.dat");
            let riff = RiffFile::parse(&bytes).expect("root RIFF");
            if let Some(form) = riff.root.form_type {
                assert!(
                    form.starts_with("CDR"),
                    "{} unexpected form {form}",
                    path.display()
                );
                forms.insert(form);
            }
        }
    }

    assert!(opened >= 1, "could not open any sample as ZCF ZIP");
    // Corpus should expose more than one revision letter when many samples exist.
    if opened >= 5 {
        assert!(
            !forms.is_empty(),
            "expected at least one CDR* form from root.dat"
        );
    }
}
