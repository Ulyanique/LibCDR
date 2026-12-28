# @libcdr/cdr

CorelDRAW (`.cdr` / ZCF) **reader, inspector, editor and lossless writer** —
pure JavaScript, zero runtime dependencies, Node.js ≥ 18 and browsers.

Built on the reverse-engineered format description in the repository:
[`docs/CDR-FORMAT-SPEC.md`](../docs/CDR-FORMAT-SPEC.md) ·
implementation notes: [`docs/JS-LIBRARY.md`](../docs/JS-LIBRARY.md).

From the repository root:

```bash
node js/bin/cdr-js.js info drawing.cdr
```

The current `0.1.0-dev.0` version is pre-release development, not a stable
release. See [JS versioning](../docs/JS-VERSIONING.md). Release and installation
instructions will be verified when a release is prepared.

## What it does

| Capability | Status |
|------------|--------|
| Open modern CDR (X8 … 2026, CoreVersion 1600–2600) | Partial object graph; not all objects and effects are decoded |
| Open X7 (CoreVersion 1500, `CDRF`, compressed `riffData.cdr`) | Partial object graph — chunk sizes come from the trailing table, appearance from the `fild`/`outl` styles |
| Inspect ZIP / RIFF / indirection / payloads | ✅ |
| Pages, layers, groups, shapes, text, fills, strokes, font sizes, layer names | ✅ |
| SVG preview export, JSON document graph, ASCII tree | ✅ |
| Embedded raster extraction (`Bitmaps.dat` → RGB / PPM / PNG) | ✅ 24-bit BGR records |
| Edit transforms (translate / rotate / scale), fill, outline colour/width | ✅ in place |
| Tolerant detection: no `layr`, extra list levels, `obj` in `obj`, stray drawables | ✅ salvaged into «Unplaced objects» |
| Byte-identical round-trip of unmodified files | ✅ 51/51 corpus samples |
| Add/remove objects, change text, repack streams | ❌ needs structural re-encoder (see [limits](../docs/JS-LIBRARY.md#5-editing-limits)) |

## Quick start

```js
import { readFileSync, writeFileSync } from 'node:fs';
import { CdrDocument } from '@libcdr/cdr';

const doc = CdrDocument.open(readFileSync('drawing.cdr'));

console.log(doc.summary());
// { layout: 'modern', riffForm: 'CDRT', coreVersion: 2600, product: '2026',
//   pages: 1, layers: 5, objects: 1, pageSizeMm: { width: 210, height: 297 }, … }

// What decoded, and what did not (the answer to "why is my page empty")
doc.diagnostics();
// { objects: 6, drawable: 6, unsupported: 0, types: { '1': 3, '4': 1, '5': 1, '20': 1 },
//   kinds: { shape: 4, bitmap: 1, text: 1 }, master: { objects: 8, drawable: 0, chunks: 17 },
//   unknownChunks: [ { name: 'ftil', path: 'lgob/ftil', count: 6, size: 288 }, … ] }

// Render a preview
writeFileSync('preview.svg', doc.toSVG());

// Edit: move the first shape 10 mm right, fill it magenta, save
const shape = doc.findObject((o) => o.kind === 'shape' && o.bbox);
doc.translateObjectMm(shape, 10, 0);
doc.setObjectFill(shape, { c: 0, m: 255, y: 0, k: 0 });
writeFileSync('edited.cdr', doc.write());

// Export an embedded raster (no native modules, no dependencies)
import { bitmapToPng } from '@libcdr/cdr';
for (const bitmap of doc.bitmaps()) {
  writeFileSync(`raster-${bitmap.index}.png`, bitmapToPng(bitmap));
}

// Or just verify that a file is re-serialised losslessly
doc.write().length === readFileSync('drawing.cdr').length; // true
```

## Resource limits and untrusted files

ZIP-based CDRs can be opened with optional preflight limits:

```js
const doc = CdrDocument.open(bytes, {
  maxZipEntryBytes: 128 * 1024 * 1024,
  maxZipTotalBytes: 256 * 1024 * 1024,
  maxZipEntries: 10000,
  maxCpngFrameBytes: 128 * 1024 * 1024,
  maxCpngTotalBytes: 256 * 1024 * 1024,
  maxBitmapPixels: 16 * 1024 * 1024,
});
```

These non-negative safe integers are **not enabled by default** in the library.
The total is the sum of declared uncompressed ZIP entry sizes, including entries
not read, with stored entries counted at the larger of stored and declared size.
A DEFLATE entry cannot produce more than its declared size. The web viewer uses
these example limits and rejects uploaded CDRs over 128 MiB before reading.

The CPng limits cap actual output per frame and across all frames in one root
RIFF, including X7 archives and bare legacy RIFF. `maxBitmapPixels` limits each
`Bitmaps.dat` image and embedded OLE presentation, not their total; normal
opening of a recognised layout checks the bitmap stream even if no decoded
object references it. With
`enrich: false`, the check happens when `bitmaps()` is called. A limit violation
throws `ResourceLimitError` rather than returning a partial document. `decodeBmp` and
`bmpToPng` also accept an optional `maxPixels`; the viewer limits its BMP/DIB
and PNG Corel previews to 4,194,304 pixels and PNG preview data to 16 MiB,
reporting when it cannot show a preview. PNG dimensions are checked before
browser decoding, but this does not validate or limit compressed data inside
PNG chunks. Malformed `Bitmaps.dat` records with incomplete pixel layouts are
not exposed as images; a warning notes that subsequent records were not scanned.
Unreadable or unrecognised embedded fonts are reported in document warnings and
`diagnostics()` when fonts are inspected; a missing font table is not itself an
error. Font family extraction is heuristic and a clean report does not prove
that every font or text run is rendered correctly.

These limits are not a complete security boundary or a memory/time budget:
other raster paths, PNG chunk decompression, nested formats, repeated reads,
intermediate copies and processing time are not bounded by them. Raw RIFF
bypasses ZIP limits. Treat untrusted inputs as unsafe and use isolation and
external resource controls until these gaps are addressed.

ZIP CRC-32 is not checked by default. Pass `verifyZipCrc: true` to
`CdrDocument.open` or `CdrArchive.open` to verify the size and CRC of **every**
ZIP entry before parsing, including normally unused entries. The call throws on
mismatch, decompression failure, or an unsupported compression method; bare
RIFF has no ZIP CRC to check. Verification decompresses entries and normal
parsing may decompress them again, so apply budgets and allow extra time and
memory. `ZipEntry.verifyCrc()` and `ZipArchive.verifyCrc()` are also available
for explicit checks. CRC-32 detects accidental corruption, not authenticity or
malicious tampering; it is not a security boundary.

## Object model at a glance

```js
doc.pages[0].layers[0].objects[0];
// {
//   id: 9, kind: 'shape', name: 'Path',
//   bbox: { x: -85.0713, y: 98.4947, width: 50, height: 30 },   // mm, Y-up, page centre origin
//   transform: { matrix: {…}, rotationDeg: 0, scaleX: 1, scaleY: 1, txMm: …, tyMm: … },
//   geometry: { type: 'path', commands: [...], closed: true, pointCount: 5 },
//   fill: null, stroke: { color: { space: 'cmyk', c: 0, m: 0, y: 0, k: 255 }, widthPt: 0.5 },
//   refs: { loda: { stream: 'content/data/page1.dat', offset: 716, size: 525 }, … },
// }
```

## CLI

```bash
npx cdr-js info      drawing.cdr
npx cdr-js objects   drawing.cdr
npx cdr-js tree      drawing.cdr --chunks
npx cdr-js dump      drawing.cdr --chunk loda --stream page1.dat
npx cdr-js roundtrip drawing.cdr          # exit 0 when byte-identical
npx cdr-js svg       drawing.cdr -o preview.svg
npx cdr-js rotate    drawing.cdr --deg 45 -o rotated.cdr
npx cdr-js bitmap    drawing.cdr --list
npx cdr-js bitmap    drawing.cdr -o raster.png
```

Full command reference: [`docs/JS-LIBRARY.md` §7](../docs/JS-LIBRARY.md).

## Building documents

`buildShapeDocument(template, shapes)` writes rectangles, ellipses and paths by
cloning objects that CorelDRAW itself produced, patching verified fields and
rebuilding `root.dat`. Before intentional edits, the builder rejects a main
template whose RIFF tree cannot be rebuilt byte-identically, including some
indexed bodies, unparsed tails and nonzero padding. It deliberately replaces
page objects and does not promise a lossless edit of the original document:

```js
import { buildShapeDocument } from '@libcdr/cdr';

const { bytes } = buildShapeDocument(readFileSync('template.cdr'), [
  { kind: 'rectangle', box: { x: -80, y: 40, width: 60, height: 40 }, fill: [47, 91, 234] },
  { kind: 'ellipse', box: { x: 10, y: 40, width: 40, height: 40 }, fill: [230, 60, 40] },
  { kind: 'rectangle', box: { x: 20, y: -60, width: 66.96, height: 55.98 },
    size: { width: 60, height: 40 }, rotationDeg: 30, fill: [0, 160, 90] },
  { kind: 'path', box: { x: 0, y: 0, width: 1, height: 1 }, closed: true,
    points: [{ x: -70, y: -90 }, { x: 10, y: -100 }, { x: -20, y: -30 }] },
], { templateDocuments: [readFileSync('path-template.cdr')] });
```

Rotation becomes a real object matrix (not an axis-aligned approximation), the
rectangle corner radius is written into its `f64` slot, and paths get their
geometry section rebuilt by `loda-path.js` — the point count is free.

Experimental: payloads and the document are re-parsed and self-checked, but the
result has not been opened in CorelDRAW. See `docs/JS-LIBRARY.md` §14.

## Design rules

1. **Unknown bytes survive.** Untouched ZIP entries are emitted verbatim and
   unknown chunks stay on `object.unknown`.
2. **Nothing speculative is presented as fact.** Every decoder carries a
   `verified` / `likely` / `hypothesis` label inherited from
   [`docs/CDR-FORMAT-SPEC.md`](../docs/CDR-FORMAT-SPEC.md).
3. **Edits are surgical.** Only fixed-width regions are patched (`trfd`
   matrices, `bbox` quads, equal-width ASCII digits in `loda` JSON), so no
   offset table ever has to be rebuilt. Unsafe edits throw `EditError` instead of
   producing a corrupt file.
4. **Layers are independent.** ZIP, RIFF, indirection, payload and document
   graph APIs can be used separately — the CLI does exactly that.

## TypeScript

Hand-written declarations ship in [`types/index.d.ts`](types/index.d.ts) and are
kept in sync by `test/types.test.js`:

```ts
import { CdrDocument, type SvgOptions } from '@libcdr/cdr';
```

## Tests

```bash
npm test              # 448 tests
npm run test:corpus   # corpus layer only (all 51 samples)
npm run typecheck     # tsc --checkJs over src/, bin/ and test/
```

The suites verify the pure-JS inflater against `node:zlib`, every payload
decoder against corpus facts, the object graph against bounding boxes, the
editor against Corel-produced differential pairs, and byte-identical
round-tripping for every sample.

Source files stay plain JavaScript (no build step, no runtime dependencies) and
are still type-checked: [`jsconfig.json`](jsconfig.json) runs `tsc` with
`checkJs` over `src/`, `bin/` and `test/`, so every JSDoc annotation is
verified. The public surface stays in the hand-written `types/index.d.ts`,
which `test/types.test.js` keeps in sync with the runtime exports. `npm run
typecheck` needs only the dev dependencies (`typescript`, `@types/node`) and
reports zero diagnostics on a clean checkout.

## Licence

Apache-2.0 OR MIT, matching the rest of the LibCDR workspace.
