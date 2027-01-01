# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Approximate non-100% spot tint in SVG by scaling stored CMYK alternate
  channels, including outlines, gradients and pattern tiles. RGB alternates,
  colour-managed spot inks and non-uniform text runs remain limitations.
- Opt-in, experimental clipping for a restricted subset of X7 container fills,
  with a viewer toggle and reproducible preview comparison; default SVG remains
  unchanged and the approximation can reduce visual fidelity.
- Experimental X7 container-fill argument and unique `clpt` reference inventory,
  including nested references, unresolved-link diagnostics and UI warning.
  The reference inventory itself does not change default SVG behaviour.
- Mark provisionally placed clpt/vect subtrees and allow toggling their SVG
  visibility without removing them from the document model or changing defaults.
- Preserve bounded modern paragraph-frame story fields and JSON style as
  source metadata, with explicit unresolved diagnostics; no layout is inferred.
- Expose explicit source paragraph alignment for the bounded modern-story subset;
  this is metadata, not paragraph frame layout or an editing operation.
- Report that text links are not checked or exported to SVG in diagnostics,
  corpus audit and the viewer, without claiming links are present or absent.
- Report ZIP encryption-related flags in diagnostics, corpus audit and viewer;
  refuse decoding, replacement and modified writes for flagged archives.
- Report duplicate decoded ZIP entry names in diagnostics, corpus audits and
  the viewer; refuse object edits and modified writes for ambiguous archives.
- Preserve verified 32-bit ZIP data descriptors, with or without signatures,
  and regenerate them for edited entries; ambiguous and ZIP64 variants remain
  unsupported.

### Fixed

- Render a restricted absolute line-spacing mode for artistic text; other
  paragraph and line-spacing layouts remain unsupported.
- Align a restricted subset of centered and right-aligned artistic text around
  its transformed origin; paragraph frame layout remains unsupported.
- Render simple per-run text underline values independently; other decoration
  types and exact line metrics remain unsupported.
- Render a limited subset of solid per-run text outlines, with independent
  stroke edit invalidation; unsupported outlines retain object-wide fallback.
- Read past a narrowly validated X7 optional run field to recover independent
  text styles; link detection and SVG link export remain unsupported.
- Preserve a uniform resolved text-run colour when it differs from the object
  fill, including when every character selects the same override.
- Render supported opaque solid RGB and CMYK text runs, and full-tint spot
  runs through their approximate process alternates; report recognised spot
  text separately and leave unsupported tints and fills unresolved.
- Resolve and render supported per-run text font families, including embedded
  families and independent size/face boundaries; escape CSS family names.
- Render supported bold and italic text runs independently, including runs of
  identical font size; retain size-only rendering when face values are unknown.
- Render decoded font-size changes within supported modern text stories in SVG;
  continue to report incomplete typography and paragraph layout.
- Decode supported modern single-frame text from character-width descriptors,
  fixing mixed ASCII/UTF-16 text that heuristic decoding could corrupt.
- Stage ZIP overrides until serialization succeeds; verify caller-supplied raw
  DEFLATE against its input and preserve pending stream buffers on failure.
- Warn when the original ZIP cannot be reproduced byte-for-byte and refuse
  modified document writes rather than silently normalizing container data.
  Direct low-level `writeArchive()` remains potentially lossy.
- Refuse transformations when decoded matrices or required bounding boxes no
  longer match the object model after low-level stream changes.
- Refuse appearance edits if inline appearance JSON no longer matches the
  object model, avoiding stale fields after low-level stream replacements.
- Refuse object edits while the stream-ID mapping has pending changes: the
  parsed RIFF descriptors would otherwise refer to different streams on reopen.
- Detect changes made through exposed `ZipEntry.setData()` when deciding whether
  a document needs writing, so ZIP-level replacements are not silently lost.
- Refuse edits using foreign document objects, substituted parse-time payload
  references, or changed group membership during recursive translation.
- Target the exact inline appearance property instead of the first matching
  colour or width in a payload; reject ambiguous target paths and invalid
  inputs, and reflect quantized stored colours in the in-memory model.
- Refuse object edits when target payloads overlap other visible RIFF descriptor
  candidates, or the RIFF ownership index cannot be verified; opaque references
  can still be missed and conservative false positives are possible.
- Prepare rotation and scaling before committing the matrix and bounding box;
  reject invalid inputs or an unavailable outline unless bbox updates are disabled.
- Prepare group translations on stream copies and commit only after all target
  payloads validate; reject invalid coordinates and overlapping target ranges.
- Preserve pending entry replacements when an object edit subsequently patches
  the same stream; archive reads now reflect pending mutable-stream edits.

### Changed

- Make `serializeRiffFile` reject byte-different reserialization, and reject
  shape-builder templates whose main RIFF would change before intentional edits.
  Low-level node serialization remains explicit and potentially lossy.
- Report missing odd-sized RIFF chunk alignment at known boundaries; strict
  parsing rejects it. This does not validate alignment between chunks.
- Report bytes after the declared RIFF root and its possible alignment byte;
  strict parsing rejects them, while tolerant parsing retains the original bytes.
- Report short unparsed RIFF container and indexed-body tails; strict RIFF
  parsing rejects them instead of silently accepting them.
- Expose root RIFF parser warnings alongside the unassigned-text inventory in
  diagnostics, corpus audit and the UI; the inventory may be incomplete.
- Preserve text-free structural observations for speculative run-flag probes,
  while excluding them from confirmed candidate and match totals.
- Inventory candidate text line-break boundaries and clarify that oracle text
  comparison normalizes CR, LF and CRLF and cannot detect their differences.
- Add a hash-pinned, research-only req06 size probe to reproduce controlled
  oracle rounding experiments; generated documents are not Corel-validated edits.
- Add a separate half-point oracle hypothesis to research comparisons while
  retaining strict size mismatches and documenting the oracle-version caveat.
- Add a research-only, ambiguity-aware per-unit comparison of modern text
  segments and SVG font sizes; do not apply its hypotheses to the renderer.
- Expose a bounded prefix of descriptor-key segments in the research inventory;
  descriptor-unit offsets are not Unicode glyphs or resolved styles.
- Inventory descriptor-key ordering and re-entry without retaining full sequences;
  report nonmonotonic and repeated keys in the research audit.
- Compare observed per-run declarations with descriptor-key totals in the
  research audit, retaining unusual or unclassifiable cases without inferring semantics.
- Count observed modern-text run flag patterns and clarify that successful
  research parsing does not validate the semantics of unhandled flag bits.
- Inventory zero final text bytes separately from terminators and add synthetic
  regression examples of whitespace loss in the current heuristic.
- Report text stories exceeding the production trailing-search window in the
  research audit, including cases where a heuristic result happens to match.
- Preserve RIFF and payload stream coordinates in modern text audit exceptions.
- Inventory uninterpreted text-story tail patterns and expose bounded hex prefixes
  in research audit exceptions; do not assign them format semantics.
- Group inspected text stories by descriptor-unit widths in the research audit,
  without treating unit counts as Unicode characters or confirming encodings.
- Add an isolated, time-bounded modern text corpus audit that retains exceptions
  and keeps speculative probes separate from inspected-story comparisons.
- Explicitly reject an unknown modern text-run flag in the research inventory;
  add an opt-in bounded probe, with speculative stories excluded from comparisons.
- Extend modern text research with a bounded stream cache and a reproducible
  multiset comparison against supplied libcdr SVG pages; neither changes rendered text.
- Set the unpublished JS development version to `0.1.0-dev.0` and document its
  independent SemVer and release policy. Rust development is paused indefinitely.
- Made JavaScript the primary project focus and moved the Rust workspace,
  applications, bindings, headers and launcher to `rust/`. The sample corpus
  and format knowledge remain shared at the repository root.
- Proposed a JavaScript CI job (not yet active), and added a repository audit and the MIT and Apache-2.0
  license texts to the npm package.

### Fixed

- Report `txsm` leaves in the parsed root RIFF that were not examined in a
  lowered object's scope, including page/master/outside counts and bounded
  examples, without assuming those records are visible text.
- Retain object-scoped `txsm` source issues and expose separate content/master
  counts in diagnostics, viewer and corpus audit, including records skipped
  after a first text. Empty records are not assumed to be corrupt.
- Warn that text extraction is heuristic and can corrupt mixed-width text;
  expose potentially affected text-object counts separately for content and
  master pages. Add descriptor-based research candidates without changing text.
- Report that SVG uses one style per decoded text object, including master-page
  counts, without claiming every object has mixed formatting. Add a bounded
  research inventory for modern text-style and fragment records.
- Report decoded paragraph text frames whose wrapping and alignment are not
  reproduced by SVG, separately for content and master pages, in diagnostics,
  the viewer and corpus audit.
- Flag provisional page-size conflicts in diagnostics, viewer and corpus audit
  without applying unconfirmed candidates; single-page SVG export now uses the
  selected page's current model size instead of the document default.
- Preserve unparsed records belonging to newly created and master pages, and
  surface page-level unknown chunks in the viewer.
- Report drawable master-page content omitted from the default viewer and SVG,
  with separate master text fallbacks, unsupported objects and unknown chunk
  inventories in diagnostics and corpus audit.
- Surface unreadable or unrecognised embedded fonts in document diagnostics and
  the viewer; report raster-scan failures instead of treating them as no rasters.
- Reject ZIP central-directory and ZIP64 records that extend outside their
  declared bounds, including truncated ZIP64 extra fields.
- Preserve per-object geometry approximation flags in JSON summaries and when
  converting fitted two-point paths to rectangles; correct the model geometry
  TypeScript declaration. Recalculate transformed synthesized-shape bounds.
- Compare path candidates against Bézier curve extrema instead of their control
  hulls, avoiding unnecessary origin fitting. Use curve bounds when updating a
  transformed path's bounding box as well.
- Report box-shifted, stretched and synthesized geometry in diagnostics, corpus
  inventory and the viewer instead of presenting these fallbacks as exact.
- Reject incomplete bitmap pixel layouts with a warning rather than exposing
  them for rendering; add optional per-image pixel limits for Bitmaps.dat and
  OLE presentations. Bound BMP/DIB and PNG preview dimensions and PNG bytes in
  the web viewer, and report when a preview is omitted.
- Add optional ZIP entry-count and declared-size budgets and CPng frame/output
  budgets; the web viewer enables them and rejects oversized CDR uploads before
  reading. Other resource consumption remains unbounded.
- Warn when salvaged `clpt`/`vect` content is provisionally placed on a page;
  parser warnings are also included in `diagnostics()`.
- Limit ZIP DEFLATE output to its declared size while decoding, and avoid
  allocating the untrusted declared size upfront. This is not a complete
  resource-budget defense against large or malicious documents.

### Added

- Add research-only single-file and batch page-level `loda` inventories, with
  optional embedded thumbnail dimensions, hashes and CRC checks; page-size
  candidates are not applied to the model or SVG.
- Inventory X7 text/style/font record links, bounded parent chains, text-run
  flags, bounded secondary-field bytes and descriptor-to-run usage for research, including conservative candidate
  correlations that are not applied to rendering;
  report text objects with unknown sizes, which SVG displays using a 12 pt fallback.
- Report provisional text style and document-wide font-size fallbacks per object,
  in diagnostics, the viewer and the corpus audit.
- Optional full ZIP CRC-32 verification before opening a document, per-entry and
  archive verification methods, and `--verify-zip-crc` for corpus audits.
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
- `cdr-codegen`: implemented the full set of fixed-size field types in the
  generated decoders/encoders (U8, U16, F32, Cmyk, Guid, Bitfield, Indirection,
  Utf16) — previously these hit `unimplemented!`.
- `cdr-container`: `ContainerLayout` (modern vs CorelDRAW X7 legacy) detection
  on `Archive`, `has_riff_data_cdr` / `has_data_file_list` / `data_file_list`
  helpers, layout fields in `ArchiveInfo`, and `content/riffData.cdr` classified
  as RIFF in `filetype`.
- New crate `cdr-version`: `FileGeneration` buckets, `VersionAdapter` trait with
  `X7Adapter` / `ModernAdapter` / `UnknownAdapter`, and
  `generation_for_core_version` / `adapter_for_core_version` dispatch (wired
  into the workspace).
- Object geometry study: independent Python cross-check
  (`research/python/decode_loda.py`) validating `loda` geometry decode across
  the corpus (re02 closed-path rect, re18 rect primitive, re16 bézier, re17
  polyline, re05 ellipse); new knowledge chunk CH00028.
- Fill/stroke ownership study: per-object fill/stroke live as inline ASCII in
  the object's `loda` (page stream), while doc-level `fild`/`outl` are shared
  style resources. Documented in CH00029; Python prototype
  (`research/python/patch_loda_fill_outline.py`) patches the loda inline values
  with digit-width preservation and proves round-trip. cdr-dat patch helpers
  scoped to the shared style resources.
- Per-object edit API: `cdr-dat::patch_loda_fill_cmyk` /
  `patch_loda_outline_width` (object `loda` inline fill / outline width), new
  `Object::loda_ref` populated during enrichment, and `Document::set_fill_cmyk`
  / `set_outline_width_pt` that patch the object's own `loda` and persist
  through `Document::write`. Integration tests added.
- `cdr-model` integrates `cdr-version`: `Document::generation()` /
  `adapter()` / `core_version_u32()` derive the per-generation format adapter
  from `cdr:CoreVersion`; cdr-version types re-exported from `cdr_model`.
- Corpus cross-check of `stlt`/`spnd`/`trfd` decoders
  (`research/python/crosscheck_payloads.py`): re19=12pt, re20=36pt, spnd=1,
  re12 rot=45°, re23 scale=2.0 — consistent with existing notes.
- CorelDRAW X7 (CoreVersion 1500 / CDRF) open-path support: `Archive::riff_entry_path()`
  resolves `content/root.dat` vs `content/riffData.cdr` by container layout, and
  `Document::from_archive` includes the X7 RIFF stream in `riff_summaries`.
  Integration test opens the X7 sample, verifies generation = X7, CDRF form and
  riffData.cdr summary. (X7 object enrichment remains unsupported — the legacy
  `cmpr` compressed LIST layout is a separate track.)
- Modern-CDR coverage: added `docs/ModernCoverage.md` (live inventory + gap
  list) and `research/python/coverage_map.py` + `dump_unknown.py`. Reverse-
  engineered the previously-unknown leaf chunks `flgs` (immediate u32 flags),
  `spid` (16-byte id), `usdn` (sequential id), `obbx` (two 4×i32 boxes: tight +
  loose) and `ftil` (6×f64 fill transform). New `cdr-dat::payload::object_meta`
  decoders and typed `Object::flags` / `usdn` / `obbx` on the Document Graph.
  New knowledge chunk CH00030. Coverage by chunk kind: 17/22 decoded (77%).
- Bitmap/link table study: `bmp` resolves to the whole `Bitmaps.dat` stream,
  `lnkt` to a 52-byte record in `data1.dat`. Parsed `Bitmaps.dat` container
  header (`parse_bitmaps_header`: bitmap_count/version/total_data_size) and
  `lnkt` record (`decode_link_record`) in `object_meta`; Corel raster pixel
  decode deferred. New knowledge chunk CH00031.
- `flgs` bit semantics: documented `0x00010000` = master/desktop scope and the
  stable object flag `0x08000200` (unrelated to fill/outline) in CH00032; the
  Corel raster `Bitmaps.dat` pixel decode is explicitly deferred (no controlled
  bitmap samples / no public spec).
- Typed DAT writer step: `patch_fild_cmyk`, `patch_outl_width`,
  `patch_outl_color` in `cdr-dat` (surgical in-place edits mirroring the
  validated offsets) + corpus-validated Python prototype
  (`research/python/payload_roundtrip.py`); new knowledge chunk CH00027.

## [0.1.0] - 2026-07-16

This historical entry describes the Rust workspace, not a JavaScript release.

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
