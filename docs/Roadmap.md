# Roadmap

For the JavaScript library, browser application, repository hardening and the
single-file distribution plan, see [JS-ROADMAP.md](JS-ROADMAP.md). The phases
below primarily describe the earlier Rust track.

## Phase 1 — Container & sidecars (hardening)

- [x] Workspace layout
- [x] Open / validate ZCF ZIP
- [x] MIME, tree, unpack (structure-preserving)
- [x] metadata / container / color XML
- [x] Preview extraction (`--list`, `--all`)
- [x] Entry kind detection (XML / RIFF DAT / binary DAT / PNG / …)
- [x] Exhaustive `cdr info` (+ `--json`)
- [x] `cdr tree --json`
- [x] `cdr inspect` for any container entry + research event log
- [x] JSON export of archive + Document Graph stubs
- [x] CLI: `info`, `tree`, `unpack`, `dump`, `inspect`, `preview`, `export-json`, `diff`, `hex`, `stats`
- [x] GUI: `cdr-view` + `start.ps1`
- [x] Sample corpus tests (multi `CDR*` revisions)
- [x] CI: GitHub Actions (Windows / Linux / macOS)
- [x] `knowledge/` declarative chunk notes
- [x] Event log infrastructure for `page*.dat` RE (no decoding yet)

## Phase 2 — Binary infrastructure

- [x] `BinaryReader`
- [x] RIFF walker (`CDR*`) with magic validation
- [x] Hex dump, entropy, string/float/matrix/offset detectors
- [x] `cdr-lab` scan / compare / learn
- [x] Resolve size-16 indirection records → payload streams (`IndirectionRecord`)
- [x] Decode core payloads: font / bbox / fild / outl / loda / trfd / stlt / txsm
- [x] Text-adjacent `spnd` (immediate) + `txtj` table (Hypothesis — CH00021)
- [ ] Broader payload coverage inside `data1.dat` / `page*.dat`
- [ ] Declarative chunk IDL → codegen (from `knowledge/`)

## Success metric

```text
open(CDR) → Document → write(CDR′)
```

Prefer **byte-identical** or **Corel-indistinguishable** round-trips over
feature checklists. SVG/PDF/web editor are explicitly deferred until Level 4.

## Phase 0+ — Language bindings

- [x] `cdr-ffi` cdylib/staticlib + `rust/include/cdr.h`
- [x] Open / summary / JSON / SVG / archive rewrite via C ABI
- [x] Python ctypes smoke example
- [ ] Packaged PyPI / npm / NuGet wrappers
- [ ] cbindgen in CI (optional; header is hand-maintained for now)

## Near-term library track

| Piece | Role |
|-------|------|
| `cdr-format` | Shared enums / FourCC / flags (meaning layer) |
| split `cdr-dat-*` | reader / scanner / decoder / writer |
| `cdr-version` | `VersionAdapter` per Corel generation (**done** — `X7Adapter` / `ModernAdapter`, `adapter_for_core_version`) |
| `cdr-ffi` | C ABI → Python / Go / Node / C# / … (**scaffolded**) |
| richer Document Graph | Spread → Group → Node → Geometry (read path) |
| Research SQLite DB | corpus-wide chunk statistics |
| `cargo fuzz` / criterion | robustness & performance |

## Far-future north star (after Level 4+)

A format-agnostic vector engine (`vector-engine` / `openvector`) where `cdr-rs`
is `plugins/cdr` beside SVG/PDF/AI. **Do not restructure the repo for this yet.**

## Phase 3 — Document Graph enrichment

- [x] `Spread` placeholder on pages (API stability)
- [x] Map layers/objects from `LIST page/gobj/layr/grp/obj` (`enrich_from_root`)
- [x] Bounding boxes / transforms from `bbox` / `trfd` (Likely)
- [x] Preserve unknown properties on every node
- [x] Sample tests: group children, text `Hello`, enrich opt-out

## Phase 4 — Research platform

- [x] Event log API
- [x] `knowledge/` YAML notes
- [x] Richer `learn` clustering (chunk ↔ feature correlation)
- [ ] Auto-PR notes into `FormatNotes.md` (human review gate)
- [ ] GUI explorer shows event log timeline

## Phase 5 — Export / edit

- [x] SVG preview export (`cdr export-svg`) from Document Graph
- [ ] PDF export
- [x] Container rewrite / pack (`cdr rewrite`, `cdr pack`) — ZIP payload round-trip
- [x] `Document::write` / `cdr write` / `cdr_document_write` — lossless container via Graph
- [x] `ArchiveWriteContext` / `pack_entries` / `replace_entry_payload` (passthrough / patch hook)
- [x] Surgical `trfd` + `bbox` patch (`translate_object_mm` / `cdr translate`)
- [ ] Lossless rewrite of unknown regions (DAT / RIFF writer)
- [ ] Broader edit API (fill, text story, style, …)
- [ ] Preflight rules for print shops

## Long-term

- Multi-version adapters
- Plugins for AI / PSD / AFDESIGN / XAR → Document Graph / IR
- Batch API
- Reference open-source CorelDRAW toolkit (no COM / no Windows requirement)
- Possible evolution into `vector-rs`
