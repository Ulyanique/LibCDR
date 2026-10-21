# libcdr as an oracle

`LibreOffice/libcdr` (MPL-2.0) is the most complete open CDR reader, and
this project treats it the way a second implementation should be treated:
as a **reference and a comparison partner**, never as a dependency and
never as code to copy into the (MIT/Apache) core.

```sh
node oracle.mjs [file.cdr | directory ...]   # default: ../../samples
```

The script looks for `cdr2xhtml` (env `CDR2XHTML`, then `PATH`):

- distro: `apt install libcdr-tools`, `dnf install libcdr-tools`,
  `brew install libcdr`;
- or build <https://github.com/LibreOffice/libcdr> yourself.

Without the binary it prints `SKIP` and exits 0 — an absent oracle must
not fail CI. With it, every corpus file gets a row comparing upstream's
drawing-element census with this library's `diagnostics().drawable`:

| verdict | meaning |
|---|---|
| `agree` | counts within tolerance; nothing to see |
| `UPSTREAM-MORE` | upstream draws more — look for a gap in our decoders |
| `OURS-MORE` | we draw more — an upstream blind spot (it has several: modern JSON layouts, `loda` type 22, the 45-byte gradient stop) or our overcount |
| `*-FAIL` | one side cannot open the file at all |

Counts are a census, not a render score — pixel fidelity lives in
`tools/render`. A mismatch is a lead for a human, in either direction.

## What the source comparison already bought us

Mining `CDRParser.cpp` against our decoders (knowledge, reimplemented —
no upstream code in this repository) produced, so far:

- the `0x1f40` fill-opacity layout (`readOpacity`): per-mille `u16`
  behind 14 bytes (≥1300) or 10 bytes (older) — now decoded and rendered
  as `fill-opacity`;
- `loda` object kinds 6 (paragraph text), 37 (`readPath`) and 38
  (spline) — now named instead of counted as unknown;
- fill types 7 (pattern) and 9/10 (bitmap) in `readFild` — records exist
  but are not painted yet; diagnostics now counts them as
  `styles.fill.unsupported` instead of claiming "no fill".

Still upstream-only knowledge, recorded in `docs/CDR-FORMAT-SPEC.md`:
16-bit coordinates before version 600, the pre-RIFF Waldo container
(Corel 1–2), and pattern-fill geometry (`patt`/`bmpf`).
