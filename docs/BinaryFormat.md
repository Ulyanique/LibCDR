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

### Form type version letter — Likely

Across the current corpus, `learn` observed RIFF form types:

`CDRH` `CDRJ` `CDRK` `CDRL` `CDRM` `CDRN` `CDRO` `CDRP` `CDRQ` `CDRR` `CDRS` `CDRT`

**Likely:** the 4th character encodes a CorelDRAW generation / file-format revision
(incremental letter). `test.cdr` (AppVersion 2620) uses `CDRT`.

Do **not** hardcode a single accepted form type in parsers — accept `CDR*` and
record the letter as `format_revision`.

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
| `fild` | `data1.dat` | solid CMYK `u8×4` after `01 0C` color header; short records = none | **Likely** |
| `outl` | `data1.dat` | width → pt; CMYK after `01 0C` (`re21` red) | **Likely** / color **Hypothesis** |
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
