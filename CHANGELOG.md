# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
