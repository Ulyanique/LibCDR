use cdr_container::{
    Archive, PackOptions, UnpackOptions, pack_directory, pack_entries, read_zip_entries,
    rewrite_archive,
};
use std::path::PathBuf;

fn samples_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples")
}

fn sample(name: &str) -> PathBuf {
    samples_dir().join(name)
}

fn temp_path(name: &str) -> PathBuf {
    let mut dir = std::env::temp_dir();
    dir.push(format!("cdr-rs-pack-{}-{}", std::process::id(), name));
    dir
}

#[test]
fn rewrite_preserves_payloads_and_reopens() {
    let src = sample("re02_rect.cdr");
    if !src.exists() {
        return;
    }
    let dst = temp_path("re02.rewritten.cdr");
    let _ = std::fs::remove_file(&dst);

    let report = rewrite_archive(&src, &dst).expect("rewrite");
    assert!(report.mimetype_first);
    assert!(report.mimetype_stored);
    assert!(report.entries_written >= 2);

    let mut original = Archive::open(&src).expect("open src");
    let mut rewritten = Archive::open(&dst).expect("open rewritten");
    assert_eq!(
        original.mimetype().as_str(),
        rewritten.mimetype().as_str()
    );

    let paths: Vec<_> = original
        .entries()
        .iter()
        .filter(|e| !e.is_dir)
        .map(|e| e.path.clone())
        .collect();
    for path in paths {
        let a = original.read(&path).expect("read src");
        let b = rewritten.read(&path).expect("read dst");
        assert_eq!(a, b, "payload mismatch for {path}");
    }

    let _ = std::fs::remove_file(&dst);
}

#[test]
fn unpack_then_pack_roundtrip_payloads() {
    let src = sample("re02_rect.cdr");
    if !src.exists() {
        return;
    }
    let dir = temp_path("unpacked");
    let packed = temp_path("repacked.cdr");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&packed);

    let mut archive = Archive::open(&src).expect("open");
    archive
        .unpack(&dir, &UnpackOptions::default())
        .expect("unpack");
    pack_directory(&dir, &packed, &PackOptions::default()).expect("pack");

    let mut original = Archive::open(&src).expect("src");
    let mut again = Archive::open(&packed).expect("packed");
    for path in ["mimetype", "content/root.dat", "content/dataFileList.dat"] {
        if !original.contains(path) {
            continue;
        }
        assert_eq!(
            original.read(path).unwrap(),
            again.read(path).unwrap(),
            "{path}"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_file(&packed);
}

#[test]
fn pack_entries_roundtrip_from_read_zip() {
    let src = sample("re02_rect.cdr");
    if !src.exists() {
        return;
    }
    let dst = temp_path("re02.pack-entries.cdr");
    let _ = std::fs::remove_file(&dst);

    let entries = read_zip_entries(&src).expect("read");
    assert!(entries.iter().any(|e| e.name == "mimetype"));
    pack_entries(&entries, &dst, None).expect("pack");

    let mut original = Archive::open(&src).expect("src");
    let mut written = Archive::open(&dst).expect("dst");
    for path in ["mimetype", "content/root.dat"] {
        assert_eq!(
            original.read(path).unwrap(),
            written.read(path).unwrap(),
            "{path}"
        );
    }
    let _ = std::fs::remove_file(&dst);
}
