use cdr_container::Archive;
use cdr_dat::{HexDumpOptions, RiffFile, analyze_entropy, detect_strings, hex_dump};
use std::path::PathBuf;

#[test]
fn walks_root_dat_riff_and_rejects_page_dat() {
    let samples = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples");
    let cdr = samples.join("test.cdr");
    if !cdr.exists() {
        return;
    }
    let mut archive = Archive::open(&cdr).unwrap();

    let root = archive.read("content/root.dat").unwrap();
    let riff = RiffFile::parse(&root).unwrap();
    assert_eq!(riff.root.form_type.as_deref(), Some("CDRT"));
    assert!(riff.root.node_count() > 10);
    let _ = hex_dump(&root, &HexDumpOptions::default());
    let ent = analyze_entropy(&root, 128, 64);
    assert!((0.0..=8.0).contains(&ent.global_entropy));
    let _ = detect_strings(&root, 4);

    // page1.dat is a separate binary stream (GUID header), not RIFF.
    if archive.contains("content/data/page1.dat") {
        let page = archive.read("content/data/page1.dat").unwrap();
        assert!(
            RiffFile::parse(&page).is_err(),
            "page1.dat must not be accepted as RIFF"
        );
        assert_ne!(&page[0..4], b"RIFF");
    }
}
