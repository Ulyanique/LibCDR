//! Shared traits for replaceable parsers and inspectable objects.

use crate::Result;
use std::fmt::Debug;

/// Something that can be opened / read from a byte source.
pub trait Readable: Sized {
    /// Source type (path, bytes, archive entry, …).
    type Source;

    /// Read and validate `source`.
    fn read(source: Self::Source) -> Result<Self>;
}

/// Object that exposes a human-readable name when available.
pub trait Named {
    /// Display name, or `None` if unnamed.
    fn name(&self) -> Option<&str>;
}

/// Object that can produce a structured inspection report.
pub trait Inspectable: Debug {
    /// Short one-line summary.
    fn summary(&self) -> String;

    /// Multi-line detailed report.
    fn inspect(&self) -> String {
        self.summary()
    }
}
