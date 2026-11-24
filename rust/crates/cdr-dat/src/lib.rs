//! Binary DAT / RIFF infrastructure for CorelDRAW payloads.
//!
//! # Philosophy
//!
//! Do **not** decode unknown object semantics here.
//! Provide reusable primitives that make reverse engineering easier:
//!
//! - endian-aware [`BinaryReader`]
//! - RIFF [`Chunk`] walking
//! - hex dumps
//! - detectors for floats, strings, matrices, offsets
//! - entropy analysis

#![deny(missing_docs)]
#![forbid(unsafe_code)]

mod chunk;
mod detect;
mod entropy;
mod format_version;
mod hex;
mod indirection;
mod payload;
mod reader;
mod riff;

pub use chunk::{Chunk, ChunkKind};
pub use format_version::{
    FormatVersion, core_version_for_form_type, form_type_for_core_version,
};
pub use detect::{
    Detection, DetectionKind, detect_floats, detect_matrices, detect_offsets, detect_strings,
    scan_all,
};
pub use entropy::{EntropyReport, SlidingEntropy, analyze_entropy, render_sparkline};
pub use hex::{HexDumpOptions, hex_dump};
pub use indirection::{
    IndirectedChunk, IndirectionRecord, STREAM_IMMEDIATE, StreamTarget, collect_indirections,
    collect_indirections_with_list, data_file_path, parse_data_file_list, resolve_stream_target,
    resolve_stream_target_with_list, slice_stream, validate_against_stream,
};
pub use payload::{
    AffineMatrix, BboxPayload, DecodedIndirection, DecodedPayload, FildPayload, FillColor,
    FontPayload, LodaGeometry, LodaObjectKind, LodaOutline, LodaPayload, OUTLINE_UNITS_PER_POINT,
    OutlPayload, PATH_ATTR_CLOSE, PathCommand, PathCoordType, PathPoint, PointI32, SpndPayload,
    StltPayload, StreamBuffers, TrfdPayload, TxsmEncoding, TxsmPayload, TxsmString, TxtjPayload,
    TRFD_MATRIX_OFFSET, UNITS_PER_INCH, UNITS_PER_MM, decode_bbox, decode_fild, decode_font,
    decode_indirected_chunks, decode_loda, decode_outl, decode_payload, decode_spnd_record,
    decode_stlt, decode_trfd, decode_txsm, decode_txtj, encode_bbox, encode_trfd,
    extract_embedded_font_family, extract_utf16le_strings, mm_to_units, patch_bbox_translate,
    patch_trfd_matrix, path_commands, units_to_mm,
};
pub use reader::BinaryReader;
pub use riff::{RiffFile, walk_riff};
