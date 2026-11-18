# cdr-rs

**Production-grade open-source implementation of the CorelDRAW document format.**

> `cdr-rs` is a production-grade, open-source implementation of the CorelDRAW
> document format. Its long-term goal is to become the **reference library** for
> reading, validating, editing, writing, and analyzing `*.cdr` files — with a
> stable Rust API and language bindings for any programming language through a
> C-compatible ABI.

Not a one-off parser. Not a web editor. Not “CDR → SVG and we’re done.”
Closer in spirit to `image`, `lopdf` / pdfium, and `serde`.

## Mission (current)

Build the best open library for **reading, analyzing, mutating and writing**
CorelDRAW documents — **without CorelDRAW installed** (no COM, OLE, or app automation).

Editors, web UIs, layout generators and multi-format engines are **future consumers**
of this library. They are not the project until the library reaches maturity.

## Non-goals (for now)

- Web / desktop editor as a product
- SVG/PDF as a substitute for real CDR understanding
- Expanding into a universal vector engine before CDR round-trip works

North-star (years later): a format-agnostic vector engine where `cdr-rs` is one
plugin among AI/SVG/PDF/…. That only works if this library is rock-solid first.

## Maturity levels

| Level | Capability | Status |
|------:|------------|--------|
| 0 | Open container | **in progress** |
| 1 | Read (pages, layers, objects, text, curves, bitmaps, styles, colors, fonts, metadata) | partial |
| 2 | Mutate any object in the Document Graph | planned |
| 3 | Write CDR back | planned |
| 4 | Round-trip (open → save → binary-identical or Corel-indistinguishable) | **primary success metric** |
| 5 | Broad CorelDRAW version compatibility | long-term |

**Primary metric is not “how many objects we decode.”**  
It is: open → save → Corel does not notice (ideally byte-identical).

## Principles

1. **Library first.** Features land in crates before CLI / GUI / bindings.
2. **No CorelDRAW runtime.** Pure open implementation.
3. **Unknown bytes survive.** Never drop unrecognized data; label confidence.
4. **Round-trip over pretty exports.** Lossless CDR↔Document↔CDR before SVG toys.
5. **C ABI for every language.** Rust API → `cdr-ffi` → Python / Go / Node / C# / …  
6. **CLI is thin.** `cdr` / `cdr-lab` only call the library.

## Status today

**Phase 1–2 + container write + FFI scaffold:** ZCF/ZIP container (read/rewrite/pack),
XML sidecars, RIFF tools, Document Graph enrichment, research lab, `cdr-ffi` C ABI.

`Document::write` / `cdr write` perform a **lossless container** round-trip via the
Graph API, packing from retained ZIP payloads (`ArchiveWriteContext`). Typed
DAT/RIFF rebuild from Document Graph fields is **not** done yet.
Speculative parsing is never marked Verified.

### Language bindings

```bash
cargo build -p cdr-ffi --release
# header: include/cdr.h
python bindings/python/example_info.py samples/re02_rect.cdr
```

See [docs/Ffi.md](docs/Ffi.md).

## Quick start (Windows)

```powershell
.\start.ps1
# or with a sample:
.\start.ps1 -Sample samples\test.cdr
```

### CLI

```bash
cargo build --release
cargo run -p cdr -- info samples/test.cdr
cargo run -p cdr -- tree samples/test.cdr --json
cargo run -p cdr -- unpack samples/test.cdr
cargo run -p cdr -- preview samples/test.cdr --all -o out-previews
cargo run -p cdr -- inspect "samples/test.cdr:content/root.dat"
cargo run -p cdr -- write samples/re02_rect.cdr -o out.cdr
cargo run -p cdr -- translate samples/re02_rect.cdr --dx 10 -o out-moved.cdr

cargo run -p cdr-lab -- scan samples/test.cdr:content/root.dat
cargo run -p cdr-lab -- learn samples/ --write-notes docs/_generated/FORMAT_LEARNED.md
```

`cdr-view` is a **research inspector**, not a product editor.

## Architecture

```text
*.cdr
  → cdr-container (ZIP/ZCF)
  → cdr-xml / cdr-dat (sidecars + binary)
  → cdr-model (Document Graph)
  → Document::write (lossless container today; typed DAT later)
  → cdr-ffi → other languages
```

```text
Python / Go / Node / C# / …
        ↓
   cdr-ffi (C ABI)
        ↓
     cdr-model / parsers
        ↓
        *.cdr
```

## Crates

| Crate | Role |
|-------|------|
| `cdr-core` | errors, IDs, hypotheses, `UnknownBytes` |
| `cdr-container` | ZIP/ZCF, entry kinds, unpack |
| `cdr-xml` | metadata / container / color |
| `cdr-version` | per-generation format adapters (X7 vs modern layout) |
| `cdr-dat` | RIFF, BinaryReader, RE detectors |
| `cdr-model` | Document Graph |
| `cdr-preview` | thumbnails |
| `cdr-export-json` | JSON dumps (research / tooling) |
| `cdr-diff` | archive compare |
| `cdr-research` | lab: scan / learn / event log |
| `cdr` / `cdr-lab` | thin CLIs |
| `cdr-view` | research UI |
| `cdr-ffi` | **planned** — C ABI |

## JavaScript library (`js/`)

[`js/`](js/) is a dependency-free ESM implementation of the same format stack —
ZIP → RIFF → indirection → payloads → document graph — with a lossless writer, an
editing API and a CLI:

Container layouts it reads: `modern` (X8 … 2026, `content/root.dat`), `legacy-x7`
(CorelVersion 1500, block-compressed `riffData.cdr`) and `raw-riff` — pre-ZIP
`RIFF … CDRB` files (CorelDRAW 10/X3/X4 era), where the whole drawing is the
file itself and Corel's `DISP` DIB is used as the preview.

```bash
cd js && npm test                     # 448 tests, 51/51 samples round-trip
node js/bin/cdr-js.js info samples/re02_rect.cdr
node js/bin/cdr-js.js objects samples/re13_group.cdr
node js/bin/cdr-js.js svg samples/re10_two_shapes.cdr -o preview.svg
node js/bin/cdr-js.js bitmap samples/btm06_64x64_checker.cdr -o raster.png
```

- [CDR format specification](docs/CDR-FORMAT-SPEC.md) — the consolidated,
  evidence-labelled description of the format
- [JS library design](docs/JS-LIBRARY.md)
- [`js/README.md`](js/README.md) — package usage

### Demo web app (`web/`)

[`web/`](web/) is a showcase, not a product: one page that loads the library
sources directly (no bundler), draws a dropped `.cdr` as a page you can zoom,
pan and click through, and converts both ways in the browser.

```bash
node web/server.js        # http://0.0.0.0:4173
```

- **CDR viewed, not just converted** — the page is drawn at its real size with
  `100 %` = 96 dpi, wheel zoom around the cursor, drag to pan, `F`/`0`/arrows,
  page navigation, and an object list where a click highlights the shape on the
  page (and a click on the page selects the topmost object under the cursor).
  Every page is also scored against CorelDRAW's own thumbnail, with a diff map.
- **CDR → SVG** — real vector export: pages, layers, shapes, text, fills and
  embedded rasters, with SVG/JSON download.
- **SVG → CDR — experimental, two strategies.** `rect` (with `rx`), `circle`,
  `ellipse`, `path`, `polygon`, `polyline` and `line` become real Corel objects
  (`buildShapeDocument`: cloned template objects with patched geometry, colours
  and placement; rotation is written as an object matrix, curves are flattened).
  Anything the writer cannot express is reported instead of dropped. A raster
  mode embeds the whole SVG as one picture in `Bitmaps.dat` when fidelity
  matters more than editability. Both paths re-parse their own output before
  offering the download; neither has been opened in CorelDRAW itself.
- The page also documents the library API and the container/RIFf layout.

See [`web/README.md`](web/README.md) for the details and the known limits.

### Browser render check (`tools/render/`)

Structural coverage ("which chunks did we understand") says nothing about what a
page looks like, so [`tools/render`](tools/render/) answers the other question:
it opens each CDR through the browser build of the library, rasterises every
page in headless Chromium and compares the result with the thumbnail CorelDRAW
itself saved in the file.

```bash
cd tools/render && npm install
node check.mjs                    # 51 samples: mean 99.59 %, worst 97.42 %
node check.mjs --png out /tmp/real   # ours · Corel · difference, one sheet per page
```

Chromium comes from `@sparticuz/chromium` (the AWS Lambda build): no system
browser, no `apt-get` — the package's own NSS libraries are unpacked next to the
binary. The number it prints is what the web app's "сверка с превью" shows.

## Documentation

- [Architecture](docs/Architecture.md)
- [CDR format specification](docs/CDR-FORMAT-SPEC.md)
- [Binary format notes](docs/BinaryFormat.md)
- [JS library design](docs/JS-LIBRARY.md)
- [Modern CDR coverage map](docs/ModernCoverage.md)
- [Format notes](docs/FormatNotes.md)
- [Reverse engineering](docs/ReverseEngineering.md)
- [Roadmap](docs/Roadmap.md)
- [Contributing](docs/Contributing.md)
- [Knowledge base](knowledge/README.md)
- [Project analysis](docs/ProjectAnalysis.md) (state + format findings snapshot)

## License

Apache-2.0 OR MIT
