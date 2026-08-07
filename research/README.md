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
