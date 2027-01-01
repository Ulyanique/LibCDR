//! CorelDRAW file-format version ↔ RIFF form-type mapping.
//!
//! # Verified
//!
//! The `cdr:CoreVersion` metadata value (in `META-INF/metadata.xml`) selects
//! the fourth character of the RIFF form type on the root chunk of
//! `content/root.dat` (or `content/riffData.cdr` for CorelDRAW 15). Observed
//! across the version corpus in `samples/` (files
//! `Лист А4 … версия файла N.cdr` for N = 15..26).
//!
//! | CoreVersion | Product | RIFF form |
//! |-------------|---------|-----------|
//! | `1500` | CorelDRAW X7 | `CDRF` |
//! | `1600` | CorelDRAW X8 | `CDRG` |
//! | `1700` | CorelDRAW 2017 | `CDRH` |
//! | `1800` | CorelDRAW 2018 | `CDRJ` |
//! | `1900` | CorelDRAW 2019 | `CDRK` |
//! | `2000` | CorelDRAW 2020 | `CDRL` |
//! | `2100` | CorelDRAW 2021 | `CDRM` |
//! | `2200` | CorelDRAW 2022 | `CDRN` |
//! | `2300` | CorelDRAW 2023 | `CDRO` |
//! | `2400` | CorelDRAW 2024 | `CDRP` |
//! | `2430` | CorelDRAW 2024 SP (24.3) | `CDRQ` |
//! | `2500` | CorelDRAW 2025 | `CDRR` |
//! | `2510` | CorelDRAW 2025 update (25.1) | `CDRS` |
//! | `2600` | CorelDRAW 2026 | `CDRT` |
//!
//! The form letter is therefore a **format-generation counter**, not a simple
//! function of the user-facing product version: minor format revisions
//! (`24.3` → `Q`, `25.1` → `S`) consume intermediate letters that the
//! main-line versions otherwise appear to skip (`18` → `J`, skipping `I`).

use serde::{Deserialize, Serialize};

/// A known CorelDRAW file-format generation, keyed by the `cdr:CoreVersion`
/// metadata value (`version * 100`, minors `* 10`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum FormatVersion {
    /// CorelDRAW X7 — RIFF form `CDRF`, layout `content/riffData.cdr`.
    V15 = 1500,
    /// CorelDRAW X8 — RIFF form `CDRG`.
    V16 = 1600,
    /// CorelDRAW 2017 — RIFF form `CDRH`.
    V17 = 1700,
    /// CorelDRAW 2018 — RIFF form `CDRJ`.
    V18 = 1800,
    /// CorelDRAW 2019 — RIFF form `CDRK`.
    V19 = 1900,
    /// CorelDRAW 2020 — RIFF form `CDRL`.
    V20 = 2000,
    /// CorelDRAW 2021 — RIFF form `CDRM`.
    V21 = 2100,
    /// CorelDRAW 2022 — RIFF form `CDRN`.
    V22 = 2200,
    /// CorelDRAW 2023 — RIFF form `CDRO`.
    V23 = 2300,
    /// CorelDRAW 2024 — RIFF form `CDRP`.
    V24 = 2400,
    /// CorelDRAW 2024 Service Pack (24.3) — RIFF form `CDRQ`.
    V24_3 = 2430,
    /// CorelDRAW 2025 — RIFF form `CDRR`.
    V25 = 2500,
    /// CorelDRAW 2025 update (25.1) — RIFF form `CDRS`.
    V25_1 = 2510,
    /// CorelDRAW 2026 — RIFF form `CDRT`.
    V26 = 2600,
}

/// `(cdr:CoreVersion, RIFF form letter)` pairs observed in the sample corpus.
///
/// Kept as a data table so both lookup directions and [`FormatVersion`] agree
/// on a single source of truth.
const KNOWN: &[(u32, char)] = &[
    (1500, 'F'),
    (1600, 'G'),
    (1700, 'H'),
    (1800, 'J'),
    (1900, 'K'),
    (2000, 'L'),
    (2100, 'M'),
    (2200, 'N'),
    (2300, 'O'),
    (2400, 'P'),
    (2430, 'Q'),
    (2500, 'R'),
    (2510, 'S'),
    (2600, 'T'),
];

impl FormatVersion {
    /// The `cdr:CoreVersion` metadata value for this generation.
    pub const fn core_version(self) -> u32 {
        match self {
            FormatVersion::V15 => 1500,
            FormatVersion::V16 => 1600,
            FormatVersion::V17 => 1700,
            FormatVersion::V18 => 1800,
            FormatVersion::V19 => 1900,
            FormatVersion::V20 => 2000,
            FormatVersion::V21 => 2100,
            FormatVersion::V22 => 2200,
            FormatVersion::V23 => 2300,
            FormatVersion::V24 => 2400,
            FormatVersion::V24_3 => 2430,
            FormatVersion::V25 => 2500,
            FormatVersion::V25_1 => 2510,
            FormatVersion::V26 => 2600,
        }
    }

    /// The observed RIFF form type for this generation (e.g. `"CDRT"`).
    pub fn riff_form_type(self) -> String {
        let letter = KNOWN
            .iter()
            .find(|(v, _)| *v == self.core_version())
            .map(|(_, c)| *c)
            .unwrap_or('?');
        format!("CDR{letter}")
    }
}

impl TryFrom<u32> for FormatVersion {
    type Error = &'static str;

    fn try_from(core_version: u32) -> Result<Self, Self::Error> {
        match core_version {
            1500 => Ok(FormatVersion::V15),
            1600 => Ok(FormatVersion::V16),
            1700 => Ok(FormatVersion::V17),
            1800 => Ok(FormatVersion::V18),
            1900 => Ok(FormatVersion::V19),
            2000 => Ok(FormatVersion::V20),
            2100 => Ok(FormatVersion::V21),
            2200 => Ok(FormatVersion::V22),
            2300 => Ok(FormatVersion::V23),
            2400 => Ok(FormatVersion::V24),
            2430 => Ok(FormatVersion::V24_3),
            2500 => Ok(FormatVersion::V25),
            2510 => Ok(FormatVersion::V25_1),
            2600 => Ok(FormatVersion::V26),
            _ => Err("unknown cdr:CoreVersion"),
        }
    }
}

/// Look up the RIFF form type for a given `cdr:CoreVersion` metadata value.
///
/// Returns `None` for versions not yet present in [`KNOWN`].
///
/// # Examples
///
/// ```
/// use cdr_dat::form_type_for_core_version;
/// assert_eq!(form_type_for_core_version(2600).as_deref(), Some("CDRT"));
/// ```
pub fn form_type_for_core_version(core_version: u32) -> Option<String> {
    KNOWN
        .iter()
        .find(|(v, _)| *v == core_version)
        .map(|(_, c)| format!("CDR{c}"))
}

/// Look up the `cdr:CoreVersion` for an observed RIFF form type (e.g. `"CDRT"`).
///
/// Accepts any 4-char `CDR?` form. Returns `None` for non-`CDR*` forms or
/// letters not present in [`KNOWN`].
///
/// # Examples
///
/// ```
/// use cdr_dat::core_version_for_form_type;
/// assert_eq!(core_version_for_form_type("CDRT"), Some(2600));
/// assert_eq!(core_version_for_form_type("Xxxx"), None);
/// ```
pub fn core_version_for_form_type(form_type: &str) -> Option<u32> {
    let bytes = form_type.as_bytes();
    if bytes.len() != 4 || &bytes[0..3] != b"CDR" {
        return None;
    }
    let letter = bytes[3] as char;
    KNOWN.iter().find(|(_, c)| *c == letter).map(|(v, _)| *v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_type_roundtrip() {
        for (v, c) in KNOWN {
            let ft = format!("CDR{c}");
            assert_eq!(form_type_for_core_version(*v).as_deref(), Some(ft.as_str()));
            assert_eq!(core_version_for_form_type(&ft), Some(*v));
        }
    }

    #[test]
    fn enum_matches_table() {
        for version in [
            FormatVersion::V15,
            FormatVersion::V16,
            FormatVersion::V17,
            FormatVersion::V18,
            FormatVersion::V19,
            FormatVersion::V20,
            FormatVersion::V21,
            FormatVersion::V22,
            FormatVersion::V23,
            FormatVersion::V24,
            FormatVersion::V24_3,
            FormatVersion::V25,
            FormatVersion::V25_1,
            FormatVersion::V26,
        ] {
            let ft = version.riff_form_type();
            assert_eq!(core_version_for_form_type(&ft), Some(version.core_version()));
        }
    }

    #[test]
    fn rejects_non_cdr_forms() {
        assert_eq!(core_version_for_form_type("RIFF"), None);
        assert_eq!(core_version_for_form_type("CDRZ"), None);
        assert_eq!(core_version_for_form_type("CDR"), None);
    }
}
