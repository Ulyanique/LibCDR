# `@libcdr/cdr` — JavaScript library design

A dependency-free ESM library that reads, inspects, edits and writes CorelDRAW
documents on top of the format rules in
[`CDR-FORMAT-SPEC.md`](CDR-FORMAT-SPEC.md). Node.js ≥ 18 and browsers (no
`Buffer`-only APIs). Source: [`js/`](../js).

---

## 1. Design goals

| Goal | Mechanism |
|------|-----------|
| **Lossless by default** | Untouched ZIP entries are re-emitted verbatim; `write()` on an unmodified document returns the original bytes (`write()` is a no-op fast path). 51/51 corpus files round-trip byte-identically. |
| **Evidence over guesses** | Every decoder carries a `verified` / `likely` / `hypothesis` label, matching the Rust crates. Unknown bytes are kept and exposed, never dropped. |
| **Layered** | ZIP → RIFF → indirection → payload → document graph → exporters. Each layer is usable on its own (the CLI does exactly that). |
| **Edit without repacking** | Only equal-size, in-place patches: 48-byte `trfd` matrices, 16-byte `bbox` quads, ASCII colour/width digits inside `loda` JSON. |
| **No hidden I/O** | The library never touches the filesystem; `open()`/`write()` take and return `Uint8Array`. |

```text
bytes ──► ZipArchive ──► CdrArchive ──► CdrDocument ──► SVG / JSON
             │                │              │
             │                │              └─ CdrPage ─ CdrLayer ─ CdrObject
             │                └─ RiffFile ─ RiffChunk + IndirectionRecord
             └─ inflate / crc32 / writer
```

---

## 2. Module map

| Module | Responsibility |
|--------|----------------|
| `src/zip/reader.js`, `writer.js` | ZIP parsing/writing (stored, deflate, UTF-8 flag, no descriptors), lossless re-emission |
| `src/zip/inflate.js` | pure-JS DEFLATE (fixed/dynamic Huffman, stored blocks), zlib wrapper, adler32 |
| `src/zip/crc32.js` | CRC-32 with precomputed table |
| `src/riff.js` | tolerant RIFF walker: containers, form types, pad bytes, warnings; `parseIndexed()` for bodies whose sizes live in a side table |
| `src/indirection.js` | 16-byte descriptors, `dataFileList` resolution, payload slicing |
| `src/container/zcf.js` | ZCF layouts (modern / X7 / bare `CDRB` RIFF / unknown), metadata, stream map, write-back; `outerRiff` keeps the container tree of a ZIP-less file |
| `src/container/x7.js` | `LIST cmpr` zlib inflation, chunk-size-table detection and tree rebuild (`decodeX7Riff`, `buildX7Riff`) — shared by X7 and pre-ZIP `CDRB` files |
| `src/format-version.js` | CoreVersion ⇄ RIFF form letter table (corpus-verified only) |
| `src/payload/*.js` | one decoder + patcher per payload (`bbox`, `obbx`, `trfd`, `loda`, `fild`, `outl`, `font`, `stlt`, `txsm`, `txtj`, `spnd`, `spid`, `flgs`, `usdn`, `ftil`, `misc`) |
| `src/bitmap/bitmaps.js` | `Bitmaps.dat` parser (BGR24 records, stride padding) + RGB/PPM/PNG conversion |
| `src/bitmap/png.js` | dependency-free PNG encoder (stored-DEFLATE IDAT), `zlibStore()` |
| `src/bitmap/bmp.js` | standalone BMP decoder (1/4/8/24/32 bpp) + `bmpToPng()` for X7 thumbnails, and `decodeDib()` / `dibToPng()` for the `DISP` thumbnail of a bare `CDRB` file |
| `src/xml.js` | tiny XML field reader for `META-INF/metadata.xml` |
| `src/model/document.js` | document graph + edits |
| `src/export/svg.js`, `json.js` | preview SVG, document JSON, ASCII tree |
| `src/errors.js` | `CdrError` hierarchy + confidence constants |
| `bin/cdr-js.js` | CLI (see §7) |
| `types/index.d.ts` | hand-written declarations, drift-checked by `test/types.test.js` |

---

## 3. Quick start

```js
import { readFileSync, writeFileSync } from 'node:fs';
import { CdrDocument } from '@libcdr/cdr';

const doc = CdrDocument.open(readFileSync('drawing.cdr'));

console.log(doc.summary());
// {
//   mimetype: 'application/x-vnd.corel.zcf.draw.document+zip',
//   layout: 'modern', riffForm: 'CDRT',
//   coreVersion: 2600, product: '2026',
//   pages: 1, layers: 5, objects: 1,
//   pageSizeMm: { width: 210, height: 297 },
//   fonts: [], warnings: []
// }

writeFileSync('preview.svg', doc.toSVG());

const rect = doc.findObject((o) => o.kind === 'shape' && o.bbox);
doc.translateObjectMm(rect, 10, 0);
writeFileSync('moved.cdr', doc.write());
```

Editing is verified against Corel's own saves (see §9): translating `re02_rect`
by 10 mm reproduces `re11_rect_moved`.

---

## 4. API tour

### 4.1 Opening

```js
CdrDocument.open(bytes, { strictMimetype: true, enrich: true })
```

* `strictMimetype: false` opens ZCF files with an unknown MIME string (useful
  for damaged/renamed exports).
* `enrich: false` gives a container-only object: `archive` is parsed, but no
  pages/objects are lowered (fast path for metadata-only work).
* X7 documents open like any other: the container is inflated, the chunk sizes
  are read from the trailing table and the object graph is lowered from the
  inline payloads. Appearance comes from the `fild`/`outl` style tables, because
  X7 `loda` payloads carry no inline JSON. `archive.riff()` therefore returns
  the **decompressed** tree for X7 (`archive.read('content/riffData.cdr')` still
  gives the stored bytes).

### 4.2 Inspection

```js
doc.summary();              // flat summary
doc.diagnostics();          // what decoded, what did not, which chunks are left
doc.toJSON();               // full document graph (pages → layers → objects)
objectTree(doc);            // compact ASCII tree (CLI `objects`)
doc.archive.info();         // ZIP entries, layout, dataFileList, warnings
doc.archive.riff().tree();  // RIFF skeleton

doc.metadata.colorProfile;
// { cmyk: 'U.S. Web Coated (SWOP) v2', rgb: 'sRGB IEC61966-2.1',
//   grayscale: 'Dot Gain 20%', mode: 1, intent: 1 }   — or null for X7/X8
```

The demo page renders the same report under the facts panel, next to the RIFF
tree, so the answer to "why is my page empty" is one click away in the UI.

`diagnostics()` is the answer to "why is my page empty": it walks the same
graph the viewer draws and reports `objects` / `drawable` / `unsupported`
counts, a histogram of `loda` type codes, the objects that had to be salvaged
from an unexpected place in the tree, and the chunk names that were never
consumed — the shopping list for the next decoder. It also reports how every
appearance reference resolved (`styles.fill` / `styles.outline` /
`styles.style`, each `{resolved, empty, unresolved, missing}`): an X7 object
names a `fild`, an `outl` and an object style in the `stlt` table, and a
reference that misses is an object we can draw but cannot paint. The
object-style table is decoded (`decodeObjectStyleTable`): a style names its
`fild`/`outl` records through two record tables in the `LIST stlt` body,
child styles inherit from a parent and override either side, and an object
with no fill/outline reference of its own is painted by its style
(`styleRefs.styleFillId` / `styleOutlineId` keep the provenance). A second
style class (52-byte records marked `2`, used for text) is not decoded; its
objects all carry direct references, and the style ids are still accounted
for by `styles.style`. Guides are counted on their
own line (`guides`): Corel keeps them as hairline objects of chunk type 22 on a
`Guides` layer, they never print, and they must not inflate `unsupported`.
Master-page objects are counted separately. They can contain drawable content,
not only guides; the normal SVG export and browser preview omit them. The
viewer warns when drawable master content is present. `report.master.textFallbacks`
separately counts provisional or unknown text sizes there; `report.textFallbacks`
continues to count content pages only. `report.master.unsupported` counts master
objects lacking geometry, bitmap or text (excluding guides and nonempty groups),
while `master.guides` counts guides and `master.unknownChunks` inventories named
unparsed records by path and byte size. `master.chunks` also includes unnamed
entries, so it can exceed the named histogram. These records might be furniture,
not necessarily lost artwork; the counts cover only the graph the parser found.
`report.pageSizeCandidates` also records provisional page-level `lgob/loda`
size candidates that disagree with the current model by more than 0.01 mm.
These candidates are not applied and their interpretation is not confirmed;
raw RIFF documents can deliberately use a frame around drawing content. The
original `loda` remains in `unknownChunks`, including malformed or uninspected
records. The viewer and corpus audit surface conflicts separately.
`includeMasterPage: true` opts into SVG
output but does not establish which pages master objects belong on, or ensure
that they fall inside the SVG frame.

```js
const report = doc.diagnostics();
// { pages: 1, layers: 5, objects: 6, drawable: 6, groups: 0,
//   unsupported: 0, guides: 0, salvaged: 0,
//   types: { '1': 3, '4': 1, '5': 1, '20': 1 },
//   kinds: { shape: 4, bitmap: 1, text: 1 },
//   master: { objects: 8, drawable: 0 },
//   unknownChunks: [ { name: 'ftil', path: 'lgob/ftil', count: 14, size: 672 }, … ] }
```

### 4.3 Objects

```js
for (const object of doc.objects()) {
  object.id;           // usdn / document-order id
  object.kind;         // 'shape' | 'text' | 'group' | 'bitmap' | 'unknown'
  object.name;         // 'Path', 'Rectangle', 'Ellipse', 'Polygon', 'Text', 'Group'
  object.salvaged;     // true when the object came from an unexpected place
  object.bbox;         // { x, y, width, height } in mm, Y-up, page coordinates
  object.transform;    // matrix + rotationDeg/scaleX/scaleY/txMm/tyMm
  object.geometry;     // local path/rect/ellipse geometry
  object.fill;         // CMYK/RGB or null  (solid fill, or the ramp start)
  object.fillGradient; // { angle, from, to } for a fountain fill, else null
  object.bitmap;       // CdrBitmap for a raster object, else null
  object.stroke;       // { color, widthPt, widthMm } or null
  object.text;         // { content, fontFamily, fontSizePt, … }
  object.children;     // nested objects of a group
  object.refs;         // { loda, trfd, bbox } → { stream, offset, size }
  object.unknown;      // every unconsumed leaf, bytes preserved
}
```

`object.localOutline()` returns the untransformed outline points (used to
recompute an AABB after an edit); `object.aabbWithMatrix(m)` maps them.

### 4.4 Editing

| Method | Writes |
|--------|--------|
| `translateObjectMm(object, dxMm, dyMm)` | `trfd.tx/ty`, `bbox` (recursively for groups) |
| `rotateObjectDeg(object, deg, { center?, updateBbox? })` | `trfd` linear part + translation about the bbox centre, `bbox` |
| `scaleObject(object, sx, sy, { center? })` | `trfd` linear part + translation, `bbox` |
| `setObjectFill(object, {c,m,y,k})` | `loda` inline JSON fill channels |
| `setObjectOutlineColor(object, {c,m,y,k})` | `loda` inline JSON outline colour |
| `setObjectOutlineWidth(object, pt)` | `loda` inline JSON outline width |

All edits mutate the in-memory copy-on-write stream; `doc.write()` re-emits the
ZIP with only the touched entries re-encoded. An unmodified write returns the
original bytes. Before a modified write, the original ZIP is reserialized and
compared byte-for-byte without allocating a second full archive; if the writer
would normalize it, `EditError` is thrown and pending edits remain in memory.
The warning is also exposed in `doc.diagnostics()` and the UI. ZIP64 end
records, unrecognized data descriptors and bytes after the archive can trigger
this refusal. Unambiguous 32-bit descriptors with or without a signature are
supported when their CRC and sizes match the central directory and the local
header fields are zero or consistent. They are regenerated when the entry is
edited; ZIP64 and inconsistent descriptors remain unsupported. The check is
conservative: matching the original does not prove that
opaque entry extra fields remain semantically valid after a deliberate edit.
Low-level `writeArchive()` does not apply this safeguard and may be lossy.
Duplicate decoded ZIP entry names are reported in `doc.diagnostics().zipDuplicateEntries`,
the corpus audit and the UI. This reader selects the last entry for a name;
other tools may behave differently, and Corel's selection has not been verified.
Object edits and modified document writes are refused for any duplicate name,
even when the copies are identical or unrelated to the edit. Unmodified writes
still return the original bytes. This detects exact decoded names, not aliases
caused by case-folding, path normalization or other reader conventions.
ZIP encryption-related flags (general-purpose bits 0, 6 and 13 in either local
or central headers) are reported in `doc.diagnostics().zipEncryptionFlags`, the
corpus audit and the UI when the document can be opened. Such entry payloads
cannot be decoded or replaced, and object edits and modified archive writes are
refused; an unchanged archive can still be returned as-is. A flagged required
entry can prevent opening entirely, and `verifyZipCrc` cannot verify a flagged
entry. These are flag observations, not proof that data is actually encrypted or
an exhaustive detector; no decryption support is provided.
`doc.diagnostics().zipHeaderIssues` and the corpus audit report detected raw
name, flag and method mismatches, inconsistent stored sizes, and local versus
central CRC and size mismatches. For ZIP64, descriptor and encryption-flagged
entries local CRC/size comparisons are skipped and counted in
`localSizeComparisonSkipped`. This is not a complete ZIP validation, and CRC
content checking remains opt-in. Detected entries cannot be read or replaced;
object edits and modified document writes are refused, while an unchanged
archive is returned exactly. A conflicting required entry can prevent opening.
The UI shows a warning when opening succeeds. Low-level `writeArchive()` is not
protected by the document-level rewrite check.
When `compression: 'deflate'` is requested, the supplied `deflateRaw` receives
a copy; its returned raw DEFLATE is decompressed with an output bound and
compared to the original bytes. Invalid, oversized or different output is
rejected. Verification costs additional CPU and temporary memory; it does not
sandbox a caller-supplied function or prove that its output has no trailing
unused bytes. Archive overrides are staged before serialization, so a normal
failure leaves pending streams and their existing buffer identities intact;
a callback that itself mutates the archive remains the caller's responsibility.

### 4.5 Embedded rasters

```js
for (const bitmap of doc.bitmaps()) {
  bitmap.width; bitmap.height;      // pixels
  bitmap.bitsPerPixel;              // 24
  bitmap.stride;                    // padded row size
  bitmap.pixels;                    // raw BGR24 rows (bottom-up)
  writeFileSync(`raster-${bitmap.index}.png`, bitmapToPng(bitmap));
}
```

`bitmapToRgb(bitmap, { flipY })` converts BGR → RGB and (by default) flips the
bottom-up rows; `bitmapToPpm()` writes the same pixels as a binary PPM. The PNG
encoder uses stored DEFLATE blocks, so it needs no compressor and no
dependencies — files are larger than usual but pixel-exact.

### 4.5.1 Colours

CMYK is rendered through a measured press model, not through `255(1-c)(1-k)`,
and the model is chosen per document by the press named in
`color/color.xml`:

```js
import { cmykToCss, cmykToRgb, inkTargetsFor } from '@libcdr/cdr';

const doc = CdrDocument.open(readFileSync('drawing.cdr'));
const targets = inkTargetsFor(doc.metadata.colorProfile?.cmyk); // cached, frozen

cmykToCss({ c: 255, m: 0, y: 0, k: 0 }, targets);   // '#00afef'  (SWOP cyan)
cmykToCss({ c: 255, m: 0, y: 0, k: 0 });            // same — SWOP is the default
cmykToCss({ c: 255, m: 0, y: 0, k: 0 },
          inkTargetsFor('ISO Coated v2 (ECI)'));    // '#00a0e3'
```

`inkTargetsFor(name)` accepts the profile string or `null`/`undefined`
(→ SWOP v2) and always returns the same frozen object per profile, so the
tables can be compared by identity. `doc.toSVG()` picks the document's own
profile automatically; pass `inkTargets` to override.

When the file **embeds** its CMYK profile (`color/profiles/cmyk/*.icc`, as
X7 files do), that wins over the press model entirely: `doc.cmykTransform()`
evaluates the profile's `A2B0` table (`iccCmykTransform`, a small ICC
LUT reader with Lab/XYZ PCS, Bradford-adapted to sRGB) and `toSVG()` uses
it by default — this is how CorelDRAW itself renders previews. On
`tests3.cdr` (Coated FOGRA39 embedded) the mean pixel error against Corel's
thumbnail halves compared with the press model; pass
`cmykTransform: null` in the SVG options to go back to `inkTargets`.

CMYK rasters are ink too,
so `bitmapToRgb(bitmap, { inkTargets })` / `bitmapThumbnail(bitmap, size,
targets)` take the same table — otherwise a plate would be printed through a
different press than the vector art around it. Eight ink corners are
tabulated — white, C, M, Y, K and the overprints CM, CY, MY, CMY — because ink
on paper mixes rather than subtracts. `docs/CDR-FORMAT-SPEC.md` §11.1 has the
measurements and why the overprint corners are measured rather than fitted.

### 4.6 Exports

```js
doc.toSVG({ pageIndex: 2, origin: 'center', includeMasterPage: false,
           background: '#ffffff', defaultStroke: '#222', defaultStrokeWidth: 0.2,
           bitmaps: true, maxBitmapPx: 512 });
documentToJson(doc);        // JSON string (pass { pretty: true } for an object)
```

An SVG for an explicitly selected page uses that page's current model size.
Without `pageIndex`, the composite still uses one shared document frame. Neither
mode applies unconfirmed page-size candidates from diagnostics.

The JSON export summarizes geometry rather than including full path commands.
It retains per-object `fittedOrigin` (local CDR units, 10,000 per mm),
`fittedToBox`, `synthesized` and `fromTwoPointPath` when applicable, so a
consumer can locate approximate objects; see `doc.diagnostics().geometryFallbacks`
for content-page totals. These indicators can overlap and do not cover every
possible inaccuracy. Synthesized ellipse bounds used in transform edits are
sampled, not exact. Text objects also expose `inferredSpndStyle` when their
style uses the provisional `spnd` mapping, and `documentSizeFallback` when a
document-wide default supplies their size. `diagnostics().textFallbacks` counts
these content-page objects and those with `missingSize` (SVG uses 12 pt for the
latter), but cannot identify every typography error. `diagnostics().textLayout.paragraphFrames`
counts decoded paragraph-text objects (`loda` type 6) separately for content and
master pages. SVG does not reflow or align them to the paragraph frame; this is
a count of exposed limitations, not proof that every frame renders incorrectly.
`textLayout.uniformStyleObjects` is a legacy-named count of all decoded text
objects, separately on content and master pages; it is not a count of confirmed
formatting errors. For supported modern stories SVG applies resolved run font
sizes and, when all required run values can be resolved, bold and italic. This uses the
existing heuristic weight threshold, not a complete font-weight model. Simple
underline values 0 and 1 are independently resolved per run and rendered with
SVG text decoration; line metrics are approximate, and other underline types,
overline and strikeout are not supported. Font families are resolved independently per run where possible; the exporter inlines
used embedded families supplied through `fontData`, including master-page runs.
Opaque solid RGB255 and CMYK run colours are also rendered when all used run
fills are resolved. A full-tint spot run uses a stored process alternate, so
SVG cannot preserve the spot ink. Other spot tints, gradients, transparency and
unresolved fills are not supported by this run-colour path. The lower-bound
`textSpotColors` diagnostic counts objects and segments for recognised full-tint
spot runs separately on content and master pages; it is not a complete spot-ink
inventory and may still reflect parsed source data after an edit. Simple solid
RGB/CMYK run outlines with supported width, caps, join and paint order are
rendered independently when all used run outlines resolve. This is an
approximation: dashed, spot, unscaled and other unsupported outlines fall back
to the object-wide stroke. Other properties remain object-wide. Runs are not
applied after changing the object's text; changing its size, bold, italic,
family, fill or stroke suppresses the affected stale run data independently. Paragraph reflow,
exact line spacing and other layout remain
unsupported. For a restricted subset of modern artistic text (not paragraph
frames), center/right alignment is rendered around the object's transformed
origin with SVG `text-anchor`. This excludes tabs, RTL/unsupported scripts,
nonzero indents and paragraph overrides. A separate restricted artistic-text
case supports absolute baseline spacing from `spacingMethod=1`; all other line
spacing modes and wrapping remain unresolved. Editing the text suppresses the
saved alignment and spacing candidates. These counts do not detect all text-layout limitations.
For supported single-frame, single-paragraph modern stories the model reads
ASCII and UTF-16LE units from character descriptors.
Other cases still fall back to heuristic extraction and can corrupt mixed-width
text. `decodeTxsm(bytes, coreVersion)` enables this structured subset when a
known CoreVersion is supplied; without it the old fallback is used.
`textDecoding.textObjects` counts text objects
potentially affected on content and master pages (including edited text); it is
not a count of confirmed errors and excludes stories not decoded as objects.
`diagnostics().textLinks` reports the document-wide capability limitation
`{checked: false, svgExports: false}`: text links are not identified and SVG
does not export them, including for master and undecoded text. This is not a
count or evidence that a file contains links, nor proof that links are absent.
The original archive is unaffected by this diagnostic; the status says nothing
about whether a modified archive preserves every unknown property. The UI shows
the limitation when text or text records are observed, and the corpus audit
counts opened files for which links were not checked. The opt-in research tool
can report a `hotLink` candidate but does not make it an active SVG link.
A narrowly validated X7 story layout can now be decoded past this field so
that independent text styles are not discarded; the field itself is not
interpreted or exported, and other layouts still use the fallback.
`textDecoding.sourceIssues` separately counts object-scoped `txsm` records whose
payload is unavailable, decoding threw (`invalid`), no text was extracted
(`empty`), a later record was skipped after finding text (`skipped`), or the
RIFF record was truncated. Empty can be intentional; these counts do not prove
content loss. Each affected object's `textSourceIssues` lists the parsed RIFF
chunk-header offsets and reasons; they are also included in its JSON summary.
Content-page and master-page counts are separate. These issue counts cover only
lowered object scopes. Separately, `diagnostics().unassignedTextSources` scans
the parsed root RIFF for `txsm` leaves not examined in an object's scope. It
counts them by the model's page/master classification, outside pages, and
unknown page scope; examples include up to 20 RIFF chunk offsets, with
`truncated` indicating additional examples. `available: false` means the root
RIFF was unavailable, not that no records exist. `riffWarnings` counts warnings
from parsing that RIFF tree: a positive count means the observed inventory may
be incomplete, although warnings can concern unrelated structures. Zero does
not prove completeness. Unassigned records can be metadata and may overlap
`unknownChunks`; neither ownership nor text content is inferred. The scan
covers only records visible in the parsed root RIFF, not all possible container
streams or structures. RIFF containers or indexed bodies with 1–7 bytes left
unparsed produce a warning (or throw in strict RIFF parsing); these bytes may
be opaque data or padding, not necessarily corruption or text. Bytes after the
declared root and its possible alignment byte likewise produce a warning (or
throw in strict mode); they remain in `RiffFile.bytes` but are not root children.
Missing alignment after a complete odd-sized chunk at its containing boundary
also produces a warning, or throws in strict RIFF parsing. This boundary check
does not prove alignment is correct between chunks; pad bytes need not be zero.
A successfully extracted string may still be wrong, especially when the heuristic fallback is used.

The SVG is a **preview** renderer: geometry, fills, strokes, transforms and
text placement may all be approximate or unsupported; it is not a round-trip format. A fountain
fill (`fill.type == "2"`) is written as `<linearGradient gradientUnits=
"userSpaceOnUse">` inside `<defs>`, one per object, with the ramp axis being the
projection of the object's local box onto the stored angle; radial fountains are
not decoded yet. Raster objects become `<image>` with a box-filtered PNG
thumbnail inline, so the preview is self-contained.

Text keeps the document's family, but appends metric-compatible faces
(`fontStack('Arial')` → `'Arial', 'Helvetica Neue', 'Helvetica', 'Liberation
Sans', 'DejaVu Sans', sans-serif`): a machine without the named font used to
land on the browser's serif default and change every line length. Newlines in a
CDR text block become `<tspan>`s, one per line.

---

## 5. Editing limits

CDR payloads are addressed by `(stream, offset, size)` and `loda` blobs contain
their own offset table plus a length-prefixed JSON block. Growing or shrinking a
payload would invalidate both, so the editor only performs **equal-size,
in-place** writes and otherwise throws `EditError`:

```js
doc.setObjectFill(rect, { c: 7, m: 0, y: 0, k: 0 });
// EditError: CMYK fill must keep its width: "255,0,0,0" (8) → "7,0,0,0" (6)
```

What *is* allowed:

* channel values that redistribute digits inside the 4-number block
  (`255,0,0,0` → `0,255,0,0`, i.e. cyan → magenta, exactly reproducing `re04`);
* outline widths with the same digit count;
* any matrix/bbox change (fixed-size 48 B / 16 B).

Appearance edits locate the exact inline JSON property and reject duplicate
keys on the target path, escaped target values, unsupported models and JSON
larger than 8 MiB. Colours require four integer channels in 0–255; the stored
model is retained (`CMYK,USER` quantizes through 0–100). The `model` option
is retained for compatibility but does not override the stored model. Outline
width must be finite and nonnegative. High-level colour setters refuse an
inactive or unsupported solid fill/outline instead of claiming to activate it;
they decode the prepared payload before committing and report the quantized
stored colour. Before editing, they also compare the current inline appearance
JSON with the object's decoded JSON and refuse if it changed outside the object
editor; write and reopen after such low-level changes. This is a semantic JSON
comparison, not byte-level provenance: it does not detect changes to binary
geometry or protect against deliberate mutation of both the model and stream.
The low-level `patchLoda*` functions operate on the supplied buffer directly
and do not validate payload ownership or activate styles.

Archive access reflects pending changes: `read()` and `streamByPath()` prefer a
mutable stream, then an entry replacement, then the ZIP entry (including an
exposed `ZipEntry.setData()` replacement). `mutableStream()` copies the latest
version, including a pending `replaceEntry()`; a later `replaceEntry()`
supersedes the mutable stream. `ZipEntry.setData()` is detected by `write()`,
but does not supersede an existing archive-level replacement or mutable stream,
even when called later. `flush()` and `write()` retain that precedence. These
byte arrays can be mutable;
use `mutableStream()` or `replaceEntry()` to register changes for write-back.
This ordering does not validate a manually replaced stream or guarantee that
its existing object offsets still point to the intended data. Translation prepares and validates the target and its descendants before
committing; rotation and scale prepare the target matrix and optional bbox
before committing. They compare decoded matrices and applicable bounding boxes
with the model and reject mismatches caused by low-level edits; write and reopen
before transforming such objects. Rotation and scaling also check the box when
using it as the default center even if `updateBbox: false`; when an explicit
center is provided and bbox updates are disabled, the bbox is deliberately not
checked or updated. These comparisons do not validate binary geometry, other
payloads, or model fields outside the checked values. These operations reject overlapping target payloads and
invalid or overflowing coordinates, and copy touched streams, increasing peak
memory. Before these edits and in-place appearance edits, the library checks that each
object came from this document and each used payload reference still matches
its parse-time value. Recursive translation also requires each visited object's
children to match the original sequence. This rejects foreign objects, reference
substitution, and edited group membership; reopen a document rather than reuse
objects from another instance. It does not prove that a caller has not directly
mutated stream bytes or other mutable model fields. The library also verifies
that each target matches its original RIFF descriptor and checks for overlaps
with other visible 16-byte descriptor candidates. It refuses edits on a match,
on RIFF warnings, or if the root stream or `content/dataFileList.dat` stream-ID
mapping has pending edits, even if those bytes are unchanged. Write and reopen
before using object edits after modifying either index. Direct archive writes
remain low-level and do not validate a manually replaced mapping or repair
references. This conservative check can reject non-descriptors and cannot detect references hidden in opaque
or unparsed data, untracked direct byte mutations, or other container streams;
it is not proof of exclusive ownership. Reopen after a root edit before editing
objects. Rotation and scale do not transform descendants, and if a
bbox exists but the outline is unavailable, they reject rather than silently
leave it stale. `updateBbox: false` explicitly leaves the bbox unchanged and can
therefore produce an inconsistent document; no bounds are checked for that bbox.

What is **not** implemented (yet): adding/removing objects, changing text
(`txsm` is variable-length), changing page setup, repacking streams. Those need
a structural re-encoder for `loda` and a stream relocator; the format notes in
§10 of the spec describe the path.

---

## 6. Guarantees and errors

* `write()` on an unmodified document returns **the same bytes** (identity, not
  a re-zip) — 51/51 corpus files.
* Unknown chunks/entries survive: nothing is regenerated that was not edited.
* Decoders are defensive: implausible sizes throw `BinaryError` only in strict
  mode; otherwise fields come back `null` and a warning is collected.
* `doc.warnings` aggregates RIFF warnings, layout warnings and enrichment
  notes. A clean X7 rebuild is silent: the size table is how every X7 file is
  built, so it only warns when the table cannot be located.

Error hierarchy: `CdrError` → `BinaryError`, `UnsupportedFormatError`,
`NotImplementedError`, `EditError`.

---

## 7. CLI

Installed as `cdr-js` (`bin/cdr-js.js`, zero dependencies):

```bash
cdr-js info    drawing.cdr [--json]
cdr-js tree    drawing.cdr [--chunks] [--depth N]
cdr-js objects drawing.cdr [--json]
cdr-js json    drawing.cdr [-o graph.json]
cdr-js streams drawing.cdr [--json]
cdr-js dump    drawing.cdr --chunk loda [--stream page1.dat] [--index N]
cdr-js bitmap  drawing.cdr [--list | --index N -o raster.png] [--format png|ppm]
cdr-js roundtrip drawing.cdr            # exit 0 = byte-identical
cdr-js svg     drawing.cdr -o preview.svg [--page N] [--master] [--background '#fff']

cdr-js translate drawing.cdr --dx 10 --dy 0  [-o out.cdr | --in-place] [--id 9]
cdr-js rotate    drawing.cdr --deg 45        [-o out.cdr | --in-place] [--id 9]
cdr-js scale     drawing.cdr --sx 2 --sy 2   [-o out.cdr | --in-place] [--id 9]
cdr-js fill      drawing.cdr --cmyk 0,255,0,0 -o out.cdr [--id 9]
cdr-js stroke    drawing.cdr --cmyk 255,0,0,0 --width 2 -o out.cdr [--id 9]
```

Conventions:

* text commands print to stdout (or `-o`);
* binary edits **refuse** to write without `-o`/`--in-place` (exit 2);
* `--json` gives machine-readable output for `info`, `objects`, `streams`,
  `roundtrip`;
* exit codes: `0` success, `1` runtime failure (`roundtrip` mismatch included),
  `2` usage error.
* `bitmap` prints a list unless `-o` is given; the output format follows the
  file extension (`.ppm` → PPM, otherwise PNG).

---

## 8. Tests

```bash
cd js
npm test              # 448 tests, ~27 s
npm run test:corpus   # corpus layer only
npm run typecheck     # tsc --checkJs over src/, bin/ and test/
```

| Suite | Tests | What it proves |
|-------|-------|----------------|
| `test/zip.test.js` | 208 | CRC-32/adler32 vectors, `inflateRaw` vs `node:zlib` across sample payloads, stored+deflate editing, byte-identical re-serialization |
| `test/riff.test.js` | 13 | chunk grammar, pad bytes, truncated containers, tolerant walk of the stored X7 container, `parseIndexed` (size table), X7 tree reconstruction, descriptor resolution for every leaf of `test.cdr` |
| `test/format.test.js` | 27 | every payload decoder against corpus facts (bbox, trfd, outl widths, fills, flags, X7 inflation), the calibrated CMYK conversion shows in §11.1, polygon reconstruction |
| `test/model.test.js` | 16 | pages/layers/objects, master page, names, fills, text, geometry-vs-bbox consistency over the whole corpus, SVG, JSON, X7 lowering and its style-table resolution |
| `test/detection.test.js` | 10 | the tolerant walk that finds objects a strict reader would drop: a page listing objects without a `layr`, a `layr` behind an extra list level, an `obj` nested in an `obj`, group paint order, salvage of an unreachable subtree, objects sitting straight on the page, drawable counts over the corpus, salvage of a drawable that no page claimed (and of a file with no page list at all), and the `diagnostics()` totals |
| `test/edits.test.js` | 11 | differential pairs (`re02`→`re11`/`re12`/`re23`, `re13`→`re24`), fill/outline edits, in-place constraints |
| `test/svg.test.js` | 15 | envelope, coordinate flip, primitives, rotation, text (metric-compatible font stack, real line breaks), multi-page, options, fountain fills as `<linearGradient>`, bitmap objects as `<image>`, paint order by `usdn` |
| `test/bitmap.test.js` | 16 | `Bitmaps.dat` records, stride padding, BGR order, checker orientation, multi-record/32-bpp walks, CMYK vs BGRA detection, thumbnails, base64, PNG/PPM round-trip, stored DEFLATE, BMP thumbnails |
| `test/corpus.test.js` | 9 | all 51 samples open, versions consistent, **byte-identical round-trip**, bitmap docs, differential invariants |
| `test/cli.test.js` | 15 | every CLI command as a subprocess, exit codes, write guards, `bitmap` export, `build` with paths/rotation |
| `test/types.test.js` | 4 | `types/index.d.ts` matches the runtime export surface |
| `test/build.test.js` | 23 | RIFF re-serialization (byte-identical on 50 corpus files), `loda` JSON rewrites with directory shifting, outline caps guarded by field presence, geometry patches, path payload rebuilds, rotation and corner radius, template-based document building and its self-check |
| `test/viewer.test.js` | 14 | the page viewer's maths: fitting, zoom around the cursor, limits, panning and clamping, stage → millimetre mapping, box percentages, paint order, the object filter (`matchesRow`), hit-testing (including `test.cdr`'s real overlapping objects) |
| `test/ui.test.js` | 6 | the actual page under jsdom: dropping a `.cdr` draws the page at a fitting scale, the object list, per-object scores, the Corel-thumbnail toggle, zoom buttons (in/out/1:1/fit), page navigation, click-to-select with the highlight box and its ink line, double-click-to-frame, a two-finger pinch that zooms without selecting, the `Unplaced objects`/`Без геометрии` reporting, a file that draws nothing saying so, and SVG → CDR through the page |
| `test/browser.test.js` | 1 | the browser render check (`tools/render`): the whole corpus opens, renders in headless Chromium and is compared with Corel's previews (skipped unless `tools/render/node_modules` is installed — see §9) |
| `test/web.test.js` | 53 | the demo page helpers: `describe`/`pageSvg`/`bitmapPreview`, template painting, `parseSvg`/`parsePathData`, alpha flattening, sheared shapes, `<use>` expansion, gradient mid-colour, angles and `gradientTransform`, fountain writing, clip reporting, stroke caps/joins/dashes, the vector writer (rotation, paths, corner radius) and the raster bridge with its self-check |

---

## 9. Validation method

The strongest available oracle is CorelDRAW itself: `samples/` contains
differential pairs produced by changing one property in Corel and saving.

```js
const doc = CdrDocument.open(read('re02_rect.cdr'));
doc.translateObjectMm(firstObject(doc), 10, 0);

const ours = firstObject(CdrDocument.open(doc.write()));
const reference = firstObject(CdrDocument.open(read('re11_rect_moved.cdr')));
assert.deepEqual(ours.bbox, reference.bbox);       // exact
assert.equal(ours.transform.tx, reference.transform.tx);
```

Rendering was validated separately by rasterising the SVG with `sharp` and
comparing with `previews/page1.png` measurements (a 50 × 30 mm rectangle at
x 18.56 mm, a 40 mm circle centred, a 100 × 100 mm rounded square), and then for
the whole corpus: every page is compared with Corel's own thumbnail at the
thumbnail's size and the match is reported in percent (mean 99.78 %, 25 files
pixel-identical, nothing below 97.63 % — the table is in
`docs/CDR-FORMAT-SPEC.md` §11.2). The same comparison is what the web app shows
under the preview (`web/fidelity.js`).

Rasterising in Node needed `sharp`; the same numbers now come out of a real
browser engine instead, through [`tools/render`](../tools/render/README.md):
`@sparticuz/chromium` (the AWS Lambda build, so nothing has to be installed
system-wide) renders the library's own SVG and `web/fidelity.js` scores it —
51 samples at **99.59 %** mean in ~3 s, and 17 real pre-ZIP files from
`saniainf/CorelDraw` at **92.11 %** worst-case 77.15 %, which is where the
remaining drawing work is.

---

## 10. Extending

1. **New payload**: add `src/payload/<name>.js` with `decode<Name>()` and, if it
   is fixed-size, a `patch<Name>()`; register it in `src/payload/index.js` and
   `types/index.d.ts` (the drift test enforces the latter).
2. **New chunk in the object graph**: consume it in
   `CdrDocument#_lowerObject` and add it to `OBJECT_CONSUMED`, otherwise it will
   appear in `object.unknown`.
3. **New container layout**: extend `CdrArchive#detectLayout` and
   `container/zcf.js`; the rest of the stack only needs `riff()`,
   `dataStreams()`, `metadata` — and, when the payloads are inline
   (`inlinePayloads`), `riff().bytes` alone. `raw-riff` (`isRawRiffDocument`,
   `_parseRawRiff`) is the worked example: the file *is* the RIFF, there is no
   `zip`, and edits are refused rather than dropped.
4. **Variable-length writing**: implement `loda` structural re-encoding
   (section table + JSON length prefix) and a stream relocator that rewrites the
   16-byte descriptor; the RIFF tree itself never needs resizing.

---

## 11. Performance notes

* Streaming-free but allocation-light: streams are read once and cached per
  archive; edits are copy-on-write (a stream is cloned on first mutation).
* A full open + write cycle for `test.cdr` (1.6 MB archive, 19 entries, 9.3 MB
  of streams after inflation) takes ~90 ms; opening all 51 corpus samples takes
  ~0.3 s and the complete test suite (including byte comparisons of every
  sample) runs in ~6 s.
* The pure-JS inflater handles the corpus without native modules; `write()`
  without edits never re-compresses anything.
* A CMYK raster is downsampled **in ink space**: `bitmapThumbnail()` averages
  the four channels per output pixel and runs the press model once, instead of
  converting all 2.3 M pixels of `test.cdr`'s 2097 × 1107 plate and then
  averaging RGB. `pageSvg()` for that page went from ~1.1 s to ~0.16 s, and
  averaging ink is the honest reading of a thumbnail — it says "this pixel
  covers this much of each plate". Matching Corel's thumbnail moved by 0.03
  percentage points (97.66 → 97.63 %).

---

## 12. Relationship to the Rust crates

The JS library mirrors `rust/crates/cdr-dat` (container/RIFF/payload) and
`rust/crates/cdr-model` (document graph), with the same confidence labels and the
same verification samples. The Rust workspace remains the reference for research
tooling (entropy maps, FFI, CLI `cdr-lab`); the JS package targets runtime
consumers that cannot ship a native binary — browsers, Electron/Tauri front
ends, and Node services.

---

## 13. Demo web application

[`web/`](../web) is a single-page showcase that runs the library **unbundled**
in the browser: the page imports `/js/src/index.js` as an ES module, so there is
no build step and no duplicated parser.

* **The dropped file is viewed, not just converted.** `doc.toSVG({ pageIndex })`
  per page is drawn through an `<img>` blob (embedded SVG scripts never
  execute) on a stage that behaves like an image viewer: wheel zoom anchored at
  the cursor, drag to pan, `1:1` at 96 dpi, fit, page navigation and keyboard
  shortcuts. `web/viewer.js` holds the DOM-free maths; the object list comes
  from the model (`objectRows`) in paint order, a row click highlights the
  shape through a percentage-positioned overlay, hovering a row outlines it in
  dashed form, and a click on the page picks the topmost object under the
  cursor (`hitTest`); a double-click on a row frames that object (`boxView`).
  An `Эскиз Corel` button puts CorelDRAW's own thumbnail on the stage, so the
  render can be blinked against the original instead of trusted as a number.
  When a page carries more than eight objects the list grows a filter
  (`matchesRow`: name, text content and kind, case-insensitive) so a drawing
  with hundreds of shapes can be searched by a word that is on the page.
  A row with no name of its own is labelled by what it is (rectangle, ellipse,
  path, raster, group) so the list never shows a bare size. Every row carries a
  swatch of the object's ink (a solid fill, a two-stop
  preview for a fountain, a dashed outline for "no fill"), which turns the list
  into the layer panel a reader expects.
  The selected object also reports its ink — a swatch plus `C… M… Y… K…` read
  off the payload and painted through the document's press (`inkTargetsFor`),
  both ends for a fountain, `без заливки` for an outline-only shape.
  Once the page has been scored against Corel's thumbnail,
  `regionStats()` scores each object's own box, so the list shows which shape
  is off (the plate's raster: ~95 %, its text: ~30 % on a font-less machine)
  instead of one number for the whole page. JSON export and per-page/all-page
  downloads stay where they were. Each page is exported on first show and
  cached (`svgForPage`), with the next one warmed while idle, so a many-page
  document does not pay for every page before drawing the first. Each page uses
  its own `page.size`, and the
  raster strip prints through the document's press with `bitmapThumbnail`
  (ink-space averaging: one CMYK look-up per output pixel, ~50 ms instead of
  ~1.5 s for `test.cdr`'s 2097 × 1107 plate).
* **SVG → CDR has two paths.** The default is the vector writer from §14:
  `parseSvg()` turns `rect`/`circle`/`ellipse`/`path`/`polygon`/`polyline`/`line`
  into `ShapeSpec`s (rotation as an angle, curves and arcs flattened to segments,
  all subpaths of one element kept in one object so holes stay holes, `<style>`
  classes and `display:none` honoured, `<use>` expanded into copies, sheared shapes emitted as exact contours,
  alpha composited over the white page, stroke caps/joins carried where the
  template can store them) and
  `buildVectorCdr()` clones template objects, so the download is an editable
  Corel document. The raster fallback draws the whole SVG into canvas and paints
  it into the `Bitmaps.dat` stream of a Corel-authored template, rewriting only
  `bbox`, `obbx` and the `trfd` matrix; payload lengths are untouched, so no
  descriptor moves. Both re-open their own output and refuse to return a file
  whose raster dimensions or object boxes disagree. Both downloads are labelled
  *experimental*: CorelDRAW itself has not been used to open the result.

* **Both directions are scored against a reference.** For CDR → SVG the page
  compares its export with `previews/pageN.png` — CorelDRAW's own thumbnail,
  the only ground truth in the file — and reports the share of pixels that stay
  within 24/255 of it, with a heat map of the rest. For SVG → CDR it renders
  the source SVG and the rebuilt page at the same size and crops the page to
  the box the writer used (`contentCrop()`), so the score measures what the
  conversion kept rather than where it moved the drawing.

The DOM-free half (`web/convert.js`, `web/fidelity.js`, `web/svg-to-cdr.js`) is
covered by `test/web.test.js`, so the demo cannot silently rot as the library
changes.

---

## 14. Writing documents (experimental)

Reading and in-place editing came first; this is the layer that *creates*
documents, and it is deliberately template-based.

| Module | What it does |
|--------|--------------|
| `src/riff-writer.js` | Serializes node trees with sizes **re-measured**; `serializeRiff` writes zero padding and may drop unparsed bytes. `serializeRiffFile` attempts to restore original padding and throws `EditError` unless the result is byte-identical to the parsed source. |
| `src/payload/loda-write.js` | Length-changing surgery on `loda`: locate the inline JSON, replace one value while keeping every other byte, fix `json_len`, `total_size` and the directory entries that point past the JSON, then **re-decode** the payload and refuse it if the object kind, geometry or directory moved. The byte check is exact: nothing after the JSON may change except its position. |
| `src/payload/loda-path.js` | Path (`type_code 3`) payloads: `splitLoda` / `joinLoda` rebuild the header and the `N + 1` directory around a **new** geometry section, so the point count is free. `buildPathLoda` takes absolute page points, applies contour flags and patches the fill/stroke JSON, then re-decodes to prove the point count survived. |
| `src/model/build.js` | `buildShapeDocument(template, shapes)` clones a rectangle/ellipse/path object that CorelDRAW itself wrote, patches its geometry and colours, writes fresh `bbox`/`obbx`/`trfd`/`spid` descriptors, appends payloads to the template's data stream and rebuilds `root.dat`. Rotation becomes a real object matrix; paths come from a second template document. |

Before modifying the main template, the builder compares its exact RIFF bytes
with the tree serialized by `serializeRiff` and throws `EditError` if they
differ. This deliberately rejects nonzero original padding, unparsed bytes,
and indexed/headerless bodies when they cannot survive that writer; it does
not guarantee that other streams or document semantics are preserved. The
builder intentionally replaces page objects. A no-edit `doc.write()` remains a
separate byte-identical fast path. For deliberate low-level tree edits,
`toRiffNode` plus `serializeRiff` is still available but can discard opaque
container data or change padding; callers must assess that risk themselves.

```js
import { buildShapeDocument } from '@libcdr/cdr';

const { bytes } = buildShapeDocument(template, [
  { kind: 'rectangle', box: { x: -80, y: 40, width: 60, height: 40 }, fill: [47, 91, 234] },
  { kind: 'ellipse', box: { x: 10, y: 40, width: 40, height: 40 }, fill: [230, 60, 40],
    stroke: [0, 0, 0], strokeWidthMm: 0.5 },
  // A 60 × 40 rectangle turned by 30°: `size` is the object's own size, `box`
  // is the axis-aligned box of the rotated result.
  { kind: 'rectangle', box: { x: 20, y: -60, width: 66.96, height: 55.98 },
    size: { width: 60, height: 40 }, rotationDeg: 30, cornerRadiusMm: 3, fill: [0, 160, 90] },
  // Free-form contour, absolute page millimetres.
  { kind: 'path', box: { x: 0, y: 0, width: 1, height: 1 }, closed: true, fill: [40, 40, 200],
    points: [{ x: -70, y: -90 }, { x: 10, y: -100 }, { x: -20, y: -30 }] },
], {
  // A document that already contains a path object — the writer clones its
  // payload layout instead of inventing one.
  templateDocuments: [pathTemplate],
});
```

Colours deserve a note, because the writer does **not** use the textbook
`255(1-c)(1-k)` conversion. It inverts the calibrated press model of the
exporter (`cmykToRgb`, see `docs/CDR-FORMAT-SPEC.md` §11.1): the four channels
are searched so that the stored ink *renders* as the requested RGB, which is
exactly how CorelDRAW converts an RGB colour into the document space. The naive
formula turned `#2f5bea` into `#4571a5` when the file was read back — 65 levels
off on the green channel; the search keeps every in-gamut colour within a few
levels and clips the rest to the nearest printable mix. Neutrals stay on the
black ramp (`#000000` → `K 100`), so black text does not become rich black, and
among recipes that look the same the simplest one wins (fewest inks, then least
total ink) — the one a prepress operator would write.

`rotationDeg` is counter-clockwise in page space (Y-up), so it is the same
number an SVG user computes as `-rotate(θ)`. `strokeCap` / `strokeJoin` use
Corel's numbering (0 butt / 1 round / 2 square, 0 miter / 1 round / 2 bevel) and
are only stored when the template payload actually has `endCaps` / `joinType` —
object payloads written by this Corel version carry just colour and width, so
`buildShapeDocument()` warns instead of pretending. `cornerRadiusMm` writes the
rectangle's `f64` radius slot (a fraction of half the shorter side);
`box` must be the box of the **rotated** shape — `rotatedExtents()` computes it
when you know the size and angle. Paths accept a zero-height box, because a
horizontal line is a legal Corel object (`re06_line`).

Rules that keep this honest:

* **Nothing is synthesised from nothing.** Every new object starts as a copy of
  a real Corel object (found by kind + presence of an inline `primaryColor`), so
  its `loda` layout, `ftil`, `trfd` and `flgs` come from the file itself.
* **Only verified fields change.** Geometry, inline colour strings, the three
  numeric placement blocks and the descriptor table. Unknown sections are
  copied verbatim.
* **Every payload is checked before use** and the finished document is
  re-parsed: object count and all four box edges must match the request, or the
  call throws `EditError` instead of returning a broken file.
* **Not validated against CorelDRAW.** The output re-parses correctly and
  renders as expected through this library's SVG exporter, but Corel itself has
  never opened it. Treat it as experimental, keep the template's page setup.

CLI:

```bash
cdr-js build template.cdr --rect -80,40,60,40,47,91,234 \
                         --ellipse 10,40,40,40,230,60,40 \
                         --rect -80,-60,120,50,20,160,90,stroke=0,0,0,sw=0.5 -o new.cdr
cdr-js build template.cdr --shapes shapes.json -o new.cdr

# rotation, rounded corners and a contour (needs a path-bearing template)
cdr-js build template.cdr --rect -80,40,60,40,47,91,234,rotate=25 \
                         --path "-70,-90 10,-100 -20,-30" \
                         --path-template path_template.cdr -o new.cdr
```

Per-shape options after the box: `r,g,b` (bare colour), `fill=r,g,b`, `none`,
`stroke=r,g,b`, `sw=MM`, `rotate=DEG`, `r=MM` (corner radius) and `size=w,h`
(untransformed size, needed when the box is already rotated). A bare
`--rotate DEG` applies to every shape that does not carry its own.

Для абзацного объекта `object.loda.paragraphFrame` содержит `status: 'decoded'`
и локальные поля `widthMm`/`heightMm`, либо `status: 'unresolved'` и `reason`.
Это сведения из исходного loda, а не редактируемая рамка или результат вёрстки;
сложный контур может иметь другую ширину. `decodeParagraphFrame(bytes, coreVersion)`
и `decodeLoda(bytes, coreVersion)` требуют известной поддерживаемой версии для
чтения размеров. `doc.diagnostics().textLayout` отдельно считает прочитанные и
неразрешённые размеры; предупреждение о неподдерживаемой вёрстке остаётся.

`decodeTxsm(...).sourceParagraphAlignment` и одноимённое поле `object.text`
сообщают явно заданное выравнивание исходного абзаца (left, center, right,
justify, force-justify) только для поддержанной структуры modern story без
переопределений абзаца. `null` означает, что значение не определено, а не
обязательно left. Это снимок источника: после правки текста он не пересчитывается,
не меняет исходный файл и не управляет SVG или вёрсткой абзацной рамки.

Для поддержанной modern story рамки `decodeTxsm(...).sourceFrame` и
`object.text.sourceFrame` содержат четыре исходных знаковых слова и состояние
JSON стиля. `style.json` сохраняет его текст до 65536 байтов (ограничение в
байтах источника; завершающие NUL удалены), в том числе ещё не разобранные поля;
`verticalJustifyRaw` — только исходное число без установленного поведения.
Неизвестные/старые версии и неподдержанные истории дают `null`, повреждённый
или слишком большой JSON отражён в `style.status` и диагностике. Это не bbox,
не текущая редактируемая геометрия и не вёрстка. Данные не применяются к SVG.

Восстановленные из `clpt`/`vect` вне страниц объекты и их потомки помечены
`unplacedVectorContainer`, а `diagnostics().unplacedVectorObjects` считает их
отдельно. По умолчанию они по-прежнему предварительно отображаются на первой
странице. `doc.toSVG({includeUnplacedVectors:false})` позволяет исключить их;
та же опция доступна для `contentBox(pageIndex, options)` и
`pageFrame(pageIndex, options)`. Она не меняет модель/файл и может скрыть
необходимую часть рисунка, так как связи ресурсов и PowerClip пока неизвестны.

#### Ссылки контейнерной заливки (экспериментально)

Для наблюдаемой структуры X7 `loda.containerFill` содержит идентификатор и
три сырых слова либо причину, почему аргумент не удалось разобрать. Уникальное
соответствие этому идентификатору среди корней `clpt` отражается в
`object.containerFillLink` с `sourceObjectId`; отсутствующая или
неоднозначная ссылка имеет статус `unresolved`. `unplacedVectorId` —
зафиксированный immediate `spnd` корня восстановленной ветви. Эти поля —
снимок на момент открытия документа, не операция редактирования и не гарантия
корректного размещения содержимого. Вложенные ссылки тоже учитываются.

`diagnostics().containerFills` считает найденные и неразрешённые связи,
включая master и вложенные ветви; `rendered: false` описывает поведение
экспорта по умолчанию. `toSVG({experimentalContainerClips:true})` пробует
обрезать некоторые X7-контейнеры; это приближение **может ухудшить** результат.
Поддерживаются только прямые прямоугольные владельцы страниц без поворота,
с единственным невложенным источником-группой с единичной матрицей и
наблюдаемыми флагами `1,0,1`. Остальные остаются как прежде. Для обработанных
объектов источник показывается в контейнере даже при
`includeUnplacedVectors:false`; для необработанных ветвей этот параметр
по-прежнему их скрывает. UI показывает отдельную экспериментальную кнопку;
список объектов, contentBox и диагностика описывают исходную модель, а не
фактически отрисованные экспериментом объекты. Несмотря на найденную связь, `includeUnplacedVectors:false` может скрыть
нужное содержимое. Неизвестные версии и повреждённые структуры не угадываются;
при неразбираемой таблице аргументов наличие самой ссылки нельзя установить.


#### Плашечные цвета в SVG

Исходные плашечное имя, оттенок и альтернативные каналы не меняются. Для
простых заливок, обводок, градиентов и двухцветных узоров SVG приближённо
учитывает оттенок CMYK-альтернативы: каналы умножаются на `tint / 100` до
преобразования CMYK в RGB. Это не точная симуляция краски, бумаги или
цветопрофиля плашечной палитры. Оттенок RGB-альтернатив пока не применяется;
частичные оттенки отдельных фрагментов текста по-прежнему не декодируются.
`diagnostics().spotColors.tinted` считает исходные объекты, а не корректность
визуализации. Сохранение CDR не изменяется.
