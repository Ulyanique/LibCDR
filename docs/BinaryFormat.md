# Binary format notes (ZCF / RIFF)

Confidence labels: **Verified** · **Likely** · **Hypothesis** · **Unknown**

## Container

### MIME type — Verified

```
application/x-vnd.corel.zcf.draw.document+zip
```

Observed in all current `samples/*.cdr`.

### ZIP layout — Verified

Standard ZIP local headers (`PK\x03\x04`). `mimetype` stored first (often uncompressed).

Writer (`cdr rewrite` / `cdr pack`): keeps entry payloads; forces `mimetype` first +
`CompressionMethod::Stored`. ZIP framing (timestamps / deflate bytes) may differ.

### `content/dataFileList.dat` — Verified

Newline-separated list of basenames under `content/data/`:

```
Bitmaps.dat
data1.dat
masterPage.dat
page1.dat
```

## RIFF streams

### Root signature — Verified

### Which `.dat` files are RIFF?

| File | Format | Status |
|------|--------|--------|
| `content/root.dat` | RIFF `CDR*` | **Verified** |
| `content/data/pageN.dat` | Non-RIFF, starts with 16-byte GUID-like header | **Likely** |
| `content/data/masterPage.dat` | Non-RIFF, GUID-like header | **Likely** |
| `content/data/data1.dat` | Structured binary, not RIFF | **Likely** |
| `content/data/Bitmaps.dat` | Large blob / tables | **Unknown** |

`root.dat` begins with:

```text
offset 0:  'R' 'I' 'F' 'F'
offset 4:  u32 LE size
offset 8:  'C' 'D' 'R' '?'   // revision letter
```

Form type **`CDRT`** (and siblings) — Verified FourCC family.

### Form type version letter — Verified

The 4th character of the RIFF form type (`CDRF`..`CDRT`) encodes the **file-format
generation** and is deterministically selected by the `cdr:CoreVersion` metadata
value (verified across the whole version corpus, samples «версия файла 15..26»):

| CoreVersion | Product | RIFF form |
|-------------|---------|-----------|
| `1500` | X7 | `CDRF` |
| `1600` | X8 | `CDRG` |
| `1700` | 2017 | `CDRH` |
| `1800` | 2018 | `CDRJ` |
| `1900` | 2019 | `CDRK` |
| `2000` | 2020 | `CDRL` |
| `2100` | 2021 | `CDRM` |
| `2200` | 2022 | `CDRN` |
| `2300` | 2023 | `CDRO` |
| `2400` | 2024 | `CDRP` |
| `2430` | 2024 SP (24.3) | `CDRQ` |
| `2500` | 2025 | `CDRR` |
| `2510` | 2025 update (25.1) | `CDRS` |
| `2600` | 2026 | `CDRT` |

The letter is a **format-generation counter**, not a simple function of the
user-facing product version: minor format revisions (`24.3`→`Q`, `25.1`→`S`)
consume intermediate letters that main-line versions otherwise appear to skip
(`18`→`J` skips `I`, `25`→`R` skips `Q`, `26`→`T` skips `S`).

Do **not** hardcode a single accepted form type in parsers — accept `CDR*` and
record the letter as `format_revision`. Implementation: `cdr_dat::format_version`
(`FormatVersion`, `form_type_for_core_version`, `core_version_for_form_type`),
`RiffFile::format_version`.

### Container layout difference at CoreVersion 1500 — Verified

CorelDRAW X7 (CoreVersion `1500`, form `CDRF`) uses a **different** ZCF layout:

- RIFF stream lives in `content/riffData.cdr` (not `content/root.dat`).
- There is **no** `content/data/` directory and **no** `content/dataFileList.dat`,
  so the stream-indirection model is absent.

All `CDRG`+ versions (v16+) use the modern layout: `content/root.dat` + payload
streams under `content/data/` resolved via `content/dataFileList.dat`.

### Size-16 leaf chunks — Verified layout

Almost every leaf FourCC in `root.dat` (`bbox`, `spid`, `loda`, `trfd`, …)
has `size == 16`.

#### Record layout — Verified

```text
u32 stream_id
u32 size
u32 offset
u32 reserved      // usually 0
```

Implemented as `IndirectionRecord` in `cdr-dat`.

#### Stream id mapping — Verified

`stream_id` is an **index into `content/dataFileList.dat`** (basenames under
`content/data/`). Immediate sentinel `0xFFFFFFFF` is the exception.

Examples:

| Sample | dataFileList | stream 0 | stream 1 | stream 2 | stream 3 |
|--------|--------------|----------|----------|----------|----------|
| `test.cdr` | Bitmaps, data1, masterPage, page1 | Bitmaps | data1 | masterPage | page1 |
| `re03_*.cdr` | data1, masterPage, page1 | data1 | masterPage | page1 | — |

Do **not** hardcode `2 → page1.dat`. Resolve via the file list.

### Payload decoding via indirections

When a size-16 leaf points into a stream, typed decoders may interpret the slice:

| FourCC | Stream | Layout | Status |
|--------|--------|--------|--------|
| `font` | `data1.dat` | id, name slot, style, UTF-16LE family / script / PostScript | **Likely** |
| `fild` | `data1.dat` | tag chain → `u16 fillType` → colour block (`u16 model, u16 palette, [4], u32 value`); models `0x01/02/03/05/11/14/15`… decide the scale and the colour space (see §7.1 of the spec); short records = none | **Verified** |
| `outl` | `data1.dat` | tag chain → `lineType, caps, join, i32 width, stretch, angle`, colour block, dash table; width is 1/254000 mm (1764 = 0.5 pt) | **Verified** |
| `loda` outline JSON | `pageN.dat` | `"outline":{color,width}`; width units = `outl` | **Likely** |
| `stlt` | `data1.dat` | font size `u32` @124 → pt (`12`/`36`) | **Likely** |
| `trfd` | page / master | 6×`f64` @ `0x28`: `xx,xy,tx,yx,yy,ty`; angle=`atan2(yx,xx)` | **Likely** |
| `loda` geom | page object | **last** `09` marker: path+flags / ellipse / rect+radius | **Hypothesis** |
| path flags | `loda` | `flag&0xC0` move/line/curve/control → SVG `M/L/C` | **Likely** |
| `txsm` + `stlt` | page / `data1` | story string + font size → `Object.text` / SVG `<text>` | **Likely** |
| `loda` | page / master / data1 | TOC; `type_code` 1=rect 2=ellipse 3=path | **Hypothesis** |
| `bbox` | `page*.dat` / `masterPage.dat` | 4×`i32` LE; object box size in mm via `/10000` | **Likely** |

### Page coordinate units — Likely

One unit = **0.1 µm** (`10_000` units/mm, `254_000` units/inch).

Evidence: `re02`→`re11` move +10 mm ⇒ `trfd.tx` +`100_000`; object `bbox` 500k×300k ⇒ 50×30 mm.
| other | — | raw bytes + UTF-16LE string scan | **Unknown** |

API: `cdr_dat::{decode_font, decode_bbox, decode_indirected_chunks, StreamBuffers}`.
`cdr inspect path.cdr:content/root.dat` prints decoded fonts/bboxes when sibling streams are present.

Unknown tails stay in `UnknownBytes` for round-trip safety.

### Chunk framing — Verified (RIFF standard)

```text
char id[4]
u32  size   // payload size
u8   data[size]
pad to even if size odd
```

`RIFF` / `LIST` payloads start with an extra FourCC form/list type.

### Observed top-level chunks in `root.dat` — Likely / Hypothesis

| FourCC | Status | Notes |
|--------|--------|-------|
| `fver` | Likely | File / format version block |
| `vrsn` | Likely | Version |
| `LIST`/`bmpt` | Hypothesis | Bitmap table |
| `LIST`/`doc ` | Hypothesis | Document settings (`mcfg`, …) |

Exact field layouts: **Unknown** — do not invent structs yet.

## Units in metadata — Likely

`cdrinfo:PageWidth` / `PageHeight` for A4 appear as `2100000` / `2970000`.
Likely micrometers (210 mm / 297 mm). Treat as **Likely** until cross-checked with page RIFF geometry.

## Embedded bitmaps — Hypothesis

Large `content/data/Bitmaps.dat` and `embed/embedding*` entries. High entropy regions suggest compressed image payloads. Structure TBD.

## Legacy CDR

Older non-ZIP CDR (RIFF-only, pre-ZCF) is **out of scope for Phase 1**.
The Document Graph and `cdr-dat` tools should still accept raw RIFF buffers when provided.
