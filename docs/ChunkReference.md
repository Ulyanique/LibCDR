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
| `ftil` | leaf | Hypothesis | Fill descriptor (size-16) |
| `loda` | leaf | Likely | Size-16 indirection to object data in stream |
| `vrsn` | leaf | Verified | Immediate CoreVersion in `offset` field |
| `bmp` | leaf | Verified | Descriptor for `Bitmaps.dat` (`size` = file length) |
| `font` | leaf | Verified | Size-16 → `data1.dat` (UTF-16 font name observed) |
| others | — | Unknown | See `cdr-lab learn` output |

Populate this table only after evidence reaches at least **Likely**.
