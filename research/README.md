# research/ — corpus analysis tooling

Standalone, dependency-free Python scripts that cross-check the `knowledge/`
YAML notes and `docs/FormatNotes.md` against the sample corpus in `samples/`.
They need no Rust toolchain — only Python 3.6+ (`zipfile`, `struct`).

These are **research aids**, not part of the library. Findings promoted from
these scripts must be reviewed and encoded into `knowledge/chunks/*.yaml` and
`docs/FormatNotes.md` before they count as library knowledge.

## Scripts

### `python/version_map.py`

Correlates each version-corpus sample (`samples/Лист А4 … версия файла N.cdr`,
N = 15..26) with its RIFF form-type letter and `cdr:CoreVersion` / `AppVersion` /
`BuildNumber` from `metadata.xml`.

```bash
python3 research/python/version_map.py
```

Output backs `knowledge/chunks/CH00025-format-version.yaml` and the
`cdr_dat::format_version` mapping (CoreVersion 1500→`CDRF` … 2600→`CDRT`).

### `python/analyze_cdr.py`

Opens any ZCF ZIP, lists `content/dataFileList.dat`, walks the RIFF tree of
`content/root.dat`, and tallies top-level leaf FourCCs and size-16 indirection
vs. immediate records. Useful for quick differential checks between samples.

```bash
python3 research/python/analyze_cdr.py 'samples/re02_rect.cdr' [--detailed]
```

### `python/decode_payloads.py`

Resolves size-16 indirection records against `content/dataFileList.dat`, then
decodes the referenced `fild` / `outl` payload slices. Used to cross-check
`cdr_dat::decode_fild` / `decode_outl` across the corpus (see CH00026).

```bash
python3 research/python/decode_payloads.py 'samples/re*.cdr'
```

Story-string (`txsm`) extraction is intentionally not attempted here — the
authoritative decoder is `cdr_dat::decode_txsm`.

### `python/payload_roundtrip.py`

Typed-DAT-writer prototype: patches `fild` / `outl` payloads **in place**
(decode → modify known field bytes → encode, preserving header/tail). Mirrors
the surgical-edit model of the Rust `patch_trfd_matrix` / `patch_bbox_translate`
and the new `patch_fild_cmyk` / `patch_outl_width` / `patch_outl_color`.

```bash
python3 research/python/payload_roundtrip.py 'samples/re*.cdr' \
  --fill 0,255,255,0 --outl-width 3000 --outl-color 255,0,0,0
```

Validated on the corpus: `fild` cyan→magenta/yellow patch, `outl` width
`1764→4000` and color `00ffff00→ff000000` all round-trip in place.

### `python/patch_loda_fill_outline.py`

Per-object fill/stroke live as inline ASCII **inside the object's `loda`**
(page stream), not in the doc-level `fild`/`outl` (shared style resources).
This prototype patches the inline `CMYK100,USER,C,M,Y,K` fill and the
`"outline":{"width":...}` JSON, enforcing digit-width preservation so the write
round-trips byte-identically.

```bash
python3 research/python/patch_loda_fill_outline.py 'samples/re03_rect_fill_c100.cdr' --fill 200,0,0,0
python3 research/python/patch_loda_fill_outline.py 'samples/re02_rect.cdr' --width 1764
```

See knowledge/CH00029 for the ownership model.

### `python/coverage_map.py`

Builds the **modern-CDR coverage map** (`docs/ModernCoverage.md`): inventories
every leaf FourCC and LIST type across modern (`CDRT`) samples and classifies
each as DECODED / PARTIAL / UNKNOWN to drive the 100%-coverage effort.

```bash
python3 research/python/coverage_map.py 'samples/*.cdr' > coverage_report.txt
```

### `python/dump_unknown.py`

Dumps the still-undecoded leaf chunks (default: `flgs`/`spid`/`obbx`/`usdn`/
`ftil`/`bmp`/`lnkt`) per object subtree, resolving size-16 indirections, so
their structure can be reverse-engineered.

```bash
python3 research/python/dump_unknown.py 'samples/re02_rect.cdr' --fourcc obbx
```
