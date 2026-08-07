# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `cdr-dat::format_version`: corpus-verified `cdr:CoreVersion` ↔ RIFF form-type
  mapping (`CDRF`..`CDRT`), `FormatVersion` enum, `form_type_for_core_version`,
  `core_version_for_form_type`, and `RiffFile::format_version()`.
- Knowledge chunk CH00025 documenting the CoreVersion → RIFF form-letter mapping
  and the distinct CorelDRAW X7 container layout (`content/riffData.cdr`, no
  `content/data/`). Form-type version letter promoted to **Verified** in CH00001.
- Corpus re-validation of fill/outline decoders via a standalone Python tool
  (`research/python/decode_payloads.py`): promoted `fild` (CH00006) and `outl`
  (CH00007) to **Verified**, and `outl` stroke CMYK (CH00011) from Hypothesis to
  **Verified**; new knowledge chunk CH00026.

## [0.1.0] - 2026-07-16

### Added

- Size-16 `IndirectionRecord` parser + stream resolution (`data1.dat` / `page1.dat` / Bitmaps).
- Phase 1 hardening: exhaustive `cdr info`, `tree --json`, typed `inspect`, `preview --all`.
- Container entry kind detection (`xml`, `riff_dat`, `binary_dat`, `png`, …).
- Research `EventLog` for opaque `page*.dat` analysis (no decoding).
- `knowledge/` YAML chunk notes; GitHub Actions CI (Win/Linux/macOS).
- `Spread` placeholder on Document Graph pages.
- Cargo workspace `cdr-rs` with modular crates.
- `cdr-container`: ZIP/ZCF archive open, validate, tree, unpack.
- `cdr-xml`: metadata, container, color XML readers.
- `cdr-dat`: RIFF walker, binary reader, hex dump, detectors.
- `cdr-model`: Document Graph stubs with unknown preservation.
- `cdr-preview`: thumbnail / page preview extraction.
- `cdr-export-json`: archive tree and inspect JSON export.
- `cdr-diff`: byte-level and archive entry comparison.
- `cdr-research`: entropy, strings, floats, matrices, scan, learn.
- CLI apps: `cdr`, `cdr-lab`.
- Initial documentation under `docs/`.
- Sample-driven integration tests.
