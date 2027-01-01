# Format notes journal

Append-only research journal. Never delete unknown bytes from samples;
document them.

Use labels:

- **Verified** — confirmed on multiple independent samples / round-trips
- **Likely** — strong evidence, not fully proven
- **Hypothesis** — plausible guess
- **Unknown** — seen but unexplained

## 2026-07-16 — Initial corpus

### Samples

- `samples/test.cdr` — rich document (embedded assets, fonts, bitmaps)
- Multiple small A4 CMYK plate samples (~15–20 KB) for differential RE
- Filenames may contain Cyrillic; tools must accept UTF-8 paths

### Container — Verified

All inspected samples are ZCF ZIP with MIME
`application/x-vnd.corel.zcf.draw.document+zip`.

### Metadata highlights — Verified (field presence)

From `META-INF/metadata.xml` on `test.cdr`:

- `cdr:CoreVersion` = `2600`
- `cdr:AppVersion` = `2620`
- `cdr:BuildNumber` = `170`
- `cdrinfo:NumPages` / `NumLayers`
- `cdrinfo:PageWidth` / `PageHeight` / `PageSizeName`

### Split index vs payload — Likely

ZCF appears to separate:

1. **`content/root.dat`** — RIFF TOC / object graph with many size-16 pointer chunks
2. **`content/data/pageN.dat`**, **`masterPage.dat`**, **`data1.dat`** — payload streams

`page1.dat` on `test.cdr` starts with 16 bytes that look like a GUID, not `RIFF`.
Parsers must not assume every `.dat` is RIFF.

### RIFF object skeleton in `root.dat` — Likely

`cdr-lab scan samples/test.cdr:content/root.dat` shows a nested structure:

```text
RIFF CDRT
├── fver, vrsn
├── LIST bmpt / bmp
├── LIST doc
│   ├── mcfg, pref, ptrt, fntt/font, filt/filc/fild, otlt/outl, …
└── LIST page   (one per stream: masterPage + page1 + page2 + …)
    ├── flgs, spid, bbox, obbx
    └── LIST gobj
        └── LIST layr
            └── LIST obj
                ├── flgs, spid, bbox, obbx, usdn
                └── LIST lgob / loda / ftil / trfl / trfd
```

Content pages are selected by size-16 vote for `pageN.dat` (master skipped).
`re25`: page1 empty, rectangle on page2 — SVG: `cdr export-svg --page 2`.

Unknown leaf chunks (`flgs`, `spid`, `obbx`, `ftil`, …) are preserved on
`Page` / `Layer` / `Object.unknown` (`UnknownProperty`); typed fields skip
`bbox` / `trfd` / `loda` / `txsm` / `stlt` / `spnd` / `txtj` on objects
(see CH00019 / CH00021).

Many leaf chunks declare `size=16` — **Verified** as
`(stream_id, size, offset, reserved)` descriptors.

- `vrsn` immediate → CoreVersion `2600`
- stream `1` → `data1.dat` (UTF-16 font names observed)
- stream `2` → `page1.dat` (Likely)
- `bmp` → `Bitmaps.dat` by size

See `IndirectionRecord` in `cdr-dat` and `knowledge/chunks/CH00002-size16-indirection.yaml`.

### Font table in `data1.dat` — Likely

`font` size-16 descriptors (stream `1`) point at ~296-byte records:

```text
u32 id / flags
u32 name_slot (usually 64)
10 style bytes @8
UTF-16LE family @18 (slot)
6-byte gap
UTF-16LE script @88 (slot)   // e.g. Western, Japanese
u32×3 unknown triad
UTF-16LE PostScript / full name  // e.g. ArialMT, MS-Gothic
```

Observed on `test.cdr`: Arial / Western / ArialMT and Gothic family names.

### Page `bbox` — Hypothesis

Page-level `bbox` (stream `2`, size 16) reads cleanly as four little-endian `i32`.
Object-level boxes may share the same framing but semantics/units are unconfirmed;
metadata micrometers remain authoritative for page size.

### Differential corpus `re01`…`re15` — 2026-07-16

User-provided A/B samples in `samples/re*.cdr` (CDRT / Corel 26).

Observed (Likely):

- Adding a shape: `root` chunk count ↑, `page1.dat` grows, +1 `loda`/`spid`/`bbox`/`outl`
- Fill C vs M: same sizes; ~40 bytes differ in `data1.dat` fill record + ASCII color JSON in `page1.dat` (`CMYK…,USER,C,M,Y,K,…`)
- Text: `Hello` as ASCII in `page1.dat`; `Привет` as UTF-16LE; `txsm` + `font` + `embed/embedding0` appear
- Layer name «Слой 2» visible as UTF-16LE in `page1.dat` / `loda`

`re03` corrected to Cyan 100 (`CMYK100,USER,255,0,0,0`). Solid `fild` CMYK
bytes confirmed vs `re04` Magenta. `stream_id` = `dataFileList` index (**Verified**).

`re15` confirmed 1 layer (`NumLayers=1`, «Слой 1»).

### Outline width — Likely

`outl` width raw integers convert with `pt = raw * 72 / 254000`:
`1764 → 0.5pt`, `14111 → 4.0pt` (`re02` vs `re15`).

### Object `loda` type code — Hypothesis

`type_code` @ offset 16:

- `1` = rectangle primitive (`re18`)
- `2` = ellipse (`re05`)
- `3` = path (`re02` closed rect-path, `re06` line, `re16` Bézier, `re17` polyline)

### Transforms & coordinates — Likely

- Page unit = 0.1 µm (`10000`/mm).
- Object `bbox` on `re02`: 50×30 mm.
- `trfd` @`0x28`: `xx,xy,tx,yx,yy,ty`; `atan2(yx,xx)` = rotation (`re12` → 45°).
- Document Graph: `Transform::rotation_deg()` / `scale_x()` / `scale_y()`; SVG applies full matrix.
- `re11` +10 mm X ⇒ `tx` +`100000`.
- `re23` scale 200% ⇒ `sx=sy=2`.
- **Edit (Verified on re02→re11):** `Document::translate_object_mm` patches
  retained `trfd` **and** `bbox` in `page*.dat` (`Object.trfd_ref` / `bbox_ref`);
  `cdr translate --dx 10` matches re11 `tx` and object box corners.
  Object `bbox` is a **sibling** of `LIST lgob` (not inside it); `trfd` stays under `lgob`.

### Object path chunk — Hypothesis

Use the **last** `09 00 00 00` marker (first often collides with TOC when `section_count=9`).
Grouped objects may use trailing-half tags `0A` / `0B` instead (`re13` ellipse/rect).

- path: `u32 count` + points + flag bytes; `flag & 0xC0`:
  `00` move, `40` line, `80` curve knot, `C0` control (Camelot);
  cubic = two controls + curve (`re16` → 3× `C` in SVG).
  Verified flags: `04` open start, `0C` closed start, `44` line, `48` closing
  duplicate of point 0, `C0` control, `94` curve end, `84` curve end of an open
  path (`re02`, `re06`, `re16`, `re17`). Points are **absolute** page units.
- ellipse: radii + micro-degree angles
- rect primitive: scales + `0x0202` tags; corner radius `f64` at tag + 44
  (`re18` → `0.1`, a fraction of half the shorter side; `0` when sharp)
- Group `bbox`/`trfd` must be read from the group's own `lgob` (not nested children).
- **Write (Verified by re-reading):** a rotation is `xx=cos, xy=−sin, yx=sin,
  yy=cos` plus `tx, ty` at the **origin of untransformed geometry**, which hangs
  below that origin — `ty = bbox.y + height`, not `bbox.y`.
- **Write (Verified by re-reading):** the directory holds `N + 1` offsets at
  `directory_offset + i*4` (`directory_offset` = `u32 @ 8`, `20` on the corpus),
  the last entry being the payload size. Shifting entries at `8 + i*4` instead
  corrupts `directory_offset` / `first_section` / `type_code`.
- **Write:** a path section is variable length, so changing the point count
  means rebuilding `first_section`, the directory and `total_size`
  (`splitLoda`/`joinLoda`).

### Text size (`stlt`) — Likely

`stlt` @ offset 124: same units as outline width → `42333=12pt`, `127000=36pt`
(`re19` / `re20`).

### Outline color — Hypothesis

`outl` CMYK after `01 0C 00 00` header; red stroke `re21` → `(0,255,255,0)`.

### Outline in object `loda` — Likely

Per-object stroke lives in ASCII JSON inside `loda`:

```json
"outline":{"color":"CMYK255,USER,0,255,255,0,…","width":"10000"}
```

- `CMYK255` channels 0..=255; `CMYK,USER` channels 0..=100 (scaled ×255/100)
- `width` uses the same raw units as `outl` (`pt = raw * 72 / 254000`)
- `width: "0"` → no stroke (`re03`)
- Document Graph: `Object.stroke`; SVG via `cdr export-svg`

### Groups — Likely

Content `LIST page` (→ `pageN.dat`) nests drawables under `LIST layr`:
`LIST grp` container (`loda type=0` + `trfd`) with child `LIST obj`.
`re13`→`re24` move: container + all children `trfd.tx` +`100000` (+10 mm)
(child transforms are absolute page coords — do not also apply group matrix in SVG).
Note: `re10` (two shapes) also has `LIST grp` — Corel wraps multi-object sets.

### Text (`txsm`) — Likely

Trailing `u32 length` + bytes: ASCII (`Hello`, len=5) or UTF-16LE (`Привет`, len=12).
Text objects use `loda type=4` + sibling `txsm` (`re19`).
Document Graph: `Object.text` (`content` + `font_size_pt` from doc-level `stlt`
+ `font_family` from `"font":"…"` in `loda`/`txsm`, fallback first `font` table);
SVG preview: `<text>` with `scale(1 -1)` counter-flip inside the Y-up group.

### Text `spnd` / `txtj` — Hypothesis

Artistic text objects also carry:

- **`spnd`** — immediate size-16 (`stream_id=0xFFFFFFFF`, `size=4`, value `1`
  on `re19`/`re20`/`re09`). Likely a style / spread index.
- **`txtj`** — page-stream blob: `u32 header` + `u32 field` (81) + UTF-16LE
  code-unit table (~260 units). Not the story string (`txsm` still holds
  `Hello` / `Привет`); looks like a punctuation / class inventory.

Document Graph: `TextContent.spnd` / `txtj_field` / `txtj_code_unit_count`
(see CH00021).

### Fill in object `loda` — Likely

Solid fills embed ASCII `CMYK100,USER,C,M,Y,K,…` inside the object `loda`
(`re03`/`re04`). Rectangle primitive size: `|v0|*sx`, `|v1|*sy` in page units
(`re12`/`re18`).

### Auto-learned notes

Run:

```bash
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- learn samples/ --write-notes docs/_generated/FORMAT_LEARNED.md
```

Review generated claims before promoting them into this journal.

## 2026-08-07 — Format version ↔ RIFF form type (Verified)

Cross-checked the entire version corpus (`samples/Лист А4 … версия файла N.cdr`,
N = 15..26) against `META-INF/metadata.xml`:

### `cdr:CoreVersion` drives the RIFF form letter — Verified

`CoreVersion` (`version * 100`, minors `* 10`) deterministically selects the 4th
character of the root RIFF form type. Product versions: 15=X7, 16=X8, 17=2017,
…, 26=2026.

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

The letter is a **format-generation counter**: minor revisions consume
intermediate letters (`24.3`→`Q`, `25.1`→`S`), so main-line versions appear to
skip letters (`18`→`J` skips `I`, `25`→`R` skips `Q`, `26`→`T` skips `S`).
Every version sample shares `AppVersion=2620` / `BuildNumber=170` (saved by one
modern CorelDRAW); `CoreVersion` is the authoritative **file-format** version.

### CoreVersion 1500 container layout — Verified

X7 (`CDRF`) stores the RIFF stream in `content/riffData.cdr` and has **no**
`content/data/` + `content/dataFileList.dat` (no stream indirection model).
`CDRG`+ (v16+) use the modern `content/root.dat` + `content/data/*.dat` layout.

### Library

Added `cdr_dat::format_version` (`FormatVersion`, `form_type_for_core_version`,
`core_version_for_form_type`) + `RiffFile::format_version()`. Documented in
`knowledge/chunks/CH00025-format-version.yaml`.

## 2026-08-07 — Corpus re-validation of fill / outline decoders (Verified)

Built a standalone Python tool (`research/python/decode_payloads.py`) that
resolves size-16 indirections against `dataFileList.dat` and decodes `fild` /
`outl` slices independently of the Rust implementation.

### Solid fill (fild) — Verified
- `re03` (Cyan 100) → `ff000000`
- `re04` (Magenta 100) → `00ff0000`
- `re22` (no fill) → `none`

### Outline (outl) — Verified
- width `pt = raw * 72 / 254000`: `re02/re11/re12` → `1764` = 0.5 pt,
  `re15` → `14111` = 4.0 pt, `re16/re22` → `762` hairline,
  `re21` → `10000` = 2.83 pt.
- stroke CMYK: `re21` red → `00ffff00` (C0 M255 Y255 K0).

Promoted `fild` (CH00006), `outl` (CH00007) to **Verified** and `outl` color
(CH00011) from Hypothesis to **Verified**. See CH00026. Story-string decoding is
left to the authoritative `cdr_dat::decode_txsm`.

### Typed DAT writer (patch model) — Verified

Built a corpus-validated prototype (`research/python/payload_roundtrip.py`) that
patches `fild` / `outl` payloads **in place** (decode → modify known field bytes
→ encode, preserving header/tail). Full-stream test: patching `outl` width inside
`data1.dat` then re-decoding the patched stream gives `1764 → 4000`
(0.5 pt → 1.13 pt); the record is otherwise byte-identical.

Patch offsets (now structural — the decoder walks the record's tag chain instead
of scanning for byte patterns, see `docs/CDR-FORMAT-SPEC.md` §7.1):
- **fild** colour: the `u32 value` of the 12-byte colour block behind the
  record's `01 0C 00 00 00` marker; written back in the record's own scale
  (`CMYK100` keeps 0..100). re03 Cyan `ff000000` ↔ re04 Magenta `00ff0000`.
- **outl** width: `i32` at `body + 6` behind the `tag 1` marker. re02 `1764` ↔
  re15 `14111`.
- **outl** stroke colour: the colour block at `body + 64`. re21 red `00ffff00`
  ↔ cyan `ff000000`.

Rust: `patch_fild_cmyk`, `patch_outl_width`, `patch_outl_color` in `cdr-dat`,
mirroring the existing `patch_trfd_matrix` / `patch_bbox_translate`. See CH00027.
This is the foundation for a Level-3/4 typed DAT/RIFF writer.

### Fill / stroke ownership — Likely (corrected)

Locating where a single object's fill and stroke actually live revealed a subtle
point:

- The **per-object** fill and stroke are inline ASCII **inside the object's own
  `loda` payload** (page stream):
  - fill: `CMYK100,USER,C,M,Y,K,...` (0..=255) or `CMYK,USER,0..100,...`
  - stroke: JSON `"outline":{"color":"CMYK,...","width":"<raw>"}`
- The document-level `fild` (`/doc/filt/filc/fild`) and `outl` (`/doc/otlt/outl`)
  are **shared style resources**, not single-object appearance.

Implication: per-object fill/stroke edits must patch the object's `loda` inline
ASCII. Because that is variable-length, a byte-identical round-trip requires
preserving the digit width of edited numbers — demonstrated by
`research/python/patch_loda_fill_outline.py` (re03 fill 255→200, re02 width
1764). The fixed-length `patch_fild_cmyk` / `patch_outl_*` helpers in `cdr-dat`
apply to the shared style resources. See CH00029.

---

## JavaScript port (`js/`) — consolidated findings

Date: 2026-10-20. Scope: 51 samples (5.7 MB, CoreVersion 1500 … 2600), verified
by the `js/` test suite (299 tests). Full write-up:
[`CDR-FORMAT-SPEC.md`](CDR-FORMAT-SPEC.md).

* **X7 `riffData.cdr` is a block container — Verified.**
  `RIFF <n> CDRF`, `vrsn` = 1500, then `LIST cmpr` groups. A group is a run of
  `u32` pairs `(compressedSize, inflatedSize)` **without a count word**, ending
  at the first `CPng` header; each frame is `CPng` + `u32 0x00040001` + a zlib
  stream (`78 9c`). `compressedSize` includes the 8-byte `CPng` header.
  A4 sample: pairs `(4995, 30242)` and `(174, 668)`, zlib at `0x76` / `0x13F9`,
  total 30 910 inflated bytes; the remaining group is a 52-byte placeholder with
  an empty frame. The inflated body has **zeroed RIFF sizes**
  (`LIST 00 00 00 00 'doc ' mcfg`), so block boundaries — not sizes — drive
  reconstruction.
* **`loda` size field — Verified.** `u32` at offset 0 equals the payload length
  for all 918 blobs in the modern corpus (0 mismatches).
* **`loda` inline JSON — Verified.** The JSON text is preceded by its `u32` byte
  length (e.g. `34 01 00 00` = 308). Colour rewriting is therefore only safe when
  the `c,m,y,k` digit block keeps its **total** width: `255,0,0,0` → `0,255,0,0`
  (cyan → magenta, reproduces `re04`) is fine, `0,255,255,0` → `255,0,0,0` is not.
* **Corel form letters are a generation counter, not a formula — Verified.**
  Minor releases consume letters (2430 → `CDRQ`, 2510 → `CDRS`), so a CoreVersion
  outside the table must not be extrapolated.
* **`trfd` matrices can be sheared — Verified.** Rotating `re02` by 45°
  (`re12`) makes Corel re-express the geometry: `xx=0.4012`, `xy=-0.2535`,
  `yx=0.4012`, `yy=0.2535` (45° with non-unit, sheared scale). Use a QR
  decomposition; `hypot` scales are not 1.
* **Object box vs. page box — Verified.** `page1.dat` contains both a page-level
  `bbox` and the object `bbox`; the first occurrence in the stream is not the
  object's. Always resolve payloads through the object's indirection record.
* **ZIP layer details — Verified.** 781 corpus entries: no data descriptors
  (flag bit 3 clear), no archive comments, `mimetype` stored first, UTF-8 flag
  `0x0800`.
* **Differential pairs reproduced by edits — Verified.** `re02`+translate(+10 mm)
  ≡ `re11`; `re02`+rotate(45°) ≡ `re12` (tx/ty and AABB exact); `re02`+scale(2)
  ≡ `re23`; `re13`+translate ≡ `re24` (children included).

### Raster placement — Verified by reconstruction

A bitmap object carries no pixels of its own: its `bbox` (16 B), `obbx` (16 B or
32 B, the same quad repeated) and `trfd` matrix place the raster from
`Bitmaps.dat`. Rebuilding `btm04`/`btm05` with different pixels but identical
record dimensions, and patching only those three fields, yields a document that
re-parses with the intended object box and the new raster — evidence that the
placement lives in the object, not in the bitmap record. The `loda` tail of such
an object also repeats the raster's pixel width/height as `u32` pairs (10, 10 on
`btm01`; 2000, 1500 on `btm05`), which a future vector writer must keep in sync.

### `loda` inline JSON — Verified (length field + offset shift)

The ASCII appearance JSON is preceded by its own `u32` length (351 on `re10`,
577 on `re02`). Rewriting a colour so the payload grows/shrinks requires:
update the length field, update `total_size`, shift every section offset that
points past the JSON. Implemented in `js/src/payload/loda-write.js` and checked
by re-decoding kind + geometry + UTF-16 names after every write. Building a
whole object from a template (geometry patch + colour patch + fresh
`bbox`/`obbx`/`trfd`/`spid` descriptors) produces documents that this parser
reads back with exactly the requested boxes
(`js/src/model/build.js`, `web/svg-to-cdr.js`).

### `Bitmaps.dat` — Verified (full record layout)

Embedded rasters are **not** opaque. File header (40 bytes) then bitmap records:

- header: `u32 serial` (328…333 across `btm01`…`btm06`), `u32 bitmapCount` (1),
  `u32 0x4955` (`'UI'`), `u32 totalBytes = len - 8`, `u32 0`, `u32 32`, zeros,
  `u32 2`, `u32 255`.
- record at `0x28`: `'RI'`, `u32 bodySize`, `u32 0`,
  `u32 headerSize = 78`, `u32 imageCount = 1`, `u32 planes = 1`,
  `u32 width`, `u32 height`, `u32 compression = 1`, `u32 bpp = 24`,
  `u32 stride`, `u32 pixelBytes = stride × height`, `u32 0`, two identical
  `u32 0x002B40D5` resolution words, `u32 0`, `u32 64`, zeros to 78.
- pixels: **BGR24**, rows **bottom-up**, each row padded to a multiple of four
  bytes. `btm01` (10 px wide) therefore has a 32-byte stride for 30 bytes of
  data, and 320 pixel bytes in total.
- padding is **not zeroed**: `btm01` stores the ASCII run `YOrwea06c2` in its
  2 padding bytes per row, so the container must be preserved, not rebuilt.

Orientation evidence: the checker sample's stored first row begins black, while
Corel's `previews/page1.png` for the same file has a white top-left pixel ⇒ rows
are flipped on export. Sizes verified against the corpus: 10×10/320, 64×64/12 288,
256×256/196 608, 2000×1500/9 000 000.
