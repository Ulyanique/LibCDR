//! Strongly typed identifiers for the Document Graph.

use serde::{Deserialize, Serialize};
use std::fmt;

macro_rules! define_id {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub u64);

        impl $name {
            /// Create a new identifier.
            pub const fn new(value: u64) -> Self {
                Self(value)
            }

            /// Raw numeric value.
            pub const fn get(self) -> u64 {
                self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}({})", stringify!($name), self.0)
            }
        }

        impl From<u64> for $name {
            fn from(value: u64) -> Self {
                Self(value)
            }
        }
    };
}

define_id!(
    /// Stable identifier for a page node in the Document Graph.
    PageId
);
define_id!(
    /// Stable identifier for a layer node.
    LayerId
);
define_id!(
    /// Stable identifier for a drawable / structural object.
    ObjectId
);
define_id!(
    /// Stable identifier for a shared resource (bitmap, font, style, …).
    ResourceId
);
