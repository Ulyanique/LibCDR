use cdr_container::Archive;
use cdr_xml::{ColorInfo, ContainerInfo, DocumentMetadata};
use std::path::PathBuf;

fn sample() -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples");
    let test = dir.join("test.cdr");
    if test.exists() {
        test
    } else {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .find(|p| p.extension().and_then(|x| x.to_str()) == Some("cdr"))
            .expect("cdr")
    }
}

#[test]
fn parses_metadata_container_color() {
    let mut archive = Archive::open(sample()).unwrap();
    if archive.contains("META-INF/metadata.xml") {
        let xml = archive.read_text("META-INF/metadata.xml").unwrap();
        let meta = DocumentMetadata::parse(&xml).unwrap();
        assert!(!meta.raw_xml.is_empty());
    }
    if archive.contains("META-INF/container.xml") {
        let xml = archive.read_text("META-INF/container.xml").unwrap();
        let container = ContainerInfo::parse(&xml).unwrap();
        assert!(container.main_path().is_some() || !container.rootfiles.is_empty());
    }
    if archive.contains("color/color.xml") {
        let xml = archive.read_text("color/color.xml").unwrap();
        let color = ColorInfo::parse(&xml).unwrap();
        assert!(color.color_model.is_some());
    }
}
