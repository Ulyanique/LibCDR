# Reverse engineering workflow

## Philosophy

The library must help **discover** the format, not only consume a frozen
understanding of it. Prefer tools that stay useful when the next CorelDRAW
version changes chunk layouts.

## Tooling

### Daily inspection

```bash
cargo run --manifest-path rust/Cargo.toml -p cdr -- info file.cdr
cargo run --manifest-path rust/Cargo.toml -p cdr -- tree file.cdr
cargo run --manifest-path rust/Cargo.toml -p cdr -- unpack file.cdr
cargo run --manifest-path rust/Cargo.toml -p cdr -- inspect file.cdr:content/root.dat
```

### Laboratory

```bash
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- scan file.cdr:content/data/page1.dat
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- entropy file.cdr:content/root.dat
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- strings file.cdr:content/root.dat
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- floats file.cdr:content/data/page1.dat
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- matrices file.cdr:content/data/page1.dat
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- compare a.cdr b.cdr
cargo run --manifest-path rust/Cargo.toml -p cdr-lab -- learn samples/ --write-notes docs/_generated/FORMAT_LEARNED.md

`learn` extracts Document Graph features (`has_text`, `has_group`, …) and
reports chunk/form ↔ feature correlations (precision / recall / lift).
```

## Differential method (recommended)

1. Create minimal documents that differ by **one** property
   (rectangle vs ellipse, one layer vs two, RGB vs CMYK fill, …).
2. `cdr-lab compare a.cdr b.cdr`
3. Inspect first differing offsets inside the changed `.dat` entries.
4. Record hypotheses in `FormatNotes.md` with confidence labels.
5. Only then write a typed decoder behind a feature / module boundary.

## Confidence promotion rules

| From → To | Requires |
|-----------|----------|
| Unknown → Hypothesis | Pattern seen ≥1 time with narrative |
| Hypothesis → Likely | Seen across ≥3 diverse samples OR clean A/B diff |
| Likely → Verified | Independent confirmation (edit in CorelDRAW + re-read, or lossless round-trip) |

## What not to do

- Do not hardcode offsets from a single sample into production parsers.
- Do not drop unrecognized tails.
- Do not mark guesses as Verified in user-facing APIs.
