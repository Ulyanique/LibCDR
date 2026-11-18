# Chunk reference

Living table of RIFF FourCC identifiers observed in ZCF `.dat` streams.

| FourCC | Container | Status | Meaning |
|--------|-----------|--------|---------|
| `RIFF` | root | Verified | Standard RIFF form |
| `LIST` | nested | Verified | Standard LIST |
| `CDRT` | form type | Verified | CorelDRAW RIFF form type |
| `fver` | leaf | Likely | Format version |
| `vrsn` | leaf | Likely | Version |
| `page` | LIST type | Likely | Page node |
| `layr` | LIST type | Likely | Layer node |
| `obj ` | LIST type | Likely | Object node |
| `gobj` | LIST type | Hypothesis | Graphics object group |
| `bbox` | leaf | Likely | Size-16 indirection → stream region (bbox payload TBD) |
| `obbx` | leaf | Hypothesis | Size-16 indirection |
| `trfl` / `trfd` | LIST/leaf | Hypothesis | Transform list / size-16 descriptor |
| `ftil` | leaf | Verified | Fill **transform**: 6 × `f64` (`CDRParser::readFtil`), not a colour |
| `loda` | leaf | Likely | Size-16 indirection to object data in stream |
| `vrsn` | leaf | Verified | Immediate CoreVersion in `offset` field |
| `bmp` | leaf | Verified | Descriptor for `Bitmaps.dat` (`size` = file length) |
| `font` | leaf | Verified | Size-16 → `data1.dat` (UTF-16 font name observed) |
| `cmpr` | LIST type | Verified | Block container: `CPng` zlib frames preceded by `u32` (compressed, inflated) pairs, followed by the size-table frame (§2.3, §2.7) |
| `CPng` | inside `cmpr` | Verified | Frame header: `'CPng'`, `0x00040001`, then a zlib stream |
| `DISP` | leaf | Verified | Container preview: 4 bytes, `BITMAPINFOHEADER`, palette, indices — an 8-bit DIB of the drawing (§2.7) |
| `iccp` / `iccd` | LIST / leaf | Verified | Embedded ICC profile (no `metadata.xml` needed) |
| `osfp` | leaf | Verified | OS/print flags (opaque, preserved) |
| `sumi` | leaf | Verified | Document summary info (opaque, preserved) |
| `INFO` / `IKEY` / `ICMT` | LIST / leaves | Likely | Keywords / comment |
| `fild` | leaf | Verified | Fill style resource (id + type + colour); 8 B = "no fill" (§2.8) |
| `outl` | leaf | Verified | Outline style resource (id, width, colour); positional before X5 (§2.8) |
| `otlt` | LIST type | Verified | Outline style table |
| `filc` | LIST type | Likely | Fill style table |
| `lgob` | LIST type | Verified | Logical object: `loda` (+ `ftil`, sub-objects) — the X3–X6 spelling of an object |
| `mcfg` | leaf | Hypothesis | Document config: not a page rectangle on `targetMark.cdr` (§2.7) |
| `others` | — | Unknown | See `cdr-lab learn` output |

Populate this table only after evidence reaches at least **Likely**.
