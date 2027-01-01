# CDR format specification (reverse-engineered)

Status: **living document**, generated from the sample corpus in [`samples/`](../samples)
and the two reference implementations in this repository (the Rust crates in
[`rust/crates/`](../rust/crates) and the JavaScript library in [`js/`](../js)).

This is the consolidated format study behind `@libcdr/cdr`. Every statement is
labelled with the strength of the evidence it rests on:

| Label | Meaning |
|-------|---------|
| **Verified** | Reproduced on ≥ 2 independent samples *and* cross-checked mechanically (differential pair, round-trip, or render). Safe to depend on. |
| **Likely** | Consistent across the corpus but only one line of evidence (structure inferred from offsets, no counter-example). Implemented defensively. |
| **Hypothesis** | Fits some samples; may break on others. Never used to *reject* a file. |
| **Unknown** | Bytes are preserved verbatim and never interpreted. |

The corpus used below: 51 `.cdr` files (5.7 MB, 14 format generations from
CorelDRAW X7 to 2026), plus hand-made differential pairs.

---

## 1. Identification

| Property | Value | Evidence |
|----------|-------|----------|
| Magic | `50 4B 03 04` (`PK\x03\x04`) — a ZIP local file header | Verified (51/51 samples) |
| First entry | `mimetype`, **stored** (method 0), no data descriptor | Verified |
| Modern MIME | `application/x-vnd.corel.zcf.draw.document+zip` | Verified (X8 … 2026) |
| X7 MIME | `application/x-vnd.corel.draw.document+zip` (no `zcf`) | Verified (CoreVersion 1500) |
| Extension | `.cdr` (ZIP-based) and `.cdt` (template) | Likely |
| Encoding | UTF-8 entry names, general-purpose flag `0x0800` set | Verified |
| ZIP comment | absent in the corpus | Verified |

`mimetype` must be the first entry and uncompressed: the container is a ZCF
("zip container format") package that relies on that, exactly like ODF/EPUB.
The MIME string alone does **not** tell the format generation — the RIFF form
letter and `cdr:CoreVersion` do.

---

## 2. Container layer (ZCF)

Two layouts exist. The discriminator is the presence of `content/root.dat`.

### 2.1 Modern layout (CoreVersion ≥ 1600, X8 … 2026) — Verified

| Entry | Role |
|-------|------|
| `mimetype` | MIME type (stored) |
| `content/root.dat` | RIFF tree: document skeleton + indirection records |
| `content/dataFileList.dat` | newline-separated stream names, in `stream_id` order |
| `content/data/<name>.dat` | payload streams: `page1.dat`, `masterPage.dat`, `data1.dat`, `Bitmaps.dat`, … |
| `META-INF/metadata.xml` | `<cdr:CoreVersion>`, page size, counts, title/author |
| `META-INF/container.xml` | OCF-style root file description |
| `META-INF/textinfo.xml`, `META-INF/links.xml` | text statistics, linked resources |
| `previews/page1.png`, `previews/thumbnail.png` | **stored** PNG previews (ground truth for rendering) |
| `styles/document.cdss`, `color/*.xml` | style sheet, palettes (not yet decoded) |
| `font/fontTable.dat` | embedded-font table: a count of records built from `u32`-length-prefixed UTF-16LE strings (family, style, script, version, PostScript name). Family names are surfaced through `doc.embeddedFonts()`; the record framing is understood, the per-record numeric fields are not |
| `embed/embeddingN` | embedded font payloads (one per embedded font, framed + obfuscated — the font binaries are not yet recovered). Named and sized by `doc.embeddedFonts()`, never silently ignored |

`dataFileList.dat` example (`test.cdr`):

```text
Bitmaps.dat
data1.dat
masterPage.dat
page1.dat
```

`stream_id` is the **index** into this list, so the mapping is file-specific —
never hard-code `2 → page1.dat`. A `stream_id` of `0xFFFFFFFF` marks an
*immediate* record (see §4).

### 2.2 Legacy X7 layout (CoreVersion 1500) — Verified

| Entry | Role |
|-------|------|
| `content/riffData.cdr` | compressed RIFF block container (see §2.3) |
| `metadata/metadata.xml`, `metadata/textinfo.xml` | sidecars under `metadata/`, not `META-INF/` |
| `metadata/thumbnails/page1.bmp`, `thumbnail.bmp` | BMP previews (not PNG), 24 bpp, 181 × 256 for A4 |
| `color/*.xml`, `links.xml` | palettes, links |

There is no `content/data/` directory: **every payload is inline** in
`riffData.cdr` (no 16-byte indirection records at all). The object graph is
lowered exactly like a modern one once the container is decompressed — see
§2.3. The BMP thumbnails are decoded by `src/bitmap/bmp.js`, which is what lets
the preview comparison work for X7 (no `previews/pageN.png` exists there).

### 2.3 X7 `riffData.cdr` — the `cmpr` block container

X7 does not store a plain RIFF stream. The file is a small RIFF wrapper whose
`LIST cmpr` children are opaque compressed blocks:

```text
RIFF <size> CDRF
  vrsn <2> 1500
  LIST cmpr                    // 52-byte placeholder group
    u32 16, 0, 16, 0           // two placeholder size pairs
    'CPng' u32 0x00040001 78 9c 03 00 00 00 00 01    // empty zlib frame
  LIST cmpr                    // 5 189-byte data group
    u32 4995, 30242            // (compressedSize, inflatedSize) pairs,
    u32 174, 668               //   no count word — the run ends at the first `CPng`
    'CPng' u32 0x00040001 78 9c …      // frame 1 (zlib)
    'CPng' u32 0x00040001 78 9c …      // frame 2
```

`compressedSize` counts the 8-byte `CPng` header plus the zlib frame.

* zlib frames start with `78 9c`; **Verified** offsets for the A4 sample:
  `0x76` (inflates to 30 242 bytes) and `0x13F9` (668 bytes); the placeholder
  group holds an empty frame at `0x3A`.
* A naive RIFF walk over `LIST cmpr` produces garbage FourCCs, so the walker
  stops it and reports a warning (`decodeX7Riff()` does the inflation).

### 2.4 Chunk sizes live in the last frame — Verified

The second group inflates to **two** frames, and only the first is document
data. The second is a plain `u32[]` table; the word after **every** FourCC in
the body is an *index* into it, not a byte count:

| Frame | zlib at | stored | inflated | role |
|-------|---------|--------|----------|------|
| 1 | `0x76` | 4 995 | 30 242 | headerless body |
| 2 | `0x13F9` | 174 | 668 | 167-entry chunk-size table |

```text
body[0x0000] 'LIST' 00 00 00 00 'doc '   → chunk #0,   size table[0]  = 24 410
body[0x000C] 'mcfg' 01 00 00 00 …        → chunk #1,   size table[1]  = 8 323
body[0x2098] 'pref' 02 00 00 00 …        → chunk #2,   size table[2]  = 14 230
body[0x5836] 'ptrt' 03 00 00 00 …        → chunk #3,   size table[3]  = 16
```

The body is **headerless**: `LIST 'doc '` is followed by two sibling
`LIST 'page'` chunks, so there is no `RIFF` wrapper to hang the tree on;
`RiffFile.parseIndexed()` builds a synthetic root.

**X5 variant — Verified** (`certificate.cdr`, an X5 install declaring
CoreVersion 1500): the same container carries **four** frames, not two —
a `LIST bmpt` bitmap-table frame (844 KB inflated: a 20-byte wrapper
around a plain Bitmaps stream, §7.2, its sections not necessarily back
to back), a 12-byte bookkeeping frame, the body and the table. A reader
that assumes "body = everything but the table" opens such a file with
zero objects, so the layout search tries contiguous runs of frames and
keeps non-body frames available as `extraFrames`; `bitmaps()` falls
back to them when no `Bitmaps.dat` stream exists.

Verified invariants on the A4 sample (CoreVersion 1500):

* 167 chunks, 167 distinct indices (`0…166`) — the table is exactly the chunk
  list, in document order, no gaps and no extra entries;
* chunks keep the usual even-byte padding (`mcfg` is `8323 + 1` bytes because
  `table[1]` is odd) and the walk ends exactly at the last byte of the body;
* every chunk boundary lands on a printable FourCC, so a wrong table is
  detectable: `decodeX7Riff()` tries the last frame first and keeps the
  candidate that parses the whole body without gaps.

### 2.5 X7 object appearance: the style tables — Verified

An X7 `loda` contains **no inline JSON** (modern payloads always do). Instead its
argument table references the document styles by id (`CDRParser::readLoda`):

| type tag | meaning | A4 sample |
|----------|---------|-----------|
| `0x1e` | geometry (`loda coords`) | offset 60 |
| `0x14` | `u32` **fill** style id → `fild` record | offset 80 → `fillId 2` |
| `0x0a` | `u32` **outline** style id → `outl` record | offset 84 → `outlineId 1` |
| `0xc8` | `u32` object style id → `stlt` record | absent |

`LIST 'filt'` holds `LIST 'filc'` → `fild` records (the first word is the id),
`LIST 'otlt'` holds `outl` records. Resolving `fillId 2` gives the circle its
`CMYK 0,0,0,255` fill and `outlineId 1` a 0.2 mm hairline — without the style
tables the same file renders as an empty outline. X8 (`CDRG`, CoreVersion 1600)
uses the very same mechanism, so the resolution is driven by "no inline JSON",
not by the container layout.

Modern X8+ files also carry the ids (they happen to match style record numbers),
which is why the inline JSON always wins when present.

### 2.6 Which page chunk is the master page — Verified

X7 has no indirections, so `masterPage.dat` cannot be named. The page `flgs`
word decides, and the modern samples carry the **same values**:

| chunk | `flgs` | role |
|-------|--------|------|
| first `LIST 'page'` | `0x90010040` | master page (Guides / Desktop / Grid layers) |
| following pages | `0x90000040` | page 1…N |

So bit `0x00010000` marks the master page; the remaining page chunks become
pages 1…N in file order.

### 2.7 Bare RIFF documents (`CDRB`, pre-ZIP) — Verified on `targetMark.cdr`

Before X7 there was no ZIP at all: the `.cdr` file **is** a RIFF document, and
everything the modern container spreads over `content/root.dat` and
`content/data/*.dat` sits in that one byte range.

```text
RIFF <size> CDRB            // 22 116-byte sample
  vrsn <2>                  // 1500-era writers store a real 2-byte leaf
  LIST iccp → iccd          // embedded ICC profile (560 B, Adobe RGB here)
  DISP <17452>              // preview DIB, see below
  osfp <432>                // print/OS flags
  LIST INFO → IKEY, ICMT
  LIST cmpr …               // frames + size table, exactly as in §2.3
  sumi <60>                 // summary info
```

* **Compression is unchanged.** `LIST cmpr` holds `CPng` zlib frames and the
  trailing `u32` size table; the same `decodeX7Riff` + `buildX7Riff` pair that
  reads `content/riffData.cdr` also reads this file (two frames on the sample:
  3 262 → 18 016 bytes of body, 164 → 884 bytes = 221-entry size table).
* **No streams.** There are no 16-byte indirection descriptors and no
  `data/*.dat` entries: every payload (`loda`, `outl`, `trfd`, …) is an inline
  leaf, so the reader falls back to slicing `riff.bytes`.
* **`DISP` is an 8-bit DIB.** 4 bytes of chunk-local header, then a
  `BITMAPINFOHEADER` (`128 × 128`, `biBitCount 8`), a 256-entry `BGR0` palette
  and 16 384 index bytes — 17 452 in total. It is a thumbnail of the **drawing**
  (the longest content side fills the frame, white margins on the other axis),
  not of the page, and there is only one for the whole document.
* **No `metadata.xml`.** `mcfg` on the sample is a 4 088-byte config blob whose
  first words are `0, 50000, 200000, 15, 1` — not a page rectangle in
  `1/254000 mm`, so the page size cannot be taken from it. When nothing else
  says otherwise the reader frames each page around its object boxes plus a
  10 % margin (`_framePagesToDrawing`), which is what makes the export
  comparable with `DISP`.
* **Generation letter.** `CDRB` = CoreVersion 1100 under the arithmetic of §3.
  The payload layouts confirm a version ≥ 600: 32-bit coordinates and the
  positional `outl`/`fild`/`trfd` records described in §2.8.

### 2.8 Legacy payload layouts (CoreVersion < 1300) — Verified

The same fourccs carry a *different, positional* record before X5/X6. All
offsets below are from the payload start (`CDRParser::readOutl`, `readFild`,
`readTrfd` for `m_version < 1300`).

`outl` (140 B on the sample):

| offset | field |
|--------|-------|
| `0x00` | `u32` outline id |
| `0x04` | `u16` line type, `u16` caps, `u16` join, `u16` 0 |
| `0x0C` | `i32` width in `1/254 000 mm` (762 = 0.216 pt hairline) |
| `0x10` | `u16` stretch (×1/100), `u16` 0 |
| `0x14` | `i32` angle (`π / 180 000 000` rad) |
| `0x4C` | colour: `u16` model, `u16` palette, `u32` 0, `u32` CMYK value |
| `0x58` | 16 B reserved, `u16` dash count, dash array, marker ids |

`fild`: `u32 fill id`, `u16 fill type`, `u16` 0 — and for a solid fill
(type 1) the same 12-byte colour block at `0x08`. An **8-byte** record is
`id + type 0`, i.e. an explicit "no fill" (what all four marks use).

`trfd`: `u32 size`, `u32 num_args`, `u32 args_offset` (0x10), then the argument
offset table — the word at `0x0C` is `0xFFFF` filler. Each argument is
`u16 type` + 6 filler bytes, and a type `0x08` argument carries the 6 × `f64`
matrix (identity at `0x20` on the sample). Values are page units, as in the
modern layout, so no scaling is applied.

---

## 3. Version model

`cdr:CoreVersion` (metadata) and the RIFF form letter describe the same thing:
the *format generation*. The fourth letter is a counter, and minor revisions
consume letters that main-line products skip.

| CoreVersion | Product | RIFF form | Layout |
|-------------|---------|-----------|--------|
| 1500 | X7 | `CDRF` | legacy |
| 1600 | X8 | `CDRG` | modern |
| 1700 | 2017 | `CDRH` | modern |
| 1800 | 2018 | `CDRJ` | modern |
| 1900 | 2019 | `CDRK` | modern |
| 2000 | 2020 | `CDRL` | modern |
| 2100 | 2021 | `CDRM` | modern |
| 2200 | 2022 | `CDRN` | modern |
| 2300 | 2023 | `CDRO` | modern |
| 2400 | 2024 | `CDRP` | modern |
| 2430 | 2024 SP1 | `CDRQ` | modern |
| 2500 | 2025 | `CDRR` | modern |
| 2510 | 2025 update | `CDRS` | modern |
| 2600 | 2026 | `CDRT` | modern |

**Verified** by one sample per row (`Лист А4 … версия файла 15..26`).
Extrapolation is deliberately *not* performed: `CoreVersion 2440` does not
exist in the corpus, and guessing `CDRR` for it would collide with 2500. The
library keeps the letter found in the file instead.

`vrsn` is encoded differently per generation (**Verified**):

* modern — immediate indirection record, `size == 2`, `offset == CoreVersion`
  (e.g. `0x00000A28` = 2600);
* X7 — a real 2-byte leaf `DC 05` = 1500.

---

## 4. RIFF layer

Standard RIFF grammar, little-endian, with two Corel specifics.

```text
char id[4]           // 'RIFF', 'LIST' or a leaf FourCC
u32  size            // payload size (form type included for RIFF/LIST)
u8   payload[size]
pad  to even         // odd sizes get one pad byte
```

* `RIFF` and `LIST` payloads begin with a four-character **form type**
  (`CDRT`, `page`, `gobj`, `layr`, `obj `, `lgob`, `trfl` …).
* The root form type is `CDR?`, fourth letter = generation (§3).

**Tolerances (Verified against real files):**

* Several files declare a root size a few bytes larger than the buffer; sizes
  are clamped and reported, not fatal.
* `LIST cmpr` in X7 hides non-FourCC bytes; walking stops there and records a
  warning.
* Unknown leaf sizes are kept raw: unknown bytes always survive a write.

### 4.1 Stream indirection — the 16-byte descriptor

Almost every leaf carries a 16-byte payload that is **not** data but a pointer
into a `content/data/*.dat` stream (**Verified** on 181 leaves of `test.cdr`,
plus every other sample):

```text
u32 stream_id     // index into dataFileList.dat, or 0xFFFFFFFF
u32 size          // payload length inside the target stream
u32 offset        // byte offset inside the target stream
u32 reserved      // 0 in the corpus
```

* `stream_id == 0xFFFFFFFF` ⇒ **immediate**: `offset` *is* the value and `size`
  its width in bytes (`vrsn`, `flgs`, `usdn`, `spnd`).
* `offset + size` must stay inside the target stream — every corpus descriptor
  satisfies this (checked for all samples).
* Payloads are referenced by `(stream, offset, size)` only: **there is no length
  field to fix up**, which is why in-place, equal-size edits are safe and
  growth is not (§10).

---

## 5. Document tree

Modern `root.dat` skeleton (**Verified** on every modern sample):

```text
RIFF 'CDRT'
├── LIST 'doc '
│   ├── vrsn, mcfg, pref, ptrt          (document config; mcfg/pref partly unknown)
│   ├── LIST 'filt' → fild              (fill style resources)
│   ├── LIST 'outl' → outl              (outline style resources)
│   └── LIST 'font' → font              (font table, data1.dat)
├── LIST 'page'                          (one per content page)
│   └── LIST 'gobj'
│       └── LIST 'layr'                  (one per layer)
│           ├── flgs, spid
│           ├── LIST 'lgob' → loda       (layer name + properties)
│           └── LIST 'obj ' / LIST 'grp'
│               ├── flgs                 (immediate flags)
│               ├── spid                 (16-byte object GUID)
│               ├── bbox, obbx           (16 B quad / 32 B double quad)
│               ├── usdn                 (immediate document-order id)
│               ├── txsm, stlt, spnd, txtj   (text objects)
│               └── LIST 'lgob'
│                   ├── loda
│                   ├── ftil             (fill transform, 48 B, identity on corpus)
│                   └── LIST 'trfl' → trfd
└── LIST 'page' 'master' (masterPage.dat)
```

Notes:

* `bbox` / `obbx` are **siblings of `lgob`**, not children — a frequent parsing
  mistake.
* `LIST 'grp'` nests `LIST 'obj '` children; a group's own `trfd`/`bbox` apply
  to the children (verified `re13` → `re24`).
* **Likely:** `LIST 'lnkg'` can represent a linked group with `obj` children,
  as in the real X8 files `BAJU.cdr` and `BANNER.cdr` from `oneight2/uniga`;
  LibreOffice/libcdr also treats `lnkg` as a group. An `lnkg` without drawable
  children may instead describe a layer, so it must not become an empty object.
  Rendering and transforms for linked groups need further differential testing.
* Layer order inside `layr` is not document order; objects are ordered by
  `usdn` (immediate counter).
* `masterPage.dat` contains `Направляющие` (guides), `Рабочий стол` (desktop)
  and `Сетка` (grid) layers; its objects are guide lines, not drawables.

---

## 6. Coordinates and units

| Quantity | Unit | Evidence |
|----------|------|----------|
| Page/object geometry | `1/10 000 mm` = 0.1 µm | Verified (`re02`: 500 000 units = 50 mm) |
| Outline width | page units; `pt = raw × 72 / 254 000` | Verified (`1764` = 0.5 pt, `14 111` = 4 pt) |
| Angles | micro-degrees (ellipse rotation) | Likely |
| Font size | points (`stlt` stores page units) | Verified (`re19` = 12 pt) |
| Metadata page size | `1/10 000 mm` (`<cdr:PageWidth>2100000`) | Verified |

Axes: CDR is **Y-up**. The corpus places the **page origin at the page centre**
— a 100 × 100 mm circle "in the middle of an A4 page" has the bbox
`(-50, -50) … (50, 50)` (**Verified**, matches `previews/page1.png` pixel
measurements). Some documents use a bottom-left origin, so SVG export exposes
`origin: 'center' | 'bottom-left'`.

Object transform (`trfd`), verified on the differential corpus:

```text
x' = xx·x + xy·y + tx
y' = yx·x + yy·y + ty      (page units, 6 × f64 at 0x28)
```

Corel may **re-express** geometry when rotating: `re12` (45° rotation of
`re02`) stores a sheared matrix (`scaleX 0.567, scaleY 0.358`, `atan2(yx,xx) =
45°`). Decompose with QR (`matrixDecomposition`) rather than assuming
`hypot` scales are 1.

**Writing** a rotation is simpler than reading one: a pure rotation
(`xx = cos θ, xy = −sin θ, yx = sin θ, yy = cos θ`, `θ` counter-clockwise in page
space) together with a proper `bbox` is what this library emits, and the result
re-reads correctly. The translation is not the bbox centre: local geometry hangs
*below* the object origin (`x ∈ [0, w]`, `y ∈ [−h, 0]`), so `tx, ty` is the
origin of the **untransformed** outline — for an unrotated rectangle that is
`(bbox.x, bbox.y + h)`, i.e. the top-left corner in page coordinates. A rotated
outline is placed by mapping its local corners through the matrix and shifting
so the axis-aligned extents land on the requested box (`rotatedExtents()` in
`src/model/build.js`; ellipses use `√((a·rx)² + (c·ry)²)` rather than the box
of the rectangle).

---

## 7. Payload catalogue

All decoders live in [`js/src/payload/`](../js/src/payload) (port of
[`rust/crates/cdr-dat/src/payload/`](../rust/crates/cdr-dat/src/payload)).

| Chunk | Size | Structure | Confidence |
|-------|------|-----------|------------|
| `bbox` | 16 B | `i32 x1, y1, x2, y2` (Y-up quad) | Verified |
| `obbx` | 32 B | tight quad + loose/control-point quad | Likely |
| `trfd` | 96 B | `u32 size`, 6 × `f64` matrix at `0x28`; pre-X5: argument table, matrix at `0x20` (§2.8). X3 (`CDRD`) records carry a `[u32 version][u32 size]` header before the `0x08` type word, and several matrix records **compose in table order** (placement, then flip) | Verified |
| `loda` | var | object/layer blob: header, section table, geometry, inline JSON, UTF-16 names | Verified (see §8) |
| `ppdt` | 6 + 12×N B (32-bit) | Spline control points for `loda` type 38: `u16` count, 4-byte header, N pairs of `i32` coordinates, then N `u32` segment flags. A nonzero flag ends a segment; segments of 4+ points are clamped uniform cubic B-splines, shorter ones are lines or quadratics. Decoded to cubic Béziers. The 16-bit-coordinate form is not yet supported. Based on libcdr's format handling and real X8 `wisuda.cdr` / `BANNER.cdr` (oneight2/uniga); visual precision needs further verification | Likely |
| `fild` | 8+ B | style resource: `u32 fillId`, then a **tag chain** (`u32 id, u32 length`) until `id == 1`, then `u16 fillType` and its body: solid = `01 0C 00 00 00` + colour block, fountain = a stop table (§7.1). Older records put a `2400` tag + GUID in front of the chain. An 8-byte record is "no fill"; pre-X5 solid: type + colour at `0x08` (§2.8) | Verified |
| `outl` | 237 / 293 B | style resource: same tag chain, then `u16 lineType, u16 caps, u16 join, i32 width, u16 stretch, [2], i32 angle, [46]`, colour block, `[16]`, dash table (§7.1) | Verified |
| `font` | var | `u32 fontId`, `u32 nameSlotBytes (64)`, 10 style bytes, UTF-16LE family slot, 6-byte gap, script slot, 3 × u32, PostScript slot | Likely |
| `stlt` | ≥ 128 B | text style: `u32 objectId`, font size as `u32` page units at `0x7C` (124). In X7 the document carries a `LIST stlt` whose body is **not** chunk-structured: after the `stlt` magic it holds a 60-byte-record table (`recordId → fillId`), a 12-byte-record table (`recordId → outlineId`), named style records (`[styleId, 0, 1, flag, u32 nameLen, UTF-16LE name, fillRecordId, outlineRecordId, …]`, e.g. `CorelDefaultID_5008`) and 32-byte child styles (`[1, styleId, parentId, 0, 0, 0, fillRecordId, outlineRecordId]`, a zero record id inherits that side). Objects point into it with `loda` argument `0xc8`. A second class of 52-byte records marked `2` (text styles in `tests.cdr`) is located but not decoded. The Corel 12 writer (`lion.CDR`) packs the head tables: fill records are 12-byte `[recordId, 0, fillId]` triplets, and its 28 child styles are byte-packed rather than word-aligned — with the X7 stride assumed, every child failed validation and the objects silently lost the 0.216 pt outline their style carries | Likely |
| `txsm` | var | story text: trailing `u32 length` + ASCII or UTF-16LE bytes; a mixed string keeps ASCII one byte per character (see §8.4) | Verified |
| `txtj` | var | `u32 header`, `u32 field` (81 on artistic text), UTF-16 code-unit table | Hypothesis |
| `spnd` | immediate | text/style index | Hypothesis |
| `spid` | 16 B | object GUID (hex + dashed form) | Verified |
| `flgs` | immediate | bit flags, `0x00010000` = master/desktop scope | Likely |
| `usdn` | immediate | sequential document-order id | Likely |
| `ftil` | 48 B | fill transform, identity on corpus | Likely |
| `ttil` | 48 B | tile transform of a pattern/texture fill: the same 6 × `f64` affine as `ftil` (identity wherever seen). Understood but not painted yet — pattern fills are still rendered as their base colour | Verified (X3) |
| `Bitmaps.dat` | var | file header + `'RI'` bitmap records, BGR24 rows (see §7.2) | Verified |
| `olel` | 18 B | OLE object link: `u32` embedding number at +4 → the `Embedding N` storage of the document's `ole2` compound file. The object itself is a `loda` type code 10 with no geometry; the storage's presentation is what Corel paints | Verified (X4 business cards) |
| `ole2` | var | OLE2 compound file (MS-CFB): one `Embedding N` storage per embedded object, holding `CONTENTS` (the native object — a Photoshop `8BPS` stream on the corpus), `\x01Ole`, `\x01CompObj` and `\x02OlePres000` (a metafile envelope around the presentation DIB Corel draws, 900×500 BGR24 at 254 dpi on the corpus). The library carves that DIB and attaches it as the object's bitmap; `object.ole` names the storage, native magic and whether a presentation was found | Verified (X4 business cards) |

### 7.1 `fild` / `outl` — colour blocks and gradients (Verified on `colorBarR5`, `leftMark`)

Both style resources are structured records, and every colour inside them is a
12-byte, **model-tagged** block:

```text
u16 model   u16 palette   [4 reserved]   u32 value
```

`value` is four bytes whose meaning is decided by `model` — the same four bytes
are 0..100 in one record and 0..255 in the next, and model `0x05` is not CMYK at
all. This is the table [`CDRCollector.cpp`](https://github.com/LibreOffice/libcdr)
switches on:

| model | meaning | bytes in `value` |
|-------|---------|------------------|
| `0x00` | Pantone (CDR 1) | index into a fixed table |
| `0x01`, `0x02`, `0x15` | CMYK 100 | `c, m, y, k` as **0..100** |
| `0x03`, `0x11` | CMYK 255 | `c, m, y, k` as 0..255 |
| `0x04` | CMY | `c, m, y` |
| `0x05` | RGB | `b, g, r` — **blue first** |
| `0x06` | HSB | `h(lo), h(hi), s, b` |
| `0x07` | HLS | `h(lo), h(hi), l, s` |
| `0x08` / `0x09` | black & white / grey | one channel |
| `0x0b` | YIQ 255 | `y, i, q` |
| `0x0c`, `0x12` | CIELab | `L·100/255, a, b` (signed; `0x12` biases `a`/`b` by `0x80`) |
| `0x14` | registration grey | one channel, 0..100 |
| `0x19` | spot | `index | tint << 16` — needs the document palette |

Reading every model as CMYK is what makes a print colour bar render as mud: on
`colorBarR5.cdr` the 100 % cyan patch is stored as `(100, 0, 0, 0)` with model
`0x02`, i.e. 100 % — a 0..255 reading sees 39 %, and the file's RGB patches
(`0x05`) become inks that are not in the document at all.

**`fild` as written by X5 and later** (`CoreVersion >= 1300`):

```text
0x00 u32 fill_id
     tag chain: u32 id, u32 length — skip `length` while id != 1
     0x0C u16 fill_type          0 = none, 1 = solid, 2 = fountain, 7 = pattern
     [13]  reserved (1300 tag, a counter, the colour marker)
     solid:    01 0C 00 00 00 + colour block
     fountain: u8 type, [17], i16 edge offset, i32 angle, i32 centre x/y,
               [2], u32 mode, u8 mid point %, [1], u16 stops, [3],
               per stop: 01 0C 00 00 00 + colour block + [21] + u16 position %
```

Colour bars are the reason the stop table matters: `colorBarR5.cdr`'s tile is
`blue → 50 % white → blue`, which the two ends of a naive "from/to" gradient
cannot express. The stop stride Corel writes here is 45 bytes (libcdr assumes
22 for the whole 1300 family and reads every second stop out of the middle of
its predecessor), so the decoder measures the stride from the stop markers.

**`outl` as written by X5 and later:**

```text
0x00 u32 line_id
     tag chain: u32 id, u32 length — skip `length` while id != 1
     0x00 u16 line_type   u16 caps   u16 join
     0x06 i32 width       // 1/254000 mm; 762 = 0.216 pt, 1764 = 0.5 pt, 14111 = 4 pt
     0x0A u16 stretch %   [2]
     0x0E i32 angle       // π/180000000
     [46]
     0x40 colour block
     [16]
     0x8C u16 dash_count, dash_count × u16
```

The width used to be found by scanning for `01 00 00 00 82 00 00 00`, which
silently reports "no width" whenever a byte of that pattern differs —
`leftMark.cdr`'s crop-mark hairline (762 = 0.216 pt) is one. Walking the tag
chain cannot drift.

### 7.2 `Bitmaps.dat` — embedded rasters

Verified on `btm01` … `btm06` (10×10 red, 64×64 red, 256×256 red, 2000×1500
red, 64×64 checker).

The stream is a sequence of **sections**, each with its own 40-byte header:
a section ends at `sectionStart + 8 + totalBytes`, and the next section's
header follows immediately (verified on a 2026 poster whose placed photo
lives in section 2, behind the icon rasters of section 1). The declared
`bitmapCount` describes one section, not the stream. A masked raster is two
records: the colour record (24/32 bpp) directly followed by an 8-bpp record
of the same pixel size — its **transparency mask** (255 = opaque; the colour
pixels under a 0 mask are black). Such a mask is not an unsupported 8-bpp
image.

File header (40 bytes):

```text
0x00 u32 serial        // per-file counter, 328 … 333 in the corpus
0x04 u32 bitmapCount   // 1 on every sample
0x08 u32 signature     // 0x4955 = 'UI' little-endian
0x0C u32 totalBytes    // stream length - 8
0x10 u32 0
0x14 u32 32
0x18 u32 0
0x1C u32 0
0x20 u32 2
0x24 u32 255           // alpha slot?
0x28 → first record
```

Bitmap record (78-byte header, then pixels):

```text
0x00 [2] 'RI'
0x02 u32 bodySize        // bytes from the record start to end of stream
0x06 u32 0
0x0A u32 headerSize      // 78 → pixel data starts at record + 78
0x0E u32 imageCount      // 1
0x12 u32 planes          // 1
0x16 u32 width
0x1A u32 height
0x1E u32 compression     // 1 = none
0x22 u32 bitsPerPixel    // 24
0x26 u32 stride          // row bytes padded to a multiple of 4
0x2A u32 pixelBytes      // stride × height
0x2E u32 0
0x32 u32 resolutionX     // 0x002B40D5 on every sample
0x36 u32 resolutionY     // same value
0x3A u32 0
0x3E u32 64
0x42 … zeros up to headerSize
0x4E pixels: BGR24, rows bottom-up, padding bytes arbitrary
```

Verified invariants (five samples, 9 MB of pixels in total):

| Sample | Size | Stride | Pixel bytes |
|--------|------|--------|-------------|
| `btm01` | 10 × 10 | 32 (30 + 2 pad) | 320 |
| `btm03` / `btm06` | 64 × 64 | 192 | 12 288 |
| `btm04` | 256 × 256 | 768 | 196 608 |
| `btm05` | 2000 × 1500 | 6000 | 9 000 000 |

* Colour order is **BGR** on 24-bpp records; a solid red sample stores
  `00 00 FF`. 32-bpp records exist too: `test.cdr` holds a 2097 × 1107 plate
  whose bytes are **CMYK** (`C M Y K`, K = 0 across the image), which is why
  32-bpp is classified by sampling the fourth byte (see below).
* Rows are stored **bottom-up**: the checker sample's stored first row starts
  black while Corel's own `previews/page1.png` has a white top-left pixel.
* Row padding is **not zeroed** (`btm01` carries the ASCII run `YOrwea06c2` in
  its 2 padding bytes per row), so a writer must preserve the container instead
  of regenerating it.

Placement of a bitmap on the page is **not** stored in the record: the object's
`bbox` / `obbx` (1/10 000 mm quads) and its `trfd` matrix position the raster,
while the record only says how many pixels exist. The `loda` tail of a bitmap
object repeats the pixel size as a `u32` pair (`2000, 1500` on `btm05`,
`2097, 1107` at offset 36 of the geometry argument in `test.cdr`), so a writer
must keep that copy in sync with the record.

That pixel-size pair is also what links an object to its raster: a `loda` blob
with type code 5 gets `object.bitmap` set to the record whose dimensions match
(with a single record the answer is immediate).

32-bpp records carry four channels but no explicit colour-space flag: Corel
stores the raster in the document's colour space, so a CMYK document keeps K in
the fourth byte while an RGB document puts alpha there (and 24-bpp is always
BGR). `detectColorSpace()` samples the fourth byte — under 32 on nine pixels out
of ten means ink, above 240 means opaque alpha — and the object model exposes the
verdict as `bitmap.colorSpace`.

Still unverified: compressed records (`compression != 1`) and streams that hold
more than one record. The record walk is driven by the `'RI'` marker rather than
`bitmapCount`, and a count mismatch is reported as a warning instead of an
error — one Corel file per bitmap is the only layout the corpus proves.

Shared resources vs per-object appearance is important:

* `fild` / `outl` under `/doc/filt` and `/doc/outl` are **style resources**; the
  first record in `data1.dat` is the default style and is *not* the object's.
* The object's actual fill/outline lives inline in its `loda` blob (§8.3).

---

## 8. `loda` — the object blob

```text
u32 total_size        // == payload length (Verified on 918 corpus blobs)
u32 section_count     // N, number of sections
u32 directory_offset  // 20 on every blob in the corpus
u32 first_section     // offset of the first section body
u32 type_code @ 16    // 1 = rectangle, 2 = ellipse, 3 = path, 4 = text,
                      // 5 = bitmap, 20 = polygon, 22 = guideline (Verified)
u32 offsets[N + 1]    // section starts, the last entry == total_size
…                     // unlisted block (style ids)
section 0 … N-1       // the sections themselves
```

* The directory starts at `directory_offset` and holds **`N + 1`** absolute
  offsets; the last one is the payload size, not a section start. Verified on
  `re10` (N = 6, offsets `72, 88, 447, 451, 579, 583, 587`) and `re17`
  (N = 5, `64, 380, 384, 424, 428, 432`).
* `section_count` does **not** always agree with the entries a file lists, so a
  reader must treat it as a hint and bound-check every offset it uses.
* Names are UTF-16LE and may start at an **odd** byte offset (verified on
  `re14_layer2`), so name scanning must try both parities.

### 8.0 Rewriting the inline JSON (Verified by round-trip)

The inline appearance JSON is length-prefixed exactly like the rest of the
blob, which makes colour edits possible even when the digit count changes:

```text
u32 json_len          // sits immediately before the first `{`
{ … }                 // json_len ASCII bytes, no terminator
next section …        // its offset is a table entry that points past the JSON
```

Verified on `re10` (`json_len` 351 at `jsonStart - 4`) and `re02` (577): the
current library rewrites a colour, stores the new length, adds the delta to
`total_size` and to every directory entry that points at or past the JSON end.

Three details matter for re-serialization:

* the entries live at `directory_offset + i * 4` for `i = 0 … N` — **not** at
  `8 + i * 4`, which is where the header (`directory_offset`, `first_section`,
  `type_code`) sits. Shifting the wrong words silently corrupts the header
  while leaving the payload decodable enough to look fine.
* only entries whose value is **≥** the JSON end offset move; entries that
  point before it (or into the geometry block) stay untouched.
* the directory sits *before* the JSON, so every byte **after** the JSON must
  stay identical (only shifted by the delta). The writer checks that
  byte-by-byte, then re-decodes the result (kind, geometry, directory order,
  `json_len`) and refuses the payload otherwise.

### 8.1 Geometry section

The geometry section is found by taking the **last** `09 00 00 00` marker
(grouped objects may use `0A`/`0B` in the trailing half). Geometry is stored in
**local coordinates**; the scale comes from `trfd` (**Verified**):

| Type | Body | Notes |
|------|------|-------|
| path (3) | `u32 count`, `count × (i32 x, i32 y)`, then `count` flag bytes | absolute page units, see the flag table below |
| ellipse (2) | `i32 a`, `i32 b`, `i32 angle0`, `i32 angle1` | `a`/`b` are **local bbox extents**, not radii: `rx = |a|/2`, `ry = |b|/2`, `b` negative |
| rectangle (1) | `f64 v0`, `f64 v1`, `f64 scaleX`, `f64 scaleY`, then `0x0202` corner records (`f64` radius) | `|v0| × |v1|` is the local size |

Verification examples: `re18_rect_rounded` local 87.19 mm × scale 1.1469 = 100
mm; `re05_ellipse` local 48.42 mm × scale 0.826 = 40 mm.

The rectangle body is followed by the corner-radius slot: `f64` at tag + 44
(`body + 40`), a fraction of half the shorter side (`0.1` on `re18`, whose
100 mm square is drawn with a 5 mm radius). It is `0` on square-cornered
rectangles, so writing it is a single number and costs no bytes.

### 8.1.1 Path flags (Verified on re02, re06, re16, re17)

A path section is `u32 count` + `count × (i32 x, i32 y)` + `count × u8 flag`.
The section is **variable length** — this is the one geometry kind that cannot
be patched in place, because the section size, `first_section`, every later
directory entry and `total_size` all depend on the point count.

| Flag | Meaning | Seen in |
|------|---------|---------|
| `0x04` | start of an open contour | `re06`, `re16`, `re17` |
| `0x0C` | start of a closed contour (`0x04 | 0x08`) | `re02`, `re23` |
| `0x44` | straight segment endpoint (`0x40 | 0x04`) | `re02`, `re17` |
| `0x48` | closing point: a **copy of the first point** (`0x40 | 0x08`) | `re02` |
| `0xC0` | cubic control point | `re16` |
| `0x94` | cubic segment endpoint (`0x80 | 0x14`) | `re16` |
| `0x84` | cubic endpoint that ends an open path (`0x80 | 0x04`) | `re16` |

Bit `0x08` means "close the contour"; bits `0xC0` select the segment role
(`0x40` line, `0x80`/`0xC0` curve). Path coordinates are **absolute page units**
(1/10 000 mm) and the object matrix stays identity, unlike rectangles and
ellipses, whose geometry is local.

A straight line stores a zero-height box: `re06_line` has `bbox`
`(-0.0715, -40.0053, 0.0004, 80)`, so a horizontal or vertical line is a legal
object and must not be rejected as degenerate.

One `path` object holds **every subpath** of the element it came from: each
subpath starts with `0x04` (open) or `0x0C` (closed), and a hole is simply a
subpath wound the other way, filled by the even-odd rule. Emitting each subpath
as its own object fills holes solid.

**Finding the section.** Scan for the *last* `09 00 00 00` marker only as a
fallback: point data contains `09 00 00 00` whenever a coordinate equals 9
page units, so a marker scan can land inside the points. The directory is
authoritative — section `i` starts at `u32 @ directory_offset + i * 4` and its
first word is the tag (`0x09`, or `0x0A`/`0x0B` for grouped objects). Verified
on the whole corpus: `geometrySectionFromDirectory()` and the marker scan agree
on all 60 objects, and the directory fixes payloads that the scan gets wrong.

### 8.2 Inline JSON

`loda` embeds a compact JSON appearance block, immediately preceded by its
`u32` byte length:

```text
… 34 01 00 00 {"fill":{…},"outline":{…},…}
        ^ 308 = length of the JSON text
```

Fill block:

```json
"fill": {
  "overprint": "0",
  "primaryColor": "CMYK100,USER,255,0,0,0,100,00000000-0000-0000-0000-000000000000",
  "secondaryColor": "CMYK,USER,0,0,0,0,100,00000000-0000-0000-0000-000000000000",
  "type": "1"
}
```

Fountain (gradient) block — verified on `samples/test.cdr`:

```json
"fill": {
  "angle": "306.4110150000000203363015316426753997802734375",
  "fillName": null,
  "overprint": "0",
  "primaryColor": "CMYK255,USER,0,0,0,255,100,cccd19cb-…",
  "secondaryColor": "CMYK,USER,0,0,0,0,100,00000000-…",
  "type": "2"
}
```

* `type` is `"0"` (no fill), `"1"` (solid) or `"2"` (fountain).
* `primaryColor` is the ramp at offset 0, `secondaryColor` at offset 1; both use
  the same colour grammar as a solid fill.
* `angle` is ASCII decimal degrees, counter-clockwise from +X **in page space**
  (y up). The ramp grows along that direction: 306.411° → `cos = 0.594`,
  `sin = -0.808`, i.e. towards the lower right, which is the diagonal of the
  85.35 × 59.14 mm tiles in `test.cdr` (measured 325°–335° on Corel's own
  preview, ASCII rounding included).
* Only two stops are stored in the JSON of the corpus; a radial/conical fountain
  (Corel's `type` `"3"`/`"4"`) never appears here, and a **bitmap** fill shows
  up as `type "0"` on an object whose `loda` `typeCode` is 5 (see §12).

Outline block:

```json
"outline": { "color": "CMYK255,USER,0,255,255,0,100,cccd19cb-…", "overprint": "0", "width": "10000" }
```

Two different outline blocks appear in a document:

* **object payloads** in the original synthetic corpus often carry only
  `color`, `overprint` and `width`; real X8 documents can also include the
  full outline properties directly in an object's JSON;
* **style payloads** (the long one, 733 bytes in `re10`/`re17`) carry the full
  property set: `angle`, `aspect`, `behindFill`, `dashAdjust`, `dashDotSpec`,
  `dotLength`, `endCaps`, `joinType`, `justification`, arrow ids, `matrix`,
  `miterLimit`, `scaleWithObject`, `screenSpec`, `shareArrow`, `type`,
  `variableAttributes`.

The writer can only change properties present in its chosen template:
`applyAppearance()` rewrites these keys **only where they are present** and
`buildShapeDocument()` warns when an SVG stroke asks for caps the template
cannot store. On reading, `behindFill: "1"` is retained as
`stroke.behindFill` and exported as SVG `paint-order="stroke fill"`. Real X8
files from `oneight2/uniga` contain this flag on both text and shapes; it does
not imply that all text or shapes use behind-fill order.

Enum values follow Corel's numbering, which is also what the binary `outl` chunk
uses (`libcdr` maps 1 → round, 2 → square for caps and 1 → round, 2 → bevel for
joins, everything else → butt / miter):

| field | 0 | 1 | 2 |
|-------|---|---|---|
| `endCaps` | butt | round | square |
| `joinType` | miter | round | bevel |

`miterLimit` is a plain ASCII number (`"5"` is Corel's default, SVG's is 4).

**Verified colour rules (corpus):**

* A fill is *applied* only when `fill.type == 1` (solid). Objects that carry the
  colour slots but no `type` (`re02`, `re21`, `re22`) are **unfilled**.
* Colour models: `CMYK,USER` (channels 0..100), `CMYK100,USER` and
  `CMYK255,USER` (channels 0..255), `RGB255,USER` (0..255 RGB). Channels
  are normalised to 0..255 in their respective colour spaces; RGB fills,
  outlines and gradient endpoints remain RGB. Real X8 `BANNER.cdr` and
  `wisuda.cdr` (oneight2/uniga) contain solid RGB fills. Inline `SPOT` colours
  can embed process-colour alternatives after their palette, index, tint and
  name. The reader preserves that spot identity on the chosen alternate and
  diagnostics report objects with spot colours, non-100% tint and missing
  alternatives. SVG approximates a CMYK spot tint by scaling the stored CMYK
  alternate channels before colour conversion; RGB alternate tints remain
  unapplied. This is not accurate spot-ink or paper simulation (libcdr leaves
  tint as a TODO). This diagnostic covers inline solid fill, gradient endpoints and
  outlines, not every binary palette or gradient stop.
* `outline.width` is ASCII page units; `"0"` means no stroke.
* The trailing UUID is the palette/style id, preserved verbatim.

Consequences for the object model: `re03` cyan `255,0,0,0`, `re04` magenta
`0,255,0,0`, `re05` black, `re21` red stroke `0,255,255,0`.

### 8.3 `loda` argument table (verified against `libcdr`)

The blob is not only a directory plus sections: the first five words are the
header of an **argument table**, and the geometry is just one argument in it.
`CDRParser::readLoda()` (libcdr) reads:

```text
u32 chunk_length        // == payload length
u32 num_of_args
u32 start_of_args       // offsets, relative to the blob start
u32 start_of_arg_types
u32 chunk_type          // 0x01 rect, 0x02 ellipse, 0x03 line/curve,
                        // 0x04 artistic text, 0x05 bitmap, 0x06 paragraph text,
                        // 0x14 polygon, 0x25 path, 0x26 spline
u32 offsets[num_of_args]  @ start_of_args
u32 types[num_of_args]    @ start_of_arg_types, stored **back to front**
```

Each argument starts at its offset and begins with a `u32` type tag:

| tag | meaning |
|-----|---------|
| `0x1e` (30) | geometry (rectangle / ellipse / path / text / bitmap / polygon) |
| `0x14` (20) | fill style id |
| `0x0a` (10) | line (outline) style id |
| `0x64` (100) | transform matrix (X4+; `trfd`) |
| `0xc8` (200) | style id |
| `0x2af8` (11000) | polygon transform |
| `0x1f40` (8000) | **fill opacity**: in legacy layouts, skip 10 bytes (`< 1300`) or 14 bytes, then `u16 / 1000`; wrapped `0x514` records store transparency percentage as `f64` at record offset 69 (req05, v15–v27) |
| `0x4aba` (19130) | page size |

Uniform opacity is decoded into `object.opacity`, retained in JSON, and exported
as SVG `fill-opacity` for shapes and text. The req05 files establish wrapped
uniform transparency for versions 15–27; modern inline JSON sometimes also
contains `uniformTransparency`, but does not reliably repeat every value.
The older per-mille layout still relies on upstream and synthetic tests.

Non-uniform transparency also occurs in inline JSON: `transparency.fill.type = 2`
in the real X8 `wisuda.cdr` and `BANNER.cdr` (oneight2/uniga) describes a
fountain-like effect with angle, scale and start/end transparency. The model
retains the entire descriptor as `object.transparency` and reports it in
`diagnostics().transparencyEffects`; it is **not yet rendered**. Other
non-uniform inline types are flagged separately. The meaning of all effect
parameters, binary-only effects and whether type 0 denotes disabled transparency
remain open.

### 8.4 Story strings (`txsm`) — mixed byte widths

The story text sits at the end of a `txsm` payload behind a `u32` length, but the
length counts **bytes**, not characters, and Corel writes the ASCII part of a
mixed string one byte per character while the rest stays UTF-16LE. The title of
`samples/test.cdr` is the clearest case:

```text
12 00 00 00                          length = 18 bytes
1c 04 30 04 3a 04 35 04 42 04        "Макет"  (UTF-16LE, 5 chars = 10 bytes)
20 43 4d 59 4b 20 41 34              " CMYK A4" (8-bit ASCII, 8 bytes)
```

Reading all 18 bytes as UTF-16LE yields `Макет䌠奍⁋㑁` — the tail turns into CJK
codepoints (`0x4320`, `0x594D`, …). `decodeTxsm()` therefore splits the run at the
first even offset where a printable-ASCII tail of at least four bytes starts and
contains a space, decodes the head as UTF-16LE and the tail as Latin-1, and
labels the result `encoding: 'mixed'`.

Behind the story's NUL terminator, modern writers pad the blob with extra
zero bytes (a 2026 poster uses four), so the trailing frame must be matched
against the last **non-zero** byte of the payload. That matters beyond
tidiness: the loose fallback scan requires a letter, so a digit-only story
(`"24/7"` in that poster) is recoverable *only* through the exact frame —
without it the object renders as an empty white box with no warning.

### 8.5 Layer names

Layer names are UTF-16LE strings at the end of the layer's `loda` payload,
sometimes at an odd offset. Heuristic scoring (Latin/Cyrillic letters, spaces,
rejection of `U+0500+`, CJK, Hangul ranges) extracts the corpus names
`Направляющие`, `Слой 1`, `Слой 2`, `Рабочий стол`, `Сетка`, plus English
defaults (`Layer 1 … Layer 5`, `Desktop`, `Grid`).

---

## 9. Differential pairs (the verification backbone)

Corel itself is the oracle: the corpus contains files that differ by exactly
one operation. The library's editor must reproduce the second file from the
first.

| Base | Edit | Reference | Result |
|------|------|-----------|--------|
| `re02_rect` | translate +10 mm | `re11_rect_moved` | `trfd.tx +100 000` units, bbox shifted — exact |
| `re02_rect` | rotate 45° | `re12_rect_rotated45` | `tx/ty` and bbox exact; stored matrix differs (Corel re-expresses geometry) |
| `re02_rect` | scale ×2 | `re23_scale_2x` | `xx = yy = 2`, bbox doubled about the centre — exact |
| `re13_group` | translate +10 mm | `re24_group_moved` | group and both children shifted — exact |
| `re03` fill cyan | fill magenta | `re04_rect_fill_m100` | inline JSON channels `255,0,0,0` → `0,255,0,0` |
| `re02` | rotate 45° | render of `previews/page1.png` | SVG AABB `(50+30)/√2` — matches |

Method: bytes → decode → patch → `write()` → reopen → compare against the
reference file, with a tolerance of 1 page unit (0.1 µm) on floats.

---

## 10. Editing model

Why edits are byte-surgical instead of "rebuild the document":

1. Payloads are addressed by `(stream, offset, size)`. There is no free space
   and no relocation table.
2. `loda` contains its own offset table and a length-prefixed JSON block; a
   length change invalidates every following offset in the same blob.
3. The ZIP layer is lossless only when untouched entries are re-emitted
   verbatim.

Therefore the editor supports **equal-size, in-place** writes:

| Operation | Bytes touched | Constraint |
|-----------|---------------|------------|
| translate / rotate / scale | 48 B matrix in `trfd` + 16 B quad in `bbox` | none (fixed width) |
| fill colour | 4 ASCII numbers inside `loda` JSON | the `c,m,y,k` block must keep its total character count |
| outline colour | 4 ASCII numbers inside `loda` JSON | same |
| outline width | ASCII integer inside `loda` JSON | same digit count |

Errors are explicit (`EditError`) and name the constraint, e.g.
`outline colour must keep its width: "0,255,255,0" (11) → "255,0,0,0" (9)`.

A future writer could relocate payloads and repoint the 16-byte descriptor
(descriptors are fixed-width, so the RIFF tree never has to be resized), but
`loda`'s internal offsets would still need a structural re-encoder.

---

## 11. Rendering rules (SVG export)

Verified by rendering the corpus and comparing against Corel's own
`previews/page1.png`:

* Wrapper: `translate(W/2 H/2) scale(1 -1)` for a centre origin, or
  `translate(0 H) scale(1 -1)` for bottom-left.
* Object transform: `matrix(xx yx xy yy tx/10 000 ty/10 000)`.
* Primitives are emitted in **local** coordinates (`<rect>` width/height,
  `<ellipse>` `cx = rx, cy = -ry`), the matrix supplies the scale.
* Text is counter-flipped (`scale(1 -1)`) and sized in millimetres
  (12 pt → 4.2333 mm).
* Colours come from the normalised CMYK through a Neugebauer mix of the eight
  ink combinations (§11.1), calibrated on Corel's own previews — unless the
  document embeds its CMYK profile (`color/profiles/cmyk/*.icc`), in which
  case the profile's `A2B0` LUT is evaluated instead (`iccCmykTransform`:
  `mft1`/`mft2`, Lab or XYZ PCS, Bradford D50 → D65), the way CorelDRAW
  renders its own previews. On `tests3.cdr` (Coated FOGRA39) that halves the
  mean pixel error against the stored thumbnail (20.0 → 10.2).
* A bitmap object is drawn as `<image>` inside a locally Y-flipped group, filling
  its page box; the PNG is a 512-px box-filtered thumbnail embedded as a
  `data:` URI (`{ bitmaps: false }` turns the raster off, `maxBitmapPx` sizes it).
* A fountain fill becomes `<linearGradient id="grad-<id>" gradientUnits=
  "userSpaceOnUse">` in `<defs>`: the ramp axis is the projection of the
  object's **local** box onto the direction of `angle`, so the object matrix
  (rotation, scale) carries the gradient along unchanged. `primaryColor` /
  `secondaryColor` become stops 0 / 1.
* Objects without inline JSON (X7/X8, §2.5) take their fill/outline from the
  `fild`/`outl` style tables; everything else about them renders identically.

---

### 11.1 CMYK → sRGB, calibrated on the previews

The corpus carries no ICC profile body, so Corel's `previews/page1.png`
thumbnails are the only ground truth for the press conversion. They also show
that the conversion is **not one table**: every document names a press in
`color/color.xml` (`inClr:CmykProfileName`), and two of them print the same
100 % magenta almost 30 levels apart — `re04` (SWOP) as `236,38,143`, `re13`
(ISO Coated) as `229,9,127`.

`parseMetadata()` therefore exposes `metadata.colorProfile` (`cmyk`, `rgb`,
`grayscale`, `mode`, `intent`) and the ink tables are chosen per document
(`inkTargetsFor(profile.cmyk)`), falling back to the overall default for files
that name no press (X7/X8):

| ink | ISO Coated v2 (ECI) | U.S. Web Coated (SWOP) v2 | sample |
|-----|---------------------|---------------------------|--------|
| cyan 100 % | `0,160,227` | `0,175,239` | `re03` (ISO), corel yellow model |
| magenta 100 % | `229,9,127` | `236,38,143` | `re13`/`re24` (ISO), `re04` (SWOP) |
| yellow 100 % | `255,242,0` | `255,242,0` | CorelDRAW's CMYK yellow |
| black 100 % | `43,42,41` | `55,52,53` | `re05_ellipse.cdr` (SWOP) |
| cyan + yellow | — | `0,168,89` | plate of `test.cdr` |
| magenta + yellow | — | `237,50,55` | plate of `test.cdr` |
| cyan + magenta | — | `75,93,136` | plate of `test.cdr` |

39 of the 51 files are SWOP and 10 ISO Coated; 2 name no press at all (the X7
and X8 samples, which predate the block) and keep the default. The same block
also names the RGB profile (`sRGB IEC61966-2.1` everywhere) and the grayscale
ramp (`Dot Gain 15 %` for ISO, `20 %` for SWOP).

Two consequences:

* **Ink, not light, is interpolated.** The black ramp of `test.cdr` measures
  233 / 153 / 75 at 20 / 50 / 80 % ink — dot gain follows `t²(3-2t)`, not a
  straight line (which would give 204 / 153 / 102 at the ends of the same
  curve).
* **Overprint mixes, it does not subtract.** Cyan over yellow prints as a green
  `0,168,89`, while the textbook `255(1-c)(1-k)` model gives `0,255,255` for
  cyan and `0,0,115` for the pair. `cmykToRgb(color, targets)` therefore blends
  the eight ink combinations (white, C, M, Y, CM, CY, MY, CMY) trilinearly and
  applies black last as a darkening towards the press's black.

The `CM`/`CY`/`MY` corners of SWOP are measured from the three solid patches of
`test.cdr`'s plate, and they reproduce that plate to 3.8 % of its pixels
(±24 levels) — see the note below for why they are not fitted further. Without
`targets`, `cmykToRgb` uses SWOP, the profile 39 of 51 documents use.

> **Why the corners are measurements, not a fit.** Refitting `CM`/`CY`/`MY` to
> the plate takes the residual from 3.8 % down to 0.5 %, but it breaks the
> inverse: `rgbToCmyk255()` searches the same model, and a fitted corner turns
> pure red into a three-ink recipe (see `docs/JS-LIBRARY.md`, "Colours").
> Solid measurements keep `#ff0000` → `M 100 Y 100`, which is what Corel
> writes.

### 11.2 Fidelity across the corpus — measured

Every page render is compared with Corel's own thumbnail **at the thumbnail's
size** (181 × 256; both sides rasterised to that box so that resampling is not
mistaken for a conversion error). A pixel counts as matching when all three
channels are within 24/255. 51 documents:

| match | files | what is left |
|-------|-------|--------------|
| 100.00 % | 25 | nothing — pixel-identical |
| 99.5 … 100 % | 18 | anti-aliasing of sub-pixel strokes, text hinting |
| 99 … 99.5 % | 7 | hairlines: Corel snaps a 0.076 mm outline to one preview pixel, a resolution-independent SVG keeps it sub-pixel (`re22`/`re18` add a 0.216 pt outline) |
| 97 … 99 % | 1 | `test.cdr` (97.63 %): the embedded CMYK photograph and a bitmap, rendered through a profile we do not have |

Mean 99.78 %, minimum 97.63 %. Reading `inClr:CmykProfileName` is what closed
the last gap: `re13`/`re24` used to sit at 95.6 % because they were printed
through SWOP's magenta. The X7 sample (`CDRF`, CoreVersion 1500) and its
X8 sibling (`CDRG`, 1600) both land at 99.75 % after the style tables are read —
before §2.4/§2.5 they rendered as an empty page.

---

## 12. Open questions

| Area | Status | Notes |
|------|--------|-------|
| X7 body lowering | verified | chunk sizes come from the trailing `u32[]` frame; 167/167 chunks reconstruct (§2.4) |
| X7 appearance | verified | `loda` argument ids `0x14`/`0x0a` resolve through `fild`/`outl` (§2.5) |
| `cmpr` semantics | verified | two groups: a placeholder with empty frames, then the body frame + the size table; flags `0x00040001` are constant |
| `mcfg` / `pref` / `ptrt` | hypothesis | config blocks, first words only |
| `Bitmaps.dat` colour spaces | verified | 24 bpp is BGR, 32 bpp is CMYK when the fourth byte is ink and BGRA otherwise (`detectColorSpace`); streams hold several **sections** (own 40-byte header each) and masked rasters pair a colour record with a following same-size 8-bpp mask record rendered as alpha (`bitmapToRgba`); compressed streams stay unverified |
| `styles/document.cdss` | unknown | Corel style sheet, probably XML-ish |
| Layer ordering | likely | `usdn` order; layer z-order inside `gobj` not fully verified |
| `txtj` / `spnd` semantics | hypothesis | text-adjacent tables; story string is in `txsm` |
| ICC colour | unknown | `color/color.xml` + embedded profiles exist, not applied |
| Effects / blends / lenses | unknown | not present in the corpus |
| Fountain fill | verified | `fill.type` `"2"` = two-stop linear gradient (§8.2); read as `object.fillGradient`, written as `<linearGradient>` (CDR → SVG) and as the JSON block (SVG → CDR). Radial/conical fountains are not observed in the corpus and stay flat |
| Bitmap objects (`typeCode` 5) | verified | `test.cdr` object 10 (the green/red plate) is a bitmap: `loda` type code 5, `spid` GUID, `ftil` and `content/data/Bitmaps.dat`. The record is matched by the pixel-size pair in the geometry argument (at an arbitrary even offset — a 2026 file puts it at 882, so the scan steps by 2), and the exporter draws it as `<image>` filling the object's page box; a rotation in `trfd` is still ignored |
| Guides (`typeCode` 22) | verified | `tests2.cdr` (X7, 4 pages) has 40 objects with chunk type `0x16`, all on layers called `Guides`: hairlines `0.0004 × 45.72` mm at x = −105, −8, 91 and 191 mm, stroked `rgb(0,0,255)`, with an `outl` style reference and **no** geometry section. They are report-only: `kind: 'guide'`, counted in `diagnostics().guides`, never exported, and *not* counted as `unsupported` — a guide is understood, it just is not printed, which is what Corel's own thumbnail shows too |
| Polygon objects (`typeCode` 20) | verified | `test.cdr` object 12 (the orange triangle) is chunk type `0x14`. `parsePolygon` reads the base point list at `0x1e` and `readPolygonTransform`'s `numAngles / nextPoint / rx / ry / cx / cy` at `0x2af8`, rotates the side `numAngles` times and lays the result into the object's local space; the exported triangle's ink box matches Corel's preview to within the 1 mm stroke width |
| Fill opacity argument | verified | `0x1f40`: `u16 / 1000` behind 14 bytes (≥ 1300) or 10 bytes (older), per libcdr's `readOpacity`; modern writers wrap the record (`0x514`/`0x640` tag + length) and store an `f64` **percent at record offset 69** instead — req05's ladder (Corel 15–27, 0/50/80 %) calibrates both, and the opaque object carries no argument at all. Decoded to `object.opacity`, exported as `fill-opacity` |
| Text size / weight | verified | The real typography of a text object lives in the `txsm` JSON character style (`character.latin.size` in raw units, `weight` 64 regular / 4096 bold, `italic` flag; Latin-1, UTF-16LE in v16) — the document `stlt` table's first record is a 12 pt default. Writers without that JSON (req06 v15) resolve through 60-byte `stlt` records at offset 124 (+4 behind the `stlt` magic), mapped `records[spnd % count]`. req06's ladder (12/24 bold/48 italic/18 pt + 14 pt paragraph) verifies all generations |
| Pattern / bitmap fills (`fild` types 7, 9, 10) | unknown | layout per libcdr's `readFild` (pattern id, tile size, two colours; tiles live in `patt`/`bmpf`); records are counted as `styles.fill.unsupported`, not painted |
| `loda` kinds 6 / 37 / 38 | likely | paragraph text, `readPath`, spline (upstream names); mapped to `text`/`path` kinds, geometry via the generic node reader |
| Coordinates before v600; Waldo container | unknown | upstream uses 16-bit coordinates for versions < 600 and a pre-RIFF Wald/Waldo container for Corel 1–2; our generation table starts at 10, so such files are out of scope and reported, not misread silently |
| Outline caps / joins | likely | enum matches the binary `outl` chunk, but per-object payloads carry no such key, so only style payloads can be edited |
| `dashDotSpec` / `dotLength` | unknown | dashed outlines exist as keys in every style payload (`"0"` in the corpus); the pattern grammar is undocumented, so dashes are reported, not written |
| Object JSON vs style JSON | likely | object payloads hold `color`/`width`, style payloads the full property set; whether CorelDRAW reads both is untested |

Anything unknown is preserved byte-for-byte and surfaced as `unknown[]` on the
object/page level, so no information is silently dropped.

---

## 13. How to verify a claim yourself

```bash
# Round-trip guarantee (byte identity) over the whole corpus
cd js && npm test

# Inspect a specific payload
node bin/cdr-js.js dump samples/re21_outline_red.cdr --chunk outl --stream page1.dat

# RIFF skeleton
node bin/cdr-js.js tree samples/test.cdr --depth 6

# Object graph with boxes and transforms
node bin/cdr-js.js objects samples/re13_group.cdr

# Render and compare against Corel's preview
node bin/cdr-js.js svg samples/re10_two_shapes.cdr -o /tmp/x.svg
```

## 14. External references

Nothing in Corel's documentation describes the payload layer, so every claim
above was checked against our own corpus and cross-read with the open-source
implementations. Useful sources, in the order they help:

| Source | What it is good for | What it is not |
|--------|---------------------|----------------|
| [`LibreOffice/libcdr`](https://github.com/LibreOffice/libcdr) (`src/lib/CDRParser.cpp`, `CDRContentCollector.cpp`) | the authoritative *reader*: section order, `readLoda` argument table, `outl` cap/join/dash fields, opacity argument, rectangle/ellipse layouts per version. Also run as a comparison oracle (`tools/oracle`) — knowledge reimplemented, no upstream code in this repository (it is MPL-2.0; this library is MIT/Apache) | no writer, no payload catalogue, no sample corpus (its `src/test/` only has unit-test C++) |
| [`kaitai-io/coreldraw_cdr.ksy`](https://github.com/kaitai-io/coreldraw_cdr.ksy) | a declarative second opinion on the same structures; handy for field order and for the `trfd` matrix (`type == 0x08` at `offs + 8` from X5 on) | derived from libcdr, so it repeats its blind spots |
| [`photopea/CDR-specification`](https://github.com/photopea/CDR-specification) | the clearest text on the **container**: RIFF, `vrsn`, `DISP`, `LIST cmpr` (two zlib parts + `CPng` header), `LIST stlt` | stops at the chunk level — `loda` is literally an empty section there, so it adds nothing about geometry or appearance |
| [uniconvertor `cdr_explorer/chunks.py`](https://sourceforge.net/p/uniconvertor/code/HEAD/tree/formats/CDR/) | chunk-name glossary (`contnr`, `rotate`, `gradient`, arg tags) | CDR 4-era, incomplete |
| CorelDRAW VBA/SDK enums | numbering of caps, joins, fill types, `trfd` flags | the stored values are the *old* enums, not the current API ones (kaitai's `fill_types` note) |

**Sample corpora.** There is no public, plain-file CDR test set on GitHub: the
few real drawings in public repositories (`PLLUG/pllug`, `rollends/…`,
`aqshal36/SaeStudioTools`, the uniconvertor "testing base") are all stored in
Git LFS, and the rest of what a `extension:cdr` search returns is Cadence ADS
layouts, CIDER test vectors, `.castor.cdr` mappers or FrontPage `_vti_cnf`
metadata — not CorelDRAW at all. Differential pairs made in CorelDRAW itself
(`samples/`) remain the only trustworthy oracle.

See also [`BinaryFormat.md`](BinaryFormat.md) and
[`FormatNotes.md`](FormatNotes.md) for the original research journal, and
[`JS-LIBRARY.md`](JS-LIBRARY.md) for the implementation built on this spec.
