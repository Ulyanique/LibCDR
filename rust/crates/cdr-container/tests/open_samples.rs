use cdr_container::{Archive, EXPECTED_MIMETYPES, UnpackOptions};
use std::path::PathBuf;

fn samples_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples")
}

fn first_cdr() -> PathBuf {
    let dir = samples_dir();
    let test = dir.join("test.cdr");
    if test.exists() {
        return test;
    }
    std::fs::read_dir(&dir)
        .expect("samples dir")
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .find(|p| {
            p.extension()
                .and_then(|x| x.to_str())
                .is_some_and(|x| x.eq_ignore_ascii_case("cdr"))
        })
        .expect("at least one .cdr sample")
}

#[test]
fn opens_test_cdr_and_validates_mimetype() {
    let path = first_cdr();
    let archive = Archive::open(&path).expect("open");
    assert!(
        EXPECTED_MIMETYPES.contains(&archive.mimetype().as_str()),
        "unexpected mime {}",
        archive.mimetype()
    );
    assert!(archive.contains("mimetype"));
    assert!(archive.contains("META-INF/metadata.xml") || archive.entries().len() > 1);
    assert!(!archive.tree().render().is_empty());
}

#[test]
fn unpack_roundtrip_entry_count() {
    let path = first_cdr();
    let mut archive = Archive::open(&path).expect("open");
    let expected = archive.entries().iter().filter(|e| !e.is_dir).count();
    let out = tempfile_dir();
    let written = archive
        .unpack(&out, &UnpackOptions::default())
        .expect("unpack");
    assert_eq!(written, expected);
}

fn tempfile_dir() -> PathBuf {
    let mut dir = std::env::temp_dir();
    dir.push(format!("cdr-rs-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("tmpdir");
    dir
}
