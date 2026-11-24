# Samples

Local CorelDRAW documents used for reverse engineering and integration tests.

## Notes

- Prefer minimal A/B pairs that differ by one property.
- Do not hardcode sample-specific offsets into library code.
- Some filenames may contain non-ASCII characters; tools must accept UTF-8 paths.
- Generated extracts (`*.unpacked/`, `_extract*/`) are gitignored.

## Differential RE corpus (`re01`…`re15`)

| File | Expected content | Notes from scan |
|------|------------------|-----------------|
| `re01_empty.cdr` | empty page | baseline; 1 layer |
| `re02_rect.cdr` | one rectangle | +1 `loda` / `outl` vs empty |
| `re03_rect_fill_c100.cdr` | rect + C100 fill | confirmed `CMYK100,USER,255,0,0,0` |
| `re04_rect_fill_m100.cdr` | rect + M100 fill | clean pair vs `re03` (~40 B in `data1`) |
| `re05_ellipse.cdr` | ellipse | object `loda` size differs from rect |
| `re06_line.cdr` | line | large ZIP due to `previews/thumbnail.png` |
| `re07_text_arial12.cdr` | `Hello` Arial 12 | `Hello` @ `page1.dat`; font embed |
| `re08_text_arial24.cdr` | `Hello` Arial 24 | bbox/size deltas vs 12 |
| `re09_text_cyrillic.cdr` | `Привет` | UTF-16LE in `page1.dat`; script Cyrillic |
| `re10_two_shapes.cdr` | rect + ellipse | +2 objects vs single |
| `re11_rect_moved.cdr` | moved rect | same chunk counts as `re02` |
| `re12_rect_rotated45.cdr` | rotated 45° | same counts as moved |
| `re13_group.cdr` | grouped shapes | same shape as two-shapes counts |
| `re14_layer2.cdr` | layer «Слой 2» | 2 layers — OK |
| `re15_outline_thick.cdr` | thick outline, 1 layer | `NumLayers=1`, «Слой 1» |
| `re16_curve_bezier.cdr` | cubic Bézier path | `loda` type=3, 10 pts + flags `C0/94/84` |
| `re17_polyline_3pts.cdr` | polyline (4 vertices) | type=3, flags `44` |
| `re18_rect_rounded.cdr` | rounded rect primitive | type=1, corner `f64=0.1` in `0202` |
| `re19_text_hello_only.cdr` | `Hello` Arial 12 | `stlt` size @124 → 12 pt |
| `re20_text_size_diff.cdr` | `Hello` Arial 36 | pair to `re19` → 36 pt |
| `re21_outline_red.cdr` | red stroke, no fill | `outl` CMYK(0,255,255,0) |
| `re22_no_fill.cdr` | no fill, black stroke | short `fild` = none |
| `re23_scale_2x.cdr` | rect scaled 200% | `trfd` sx=sy=2 |
| `re24_group_moved.cdr` | grouped shapes moved | group + child `trfd` |
| `re25_page2.cdr` | page2 with rect | `page2.dat` in list |

Useful diffs:

```bash
cargo run --manifest-path rust/Cargo.toml -p cdr -- diff samples/re03_rect_fill_c100.cdr samples/re04_rect_fill_m100.cdr
cargo run --manifest-path rust/Cargo.toml -p cdr -- diff samples/re07_text_arial12.cdr samples/re08_text_arial24.cdr
cargo run --manifest-path rust/Cargo.toml -p cdr -- diff samples/re01_empty.cdr samples/re02_rect.cdr
```

## Quick checks

```bash
cargo run --manifest-path rust/Cargo.toml -p cdr -- info samples/test.cdr
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- learn samples/
```
