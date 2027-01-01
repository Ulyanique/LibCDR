//! ZIP / ZCF container layer for CorelDRAW documents.
//!
//! Modern CorelDRAW files (X4+ / ZCF era) are ZIP archives with a
//! `mimetype` entry declaring `application/x-vnd.corel.zcf.draw.document+zip`.
//!
//! This crate intentionally treats the document as an **archive of resources**,
//! not as a decoded drawing.
//!
//! Writing starts at the container layer: [`rewrite_archive`] / [`pack_directory`]
//! round-trip ZIP payloads (foundation for a future Document Graph writer).

#![deny(missing_docs)]
#![forbid(unsafe_code)]

mod archive;
mod entry;
mod filetype;
mod mimetype;
mod pack;
mod tree;
mod unpack;

pub use archive::{Archive, ArchiveInfo, ArchiveStatistics, ClassifiedEntry, ContainerLayout};
pub use entry::ArchiveEntry;
pub use filetype::{EntryKind, detect_entry_kind};
pub use mimetype::{EXPECTED_MIMETYPES, MimeType};
pub use pack::{
    EntryCompression, PackEntry, PackOptions, PackReport, default_rewrite_destination,
    pack_directory, pack_entries, read_zip_entries, rewrite_archive,
};
pub use tree::{ArchiveTree, TreeNode};
pub use unpack::UnpackOptions;
