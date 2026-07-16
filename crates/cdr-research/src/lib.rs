//! Reverse-engineering laboratory for CorelDRAW corpora.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

mod events;
mod learn;
mod report;
mod scan;

pub use events::{EventKind, EventLog, ResearchEvent, events_for_buffer};
pub use learn::{ChunkStat, FeatureCorrelation, LearnReport, SizeStats, learn_directory};
pub use report::ResearchReport;
pub use scan::{ScanOptions, ScanReport, scan_bytes, scan_dat_file};
