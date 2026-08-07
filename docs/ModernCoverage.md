# Modern CDR format coverage map

Live inventory of the **modern** CorelDRAW layout (`CDRT`, CoreVersion 2600).
This is the tracking document for the goal of **100% coverage of modern CDR**
before moving to older versions. Regenerate with:

```bash
python3 research/python/coverage_map.py 'samples/*.cdr'
```

Confidence labels follow the project conventions
(Verified / Likely / Hypothesis / Unknown).

## Corpus
- 25 differential samples `re01..re25` (CDRT / CoreVersion 2600)
- `samples/test.cdr` (rich: bitmaps, fonts, links)

## Leaf FourCCs (modern)

| FourCC | Status | Meaning |
|--------|--------|---------|
| `bbox` | Decoded | Object/page bounding box, 4×`i32` |
| `obbx` | Decoded | "other bbox": two 4×`i32` boxes (tight + control-point) — 32 bytes |
| `trfd` | Decoded | Affine transform, 6×`f64` @0x28 |
| `loda` | Decoded | Object data blob (geometry, fill, outline, font) |
| `txsm` | Decoded | Text story |
| `stlt` | Decoded | Style table (font size @124) |
| `spnd` | Decoded | Immediate style/spread index |
| `txtj` | Decoded | Text justification/inventory table |
| `fild` | Decoded | Fill descriptor (doc-level shared style) |
| `outl` | Decoded | Outline descriptor (doc-level shared style) |
| `font` | Decoded | Font table record |
| `fver` | Decoded | File-format version block |
| `vrsn` | Decoded | Version (CoreVersion, immediate) |
| `flgs` | Decoded | Immediate `u32` flags (page/layer/object) |
| `spid` | Decoded | 16-byte object id (GUID-like) |
| `usdn` | Decoded | Immediate `u32` sequential id (object order, 11,10,9,…) |
| `ftil` | Decoded | 6×`f64` fill transform (identity default), 48 bytes |
| `mcfg` | Partial | Document config block |
| `pref` | Partial | Preferences block |
| `ptrt` | Partial | Pointer/registry block |
| `bmp ` | Identified | Indirection to the whole `Bitmaps.dat` stream; container header parsed, pixel decode deferred (CH00031) |
| `lnkt` | Identified | 52-byte linked-resource record in `data1.dat`; semantics TBD (CH00031) |

## LIST form types (modern)

| LIST | Meaning | Notes |
|------|---------|-------|
| `doc` | document block | container for filt/otlt/fntt + config |
| `filt` | fill styles | holds `filc` → `fild` |
| `filc` | fill color group | |
| `otlt` | outline styles | holds `outl` |
| `fntt` | font table | holds `font` |
| `page` | one per stream | master + pageN |
| `gobj` | page objects container | |
| `layr` | layer | |
| `grp` | group | container for obj |
| `obj` | object | |
| `lgob` | logical object | holds loda/trfl/ftil + trfd |
| `trfl` | transform list | holds trfd |

## Coverage gap list (to close for 100%)

1. `flgs` — decode exact flag **bit semantics** per level. **Partial progress:**
   bit `0x00010000` = master/desktop scope (Verified across corpus); object-level
   `0x08000200` stable and unrelated to fill/outline; layer low bits
   (`0x0a`, `0x08`, `0x011a`, `0x015a`) TBD (CH00032).
2. `spid` — object id semantics (unique GUID? cross-ref to bmp/lnkt?).
3. `usdn` — sequential id ordering vs object graph order.
4. `obbx` — confirm control-point box vs tight box meaning (Likely, needs
   rotation/curve samples to prove).
5. `ftil` — fill transform semantics; distinguish from inline loda fill
   (identity on corpus; non-identity appears for gradient/pattern fills).
6. **`Bitmaps.dat` pixel decode — deferred**: Corel-proprietary raster encoding;
   needs controlled bitmap samples (see CH00031/CH00032). Container header parsed.
7. `mcfg`/`pref`/`ptrt` — document config/preferences/pointer blocks.
8. Deeper `loda` coverage (embedded bitmap fills, gradients, patterns).

### Coverage status (2026-08-07)

- Leaf FourCC kinds: **17/22 decoded (77%)**; `bmp`/`lnkt`/`mcfg`/`pref`/`ptrt`
  are structurally identified (container headers / indirections resolved) but
  not fully decoded. The only chunk whose payload semantics are entirely
  unknown is the Corel raster **bitmap pixel data** inside `Bitmaps.dat`.
- The `flgs`/`spid`/`usdn`/`obbx`/`ftil` chunks are now typed on the
  Document Graph (`Object::flags` / `usdn` / `obbx`), with `cdr-dat`
  decoders in `object_meta.rs` (see CH00030).
- `flgs` master/regular bit semantics documented (CH00032).

## Method
- Differential analysis on `re*.cdr` (vary one property, diff `root.dat` + streams).
- Cross-check every decoder with `research/python/*` tools against the Rust
  `cdr-dat` implementations.
- Promote status only with round-trip or multi-sample evidence.
