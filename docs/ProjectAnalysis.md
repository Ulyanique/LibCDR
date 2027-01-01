# Project analysis — `cdr-rs` (LibCDR)

Analysis snapshot dated **2026-08-07**, after continuing the CDR format study
and library work in this session.

## What the project is

`cdr-rs` is a modular Rust workspace aiming to be the **reference open-source
library** for reading, validating, editing, writing and analyzing CorelDRAW
`*.cdr` files — with no CorelDRAW installed (no COM/OLE). The primary success
metric is a lossless `open(CDR) → Document → write(CDR′)` round-trip, not a
feature checklist.

## Architecture (crates)

| Crate | Role | Maturity |
|-------|------|----------|
| `cdr-core` | errors, IDs, hypotheses, `UnknownBytes` | stable core |
| `cdr-container` | ZCF/ZIP open, validate, tree, unpack, pack | **done** |
| `cdr-xml` | metadata / container / color XML | done |
| `cdr-dat` | RIFF walker, BinaryReader, size-16 indirection, typed payload decoders, **format_version** (new) | advancing |
| `cdr-model` | Document Graph + enrichment + lossless `Document::write` | partial |
| `cdr-preview` | thumbnails | done |
| `cdr-export-json` / `cdr-export-svg` | research dumps / SVG preview | done |
| `cdr-diff` | archive / byte compare | done |
| `cdr-research` | `cdr-lab` scan / learn / event log | done |
| `cdr-codegen` | declarative chunk IDL → Rust decoders/encoders | scaffold |
| `cdr-ffi` | C ABI (`rust/include/cdr.h`, Python smoke) | scaffolded |
| `cdr` / `cdr-lab` / `cdr-view` | thin CLIs + research GUI | done |

## State assessment

Strong foundation: container round-trip, RIFF walking, size-16 indirection
resolution, a solid set of typed payload decoders (font / bbox / fild / outl /
loda / trfd / stlt / txsm / spnd / txtj), Document Graph enrichment, lossless
container write, and a growing `knowledge/` base of labelled (Verified / Likely /
Hypothesis) format notes. CI covers Windows / Linux / macOS; the sample corpus
spans CorelDRAW 15..26.

The honest gap (self-declared in the README): **typed DAT/RIFF rebuild** from the
Document Graph is not done — write is still a ZIP-payload round-trip. That is the
roadblock on the path to Level 3/4 (real write + byte-identical round-trip).

## Format findings this session (Verified, corpus-wide)

### 1. `cdr:CoreVersion` → RIFF form-type letter

Across the entire version corpus (`samples/Лист А4 … версия файла N.cdr`,
N = 15..26), the `cdr:CoreVersion` metadata value deterministically selects the
4th character of the root RIFF form type. This promotes the form-letter meaning
from *Likely* to **Verified**:

| CoreVersion | Product | RIFF form |
|-------------|---------|-----------|
| 1500 | X7 | `CDRF` |
| 1600 | X8 | `CDRG` |
| 1700 | 2017 | `CDRH` |
| 1800 | 2018 | `CDRJ` |
| 1900 | 2019 | `CDRK` |
| 2000 | 2020 | `CDRL` |
| 2100 | 2021 | `CDRM` |
| 2200 | 2022 | `CDRN` |
| 2300 | 2023 | `CDRO` |
| 2400 | 2024 | `CDRP` |
| 2430 | 2024 SP | `CDRQ` |
| 2500 | 2025 | `CDRR` |
| 2510 | 2025 upd | `CDRS` |
| 2600 | 2026 | `CDRT` |

The letter is a **format-generation counter**: minor format revisions (`24.3`→`Q`,
`25.1`→`S`) consume intermediate letters, so main-line versions appear to skip
letters (`18`→`J` skips `I`). Every version sample shares `AppVersion=2620` /
`BuildNumber=170` (one modern writer); `CoreVersion` is the authoritative
file-format version, distinct from the writer app.

### 2. CorelDRAW X7 (CoreVersion 1500) container layout

X7 (`CDRF`) is structurally different: the RIFF stream is `content/riffData.cdr`
and there is **no** `content/data/` + `content/dataFileList.dat` — i.e. no
size-16 stream-indirection model. All `CDRG`+ versions use the modern
`content/root.dat` + `content/data/*.dat` layout. Any `cdr-version` adapter must
branch on CoreVersion (not just the form letter).

## Changes made this session

- **Library:** `rust/crates/cdr-dat/src/format_version.rs` — `FormatVersion` enum,
  `form_type_for_core_version`, `core_version_for_form_type`, and
  `RiffFile::format_version()`; re-exported from `cdr-dat` and wired into
  `RiffFile`.
- **Knowledge:** new `knowledge/chunks/CH00025-format-version.yaml`; CH00001
  form-letter note promoted to Verified.
- **Docs:** `docs/BinaryFormat.md` (Verified mapping + X7 layout),
  `docs/FormatNotes.md` journal entry.
- **Research tooling:** `research/python/` — `version_map.py`, `analyze_cdr.py`
  (standalone, no Rust needed).
- **CHANGELOG:** Unreleased section.

## Recommended next steps

1. **`cdr-version` crate / `VersionAdapter`** — use the now-Verified CoreVersion
   mapping as the dispatch key for per-generation parsing (this session added the
   primitive mapping).
2. **Typed DAT/RIFF writer** — the real unlock for Level 3/4 round-trip.
3. **Declarative IDL → codegen** (`cdr-codegen`) — extend `ChunkSchema` field types
   beyond I32/U32/F64/Bytes to cover the payloads in `knowledge/schema/`.
4. **X7 (CoreVersion 1500) support** in `cdr-container` open path (handles
   `content/riffData.cdr`, no `data/`).
5. Promotion of additional *Likely* notes (e.g. `outl` color, page `bbox`) as the
   version corpus accumulates differential evidence.

## Limitations of this session

The sandbox had no network and no Rust toolchain, so the Rust changes are
**reviewed by inspection only, not compiled**. The Python research and knowledge
/ docs findings are directly reproducible from the committed sample corpus.
