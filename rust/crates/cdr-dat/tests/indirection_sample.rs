use cdr_container::Archive;
use cdr_dat::{
    IndirectionRecord, RiffFile, STREAM_IMMEDIATE, StreamTarget, parse_data_file_list, slice_stream,
    validate_against_stream,
};
use std::path::PathBuf;

fn test_cdr() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../samples/test.cdr")
}

#[test]
fn root_dat_indirections_resolve_via_data_file_list() {
    let path = test_cdr();
    if !path.exists() {
        return;
    }
    let mut archive = Archive::open(&path).unwrap();
    let root_bytes = archive.read("content/root.dat").unwrap();
    let list = parse_data_file_list(&String::from_utf8_lossy(
        &archive.read("content/dataFileList.dat").unwrap(),
    ));
    assert_eq!(
        list,
        [
            "Bitmaps.dat".to_owned(),
            "data1.dat".to_owned(),
            "masterPage.dat".to_owned(),
            "page1.dat".to_owned(),
        ]
    );

    let data1 = archive.read("content/data/data1.dat").unwrap();
    let page1 = archive.read("content/data/page1.dat").unwrap();
    let master = archive.read("content/data/masterPage.dat").unwrap();
    let bitmaps = archive.read("content/data/Bitmaps.dat").unwrap();

    let riff = RiffFile::parse(&root_bytes).unwrap();
    let inds = riff
        .indirections_with_list(&root_bytes, &list)
        .unwrap();
    assert!(inds.len() > 20);

    let vrsn = inds.iter().find(|i| i.chunk_id.trim() == "vrsn").unwrap();
    assert_eq!(vrsn.record.stream_id, STREAM_IMMEDIATE);
    assert_eq!(vrsn.record.offset, 2600);

    let bmp = inds.iter().find(|i| i.chunk_id.trim() == "bmp").unwrap();
    assert_eq!(bmp.record.stream_id, 0);
    assert_eq!(bmp.record.size as usize, bitmaps.len());
    assert!(matches!(
        bmp.target,
        StreamTarget::ExternalPath(ref p) if p.ends_with("Bitmaps.dat")
    ));

    let data1_idx = 1u32;
    let mut max_end = 0u64;
    for ind in inds.iter().filter(|i| i.record.stream_id == data1_idx) {
        validate_against_stream(&ind.record, &data1).unwrap();
        max_end = max_end.max(ind.record.end().unwrap());
    }
    assert_eq!(max_end, data1.len() as u64);

    let font = inds
        .iter()
        .find(|i| i.chunk_id.trim() == "font" && i.record.stream_id == data1_idx)
        .unwrap();
    let slice = slice_stream(&font.record, &data1).unwrap();
    let hay: Vec<u8> = "Arial"
        .encode_utf16()
        .flat_map(|c| c.to_le_bytes())
        .collect();
    assert!(slice.windows(hay.len()).any(|w| w == hay));

    // stream 2 = masterPage, stream 3 = page1
    for ind in inds.iter().filter(|i| i.record.stream_id == 2) {
        validate_against_stream(&ind.record, &master).unwrap();
        assert!(matches!(
            &ind.target,
            StreamTarget::Numbered { path: Some(p), .. } if p.ends_with("masterPage.dat")
        ));
    }
    for ind in inds.iter().filter(|i| i.record.stream_id == 3) {
        validate_against_stream(&ind.record, &page1).unwrap();
        assert!(matches!(
            &ind.target,
            StreamTarget::Numbered { path: Some(p), .. } if p.ends_with("page1.dat")
        ));
    }
}

#[test]
fn indirection_bytes_roundtrip() {
    let rec = IndirectionRecord {
        stream_id: 2,
        size: 96,
        offset: 1070,
        reserved: 0,
    };
    assert_eq!(IndirectionRecord::parse(&rec.to_bytes()).unwrap(), rec);
}
