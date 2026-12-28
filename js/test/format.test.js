/**
 * Format-level tests: container layout, RIFF walking, indirection resolution,
 * payload decoders and the corpus-verified constants.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CdrArchive,
  CdrDocument,
  RiffFile,
  IndirectionRecord,
  STREAM_IMMEDIATE,
  collectIndirections,
  parseDataFileList,
  decodeBbox,
  decodeTrfd,
  decodeFild,
  decodeOutl,
  decodeFont,
  decodeStlt,
  decodeObjectStyleTable,
  iccCmykTransform,
  decodeTxsm,
  decodeLoda,
  extractFill,
  kindFromCode,
  decodeTxtj,
  decodeSpriteId,
  decodeFlags,
  decodeVersion,
  decodeColorBlock,
  colorModelName,
  COLOR_MODEL,
  formTypeForCoreVersion,
  coreVersionForFormType,
  FORMAT_VERSIONS,
  UNITS_PER_POINT,
  parseColorString,
  cmykToRgb,
  cmykToCss,
  INK_TARGETS,
  inkTargetsFor,
  transformProperties,
  matrixDecomposition,
  decodeX7Riff,
  isX7CompressedRiff,
  rectExtentsMm,
  ellipseExtentsMm,
  xmlAttributes,
  xmlColorProfile,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');

/** @param {string} name */
const read = (name) => new Uint8Array(readFileSync(path.join(samples, name)));

/** Read a decoded payload by chunk name and target stream. */
function payloadOfStream(archive, chunkName, basename) {
  const riff = archive.riff();
  const streams = archive.dataStreams();
  const entries = collectIndirections(riff.root, riff.bytes, archive.dataFileList);
  const out = [];
  for (const entry of entries) {
    if (entry.chunk.name !== chunkName) continue;
    if (basename && entry.target.basename !== basename) continue;
    const stream = streams.get(entry.target.path);
    if (!stream) continue;
    out.push({
      entry,
      bytes: stream.subarray(entry.record.offset, entry.record.end),
    });
  }
  return out;
}

test('container: modern layout and stream list', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  assert.equal(archive.layout, 'modern');
  assert.equal(archive.mimetype, 'application/x-vnd.corel.zcf.draw.document+zip');
  assert.deepEqual(archive.dataFileList, ['data1.dat', 'masterPage.dat', 'page1.dat']);
  assert.equal(archive.rootPath, 'content/root.dat');
});

test('container: X7 keeps its own layout, MIME and sidecars', () => {
  const name = 'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr';
  if (!existsSync(path.join(samples, name))) return;
  const archive = CdrArchive.open(read(name));
  assert.equal(archive.layout, 'legacy-x7');
  assert.equal(archive.rootPath, 'content/riffData.cdr');
  assert.equal(archive.mimetype, 'application/x-vnd.corel.draw.document+zip');
  assert.deepEqual(archive.dataFileList, []);
  assert.equal(archive.metadata.coreVersion, 1500);
  assert.equal(archive.coreVersion(), 1500);
  assert.equal(archive.version().product, 'X7');
  assert.equal(archive.riff().formType, 'CDRF');
  assert.deepEqual(archive.riff().warnings, ["short unparsed tail at 23700 inside 'LIST stlt' (4 bytes)"],
    'the rebuilt body retains its short, uninterpreted style-table tail');

  const stored = archive.read('content/riffData.cdr');
  assert.equal(
    RiffFile.parse(stored).warnings.length,
    2,
    'the stored `LIST cmpr` payloads are still reported by a plain walk',
  );
  assert.equal(isX7CompressedRiff(stored), true);
  const x7 = decodeX7Riff(stored);
  assert.equal(x7.inflated.length, 30_910, 'both CPng frames concatenate to the body');
  assert.equal(String.fromCharCode(...x7.inflated.subarray(0, 4)), 'LIST');
  assert.deepEqual(
    x7.blocks.map((block) => [block.offset, block.compressedSize, block.uncompressedSize]),
    [
      [0x76, 4995, 30_242],
      [0x13f9, 174, 668],
    ],
  );
  // The body has no usable container sizes; the trailing frame is the table.
  assert.deepEqual(x7.warnings, []);
  assert.equal(x7.body.length, 30_242);
  assert.equal(x7.sizeTable.length, 167);
  assert.equal(x7.sizeTable[0], 24_410);
  assert.equal(x7.tableOffset, 0x13f9);
  // Payload sizes come from the LIST cmpr table, never from RIFF sizes.
  assert.ok(x7.blocks.every((block) => block.tableSized));
});

test('riff: root form and chunk tree', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  const riff = archive.riff();
  assert.equal(riff.formType, 'CDRT');
  assert.equal(riff.root.id, 'RIFF');
  assert.equal(riff.root.size, riff.bytes.length - 8);

  const forms = new Set([...riff.root.walk()].filter((c) => c.isList).map((c) => c.form));
  for (const expected of ['doc', 'page', 'gobj', 'layr', 'obj', 'lgob', 'trfl', 'filt', 'otlt']) {
    assert.ok(forms.has(expected), `expected LIST '${expected}' in the tree`);
  }
});

test('riff: every sample parses and keeps chunk sizes consistent', () => {
  const names = ['test.cdr', 're02_rect.cdr', 're07_text_arial12.cdr', 're25_page2.cdr'];
  for (const name of names) {
    const archive = CdrArchive.open(read(name));
    const riff = archive.riff();
    for (const chunk of riff.root.walk()) {
      if (chunk.isList) {
        assert.ok(chunk.size >= 4, `${name}: LIST '${chunk.form}' has a form type`);
      } else {
        assert.equal(chunk.dataOffset + chunk.size, chunk.dataOffset + chunk.dataLength +
          Math.max(0, chunk.size - chunk.dataLength));
      }
    }
  }
});

test('indirection: size-16 records resolve through dataFileList', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  const riff = archive.riff();
  const entries = collectIndirections(riff.root, riff.bytes, archive.dataFileList);
  assert.ok(entries.length > 20, 'corpus root.dat is mostly indirections');

  const immediate = entries.filter((e) => e.record.isImmediate);
  assert.ok(immediate.length > 0, 'immediate records exist (vrsn / flgs / usdn)');

  const vrsn = entries.find((e) => e.chunk.name === 'vrsn');
  assert.ok(vrsn.record.isImmediate);
  assert.equal(vrsn.record.size, 2);
  assert.equal(decodeVersion(new Uint8Array(0), vrsn.record).coreVersion, 2600);

  for (const entry of entries) {
    if (entry.record.isImmediate) continue;
    assert.ok(entry.target.path, `stream ${entry.record.streamId} resolves`);
    assert.ok(
      entry.target.path.startsWith('content/data/'),
      `unexpected stream path ${entry.target.path}`,
    );
  }
});

test('indirection: record serialisation round-trips', () => {
  const record = new IndirectionRecord(1, 296, 0x56ae, 0);
  const bytes = record.toBytes();
  assert.deepEqual(IndirectionRecord.parse(bytes), record);
  assert.equal(record.end, 0x56ae + 296);
  assert.equal(record.isImmediate, false);
  assert.equal(new IndirectionRecord(STREAM_IMMEDIATE, 4, 11).immediateValue, 11);
});

test('dataFileList parsing tolerates CRLF and blank lines', () => {
  assert.deepEqual(parseDataFileList('a.dat\r\n\r\n b.dat \n'), ['a.dat', 'b.dat']);
});

test('format version: form letter ↔ CoreVersion table is consistent', () => {
  for (const version of FORMAT_VERSIONS) {
    assert.equal(formTypeForCoreVersion(version.coreVersion), version.form);
    assert.equal(coreVersionForFormType(version.form), version.coreVersion);
  }
  // Unknown minor revisions are not extrapolated (the letter sequence is a
  // format-generation counter consumed by minor revisions).
  assert.equal(formTypeForCoreVersion(2440), null);
  assert.equal(formTypeForCoreVersion(9999), null);
  assert.equal(coreVersionForFormType('CDRT'), 2600);
  assert.equal(coreVersionForFormType('XXXX'), null);
});

test('format version: whole 15..26 corpus matches metadata', () => {
  const names = [
    ...Array.from({ length: 12 }, (_, i) => i + 15),
    '24.3',
    '25.1',
  ];
  for (const version of names) {
    const name = `Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла ${version}.cdr`;
    if (!existsSync(path.join(samples, name))) continue;
    const archive = CdrArchive.open(read(name));
    const version0 = archive.version();
    assert.ok(version0.formMatches, `${version}: metadata CoreVersion matches the RIFF form letter`);
    assert.equal(version0.coreVersion, archive.metadata.coreVersion);
  }
});

test('units: points convert to raw outline units', () => {
  assert.equal(Math.round(0.5 * UNITS_PER_POINT), 1764);
  assert.equal(Math.round(4.0 * UNITS_PER_POINT), 14111);
  assert.equal(Math.round(12 * UNITS_PER_POINT), 42333);
  assert.equal(Math.round(36 * UNITS_PER_POINT), 127000);
});

test('payload: legacy inline fill (`type: 0`, pre-2019 writer) is a solid', () => {
  // Genuine CorelDRAW 2017 JSON: `"type":"0"` plus a `CMYK,USER` colour
  // with the all-zero GUID is a real K100 fill (`Mahal.cdr`). The current
  // writer's `"type":"0"` slot colour (`CMYK255,USER`, real GUID) is not.
  const legacy = Buffer.from(
    '{"fill":{"type":"0","primaryColor":"CMYK,USER,0,0,0,100,100,00000000-0000-0000-0000-000000000000"}}',
    'utf8',
  );
  assert.deepEqual(extractFill(new Uint8Array(legacy)), { space: 'cmyk', c: 0, m: 0, y: 0, k: 255 });
  const modern = Buffer.from(
    '{"fill":{"type":"0","primaryColor":"CMYK255,USER,0,0,0,255,100,cccd19cb-4675-4a5e-8bda-d0bbbaab8af0"}}',
    'utf8',
  );
  assert.equal(extractFill(new Uint8Array(modern)), null);
});

test('payload: loda opacity argument (0x1f40) reads per-mille alpha', () => {
  // Minimal argument table: one argument of type 0x1f40 at offset 40, with
  // the value behind 14 bytes (the >= 1300 layout `readOpacity` documents).
  const bytes = new Uint8Array(96);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 96, true);
  view.setUint32(4, 1, true); // one argument
  view.setUint32(8, 20, true); // offsets table
  view.setUint32(12, 24, true); // types table
  view.setUint32(16, 3, true); // chunk type: path
  view.setUint32(20, 40, true); // argument at 40
  view.setUint32(24, 0x1f40, true);
  view.setUint16(40 + 14, 500, true); // 500 per mille = 50 %
  assert.equal(decodeLoda(bytes).opacity, 0.5);
  view.setUint16(40 + 14, 1000, true);
  assert.equal(decodeLoda(bytes).opacity, 1);
});

test('payload: a wrapped 0x1f40 argument is not an opacity claim', () => {
  // Modern writers wrap the argument in a `0x514` sub-record whose zero
  // padding sits exactly where the plain layout keeps its per-mille value.
  // Reading it anyway turned 55 opaque shapes across the real-file corpus
  // fully transparent; the wrapped record must yield "no opacity".
  const bytes = new Uint8Array(96);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 96, true);
  view.setUint32(4, 1, true);
  view.setUint32(8, 20, true);
  view.setUint32(12, 24, true);
  view.setUint32(16, 3, true);
  view.setUint32(20, 40, true);
  view.setUint32(24, 0x1f40, true);
  view.setUint32(40, 0x514, true); // wrapped sub-record tag
  view.setUint32(44, 117, true);
  assert.equal(decodeLoda(bytes).opacity, null);
});

test('payload: loda kinds include paragraph text and the alt path types', () => {
  assert.equal(kindFromCode(6), 'text');
  assert.equal(kindFromCode(37), 'path');
  assert.equal(kindFromCode(38), 'path');
});

test('payload: bbox decodes to millimetres', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  // page1.dat carries a page-level box and the object box; the object box is
  // the 500 000 × 300 000 one.
  const boxes = payloadOfStream(archive, 'bbox', 'page1.dat').map((entry) => decodeBbox(entry.bytes));
  const bbox = boxes.find((candidate) => candidate.width === 50 && candidate.height === 30);
  assert.ok(bbox, 'object bbox found');
  assert.equal(bbox.widthUnits, 500_000);
  assert.equal(bbox.heightUnits, 300_000);
});

test('payload: trfd matrix + derived properties', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  const payloads = payloadOfStream(archive, 'trfd', 'page1.dat');
  const { matrix } = decodeTrfd(payloads.at(-1).bytes);
  assert.ok(matrix);
  assert.equal(matrix.xx, 1);
  assert.equal(matrix.yy, 1);
  const props = transformProperties(matrix);
  assert.equal(props.rotationDeg, 0);
  assert.equal(props.scaleX, 1);
  assert.ok(Math.abs(props.txMm - -85.0713) < 1e-9);
});

test('payload: rotated sample reports 45° (and a sheared matrix)', () => {
  const archive = CdrArchive.open(read('re12_rect_rotated45.cdr'));
  const payloads = payloadOfStream(archive, 'trfd', 'page1.dat');
  const { matrix } = decodeTrfd(payloads.at(-1).bytes);
  const props = transformProperties(matrix);
  assert.ok(Math.abs(props.rotationDeg - 45) < 1e-6);
  // Corel re-expresses the rotated shape: the stored matrix is a 45° rotation
  // combined with a non-uniform scale, so `hypot` scales are not 1.
  assert.ok(props.scaleX > 0 && props.scaleX < 1);
  const decomposed = matrixDecomposition(matrix);
  assert.ok(Math.abs(decomposed.rotationDeg - 45) < 1e-6);
  assert.ok(Math.abs(decomposed.determinant - props.scaleX * decomposed.scaleY) < 1e-6);
});

test('payload: fild solids (cyan / magenta / none)', () => {
  const solids = (name) =>
    payloadOfStream(CdrArchive.open(read(name)), 'fild')
      .map((entry) => decodeFild(entry.bytes))
      .filter((fild) => fild.color !== null);

  assert.deepEqual(solids('re03_rect_fill_c100.cdr').at(-1).color, {
    space: 'cmyk',
    c: 255,
    m: 0,
    y: 0,
    k: 0,
  });
  assert.deepEqual(solids('re04_rect_fill_m100.cdr').at(-1).color, {
    space: 'cmyk',
    c: 0,
    m: 255,
    y: 0,
    k: 0,
  });
  assert.equal(solids('re22_no_fill.cdr').length, 0, 're22 has no solid style record');
});

test('payload: outl widths 0.5pt / 4pt and red stroke', () => {
  const widths = (name) =>
    payloadOfStream(CdrArchive.open(read(name)), 'outl')
      .map((entry) => decodeOutl(entry.bytes))
      .filter((outl) => outl.widthRaw !== null);

  /** The thickest line in a file — the one the drawing is about. */
  const widest = (name) => widths(name).reduce((a, b) => (b.widthRaw > a.widthRaw ? b : a));

  const re02 = widest('re02_rect.cdr');
  assert.equal(re02.widthRaw, 1764);
  assert.ok(Math.abs(re02.widthPt - 0.5) < 1e-3);

  // The same file also holds two stub records that store a 1-unit hairline
  // (0.0003 pt). They are readable, and reading them is the point: the old
  // byte-pattern scan reported "no width" for both.
  const stubs = widths('re02_rect.cdr').filter((outl) => outl.widthRaw === 1);
  assert.equal(stubs.length, 2);
  assert.equal(stubs[0].layout, 'modern');
  assert.deepEqual(stubs[0].color, { space: 'rgb', r: 0, g: 100, b: 0 });

  const re15 = widest('re15_outline_thick.cdr');
  assert.equal(re15.widthRaw, 14111);
  assert.ok(Math.abs(re15.widthPt - 4) < 1e-3);

  const red = payloadOfStream(CdrArchive.open(read('re21_outline_red.cdr')), 'outl')
    .map((entry) => decodeOutl(entry.bytes))
    .find((outl) => outl.color);
  assert.deepEqual(red.color, { space: 'cmyk', c: 0, m: 255, y: 255, k: 0 });
});

test('payload: font table records', () => {
  const archive = CdrArchive.open(read('test.cdr'));
  const fonts = payloadOfStream(archive, 'font', 'data1.dat').map((p) => decodeFont(p.bytes));
  assert.ok(fonts.length >= 2, 'test.cdr embeds a font table');
  assert.ok(fonts.some((font) => font.family === 'Arial'));
  assert.ok(fonts.every((font) => font.nameSlotBytes === 64));
  assert.ok(fonts.some((font) => font.postscriptName));
});

test('payload: stlt font sizes (12pt / 36pt)', () => {
  const twelve = payloadOfStream(CdrArchive.open(read('re19_text_hello_only.cdr')), 'stlt');
  const thirtySix = payloadOfStream(CdrArchive.open(read('re20_text_size_diff.cdr')), 'stlt');
  assert.ok(Math.abs(decodeStlt(twelve[0].bytes).fontSizePt - 12) < 1e-3);
  assert.ok(Math.abs(decodeStlt(thirtySix[0].bytes).fontSizePt - 36) < 1e-3);
});

test('payload: txsm ASCII and UTF-16LE stories', () => {
  const hello = payloadOfStream(CdrArchive.open(read('re19_text_hello_only.cdr')), 'txsm', 'page1.dat');
  assert.equal(decodeTxsm(hello[0].bytes).text, 'Hello');

  const cyrillic = payloadOfStream(CdrArchive.open(read('re09_text_cyrillic.cdr')), 'txsm', 'page1.dat');
  const decoded = decodeTxsm(cyrillic[0].bytes);
  assert.equal(decoded.text, 'Привет');
  assert.equal(decoded.strings[0].encoding, 'utf16le');

  // Corel writes the ASCII part of a mixed story string one byte per character:
  // `samples/test.cdr`'s title is Cyrillic "Макет" followed by ASCII " CMYK A4",
  // so a pure UTF-16LE read would produce CJK garbage from the tail.
  const title = CdrDocument.open(read('test.cdr'));
  const text = [...title.objects()].find((object) => object.text);
  assert.equal(text.text.content, 'Макет CMYK A4');
});

test('payload: txsm story survives zero padding behind the terminator', () => {
  // Modern writers pad the blob behind the story's NUL terminator, and a
  // digit-only story ("24/7" in a 2026 poster) has no letter for the loose
  // string scan to latch onto — only the exact trailing frame finds it.
  const payload = new Uint8Array(49);
  const view = new DataView(payload.buffer);
  view.setUint32(24, 1, true); // character-description confirmation for the walk
  view.setUint32(32, 4, true); // numChars
  view.setUint32(36, 4, true); // story length
  payload.set([0x32, 0x34, 0x2f, 0x37], 40); // "24/7", then terminator + 4 pad bytes
  const decoded = decodeTxsm(payload);
  assert.equal(decoded.text, '24/7');
  assert.equal(decoded.strings[0].encoding, 'ascii');
});

test('payload: loda geometry kinds across the corpus', () => {
  const cases = [
    ['re02_rect.cdr', 'path'],
    ['re05_ellipse.cdr', 'ellipse'],
    ['re10_two_shapes.cdr', 'ellipse'],
    ['re16_curve_bezier.cdr', 'path'],
    ['re18_rect_rounded.cdr', 'rectangle'],
    ['re19_text_hello_only.cdr', 'text'],
  ];
  for (const [name, kind] of cases) {
    const archive = CdrArchive.open(read(name));
    const lodas = payloadOfStream(archive, 'loda', 'page1.dat').map((p) => {
      try {
        return decodeLoda(p.bytes);
      } catch {
        return null;
      }
    });
    assert.ok(
      lodas.some((loda) => loda && loda.objectKind === kind),
      `${name}: expected an object of kind '${kind}'`,
    );
  }
});

test('payload: loda type 22 is a guide, not an unknown shape', () => {
  // `tests2.cdr` keeps forty hairline objects — 0.0004 mm wide, 45.72 mm tall,
  // stroked blue — on a layer called `Guides`, each with a loda header whose
  // fifth word is 22 and no geometry section. Naming them `unknown` put forty
  // "objects we cannot draw" into `diagnostics()` for a file that loses nothing.
  assert.equal(kindFromCode(22), 'guide');
  const bytes = new Uint8Array(40);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 40, true); // declared size
  view.setUint32(4, 0, true); // argument count
  view.setUint32(8, 20, true); // offset table
  view.setUint32(12, 20, true); // type table
  view.setUint32(16, 22, true); // chunk type
  const loda = decodeLoda(bytes);
  assert.equal(loda.typeCode, 22);
  assert.equal(loda.objectKind, 'guide');
  assert.equal(loda.geometry, null, 'a guide has no outline to draw');
});

test('payload: an object styleId is kept and checked against the stlt table', () => {
  // Every X7 object names an object style (`loda` argument 0xc8 → `LIST stlt`
  // record, e.g. `tests3.cdr` style 335638048). The reference used to vanish
  // unless a fill or outline also resolved, so a rectangle painted only by its
  // style looked like a rectangle with no appearance at all.
  const doc = CdrDocument.open(read('re02_rect.cdr'));
  const anyDoc = /** @type {any} */ (doc);
  doc.resources.styleIds.add(424242);
  const known = { fill: null, stroke: null, styleRefs: null };
  anyDoc._applyStyleIds(known, {
    inlineJson: null,
    styleIds: { fillId: null, outlineId: null, styleId: 424242 },
  });
  assert.deepEqual(known.styleRefs, { styleId: 424242 });
  const missing = { fill: null, stroke: null, styleRefs: null };
  anyDoc._applyStyleIds(missing, {
    inlineJson: null,
    styleIds: { fillId: null, outlineId: null, styleId: 515151 },
  });
  assert.deepEqual(missing.styleRefs, { styleId: 515151 }, 'a missing style is still recorded');
  const styles = doc.diagnostics().styles.style;
  assert.equal(styles.resolved, 1);
  assert.equal(styles.unresolved, 1);
  assert.deepEqual(styles.missing, [515151]);
});

test('payload: an object with no fill/outline of its own is painted by its object style', () => {
  // `tests3.cdr` rectangles carry only a styleId; the style supplies the
  // (empty) fill and the hairline outline. Before the `stlt` table was
  // decoded, the renderer invented a default stroke for them.
  const doc = CdrDocument.open(read('re02_rect.cdr'));
  const anyDoc = /** @type {any} */ (doc);
  doc.resources.fillStylesById.set(111, { color: { space: 'rgb', r: 1, g: 2, b: 3 }, gradient: null });
  doc.resources.outlineStylesById.set(222, {
    widthRaw: 762,
    widthPt: 0.216,
    color: { space: 'rgb', r: 0, g: 0, b: 0 },
    caps: 0,
    join: 0,
    miterLimit: null,
  });
  doc.resources.objectStylesById.set(424242, { name: 'S', fillId: 111, outlineId: 222 });
  const object = { fill: null, stroke: null, styleRefs: null };
  anyDoc._applyStyleIds(object, {
    inlineJson: null,
    styleIds: { fillId: null, outlineId: null, styleId: 424242 },
  });
  assert.deepEqual(object.fill, { space: 'rgb', r: 1, g: 2, b: 3 });
  assert.equal(object.stroke.widthPt, 0.216);
  assert.deepEqual(object.styleRefs, { styleId: 424242, styleFillId: 111, styleOutlineId: 222 });
});

test('payload: the object-style table resolves a style to its fill and outline records', () => {
  // Layout reverse-engineered from `tests3.cdr`: two record tables
  // (recordId → fillId / outlineId), then named styles and child styles
  // that point into them. A style-only rectangle there resolves to the
  // empty fill plus a 0.216 pt black outline.
  // Assemble a byte-exact table with a DataView.
  const name = 'Style A';
  const size = 12 + 60 + 4 + 12 + 20 + name.length * 2 + 8 + 32;
  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  const set = (at, v) => view.setUint32(at, v, true);
  buf.set([0x73, 0x74, 0x6c, 0x74], 0); // 'stlt'
  set(8, 1); // countA
  set(12, 7001); set(20, 8001); // A record: id → fillId
  set(72, 1); // countB
  set(76, 7002); set(84, 8002); // B record: id → outlineId
  let at = 88;
  set(at, 9001); set(at + 4, 0); set(at + 8, 1); set(at + 12, 1); set(at + 16, name.length);
  for (let k = 0; k < name.length; k += 1) view.setUint16(at + 20 + k * 2, name.charCodeAt(k), true);
  set(at + 20 + name.length * 2, 7001); // fill record
  set(at + 24 + name.length * 2, 7002); // outline record
  at += 28 + name.length * 2;
  // Child style: [1, childId, parentId, 0, 0, 0, fillRecord, outlineRecord]
  set(at, 1); set(at + 4, 9002); set(at + 8, 9001); set(at + 24, 0); set(at + 28, 7002);
  const styles = decodeObjectStyleTable(buf);
  assert.deepEqual(styles.get(9001), { name: 'Style A', fillId: 8001, outlineId: 8002 });
  assert.deepEqual(
    styles.get(9002),
    { name: 'Style A', fillId: 8001, outlineId: 8002 },
    'a child inherits the fill it does not override',
  );
  assert.equal(decodeObjectStyleTable(new Uint8Array(4)).size, 0, 'garbage decodes to nothing');
});

test('payload: the compact (Corel 12) object-style table resolves child styles', () => {
  // `lion.CDR` packs the head tables: fill records are 12-byte
  // `[recordId, 0, fillId]` triplets, not the X7-era 60-byte records. Its
  // 28 object styles are child records pointing into those two tables;
  // with the X7 stride assumed, every one of them failed validation and
  // the objects lost the outline their style carries.
  const size = 12 + 12 + 4 + 12 + 32;
  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  const set = (at, v) => view.setUint32(at, v, true);
  buf.set([0x73, 0x74, 0x6c, 0x74], 0); // 'stlt'
  set(8, 1); // countA
  set(12, 7001); set(20, 8001); // compact A record: id → fillId
  set(24, 1); // countB
  set(28, 7002); set(36, 8002); // B record: id → outlineId
  // Child style: [1, childId, parentId, 0, 0, 0, fillRecord, outlineRecord]
  set(40, 1); set(44, 9001); set(48, 0); set(64, 7001); set(68, 7002);
  const styles = decodeObjectStyleTable(buf);
  assert.deepEqual(styles.get(9001), { name: null, fillId: 8001, outlineId: 8002 });
});

test('color: an embedded ICC profile turns CMYK into the sRGB Corel previews with', () => {
  // Verified on real data: `tests3.cdr` embeds Coated FOGRA39 and its stored
  // thumbnail shows (0, 152, 71) for a full cyan+yellow patch; evaluating
  // that profile's A2B0 table gives (0, 150, 65). Here the same machinery is
  // exercised on a synthetic identity-ish profile with a 2-point CLUT.
  const lutAt = 144;
  const size = lutAt + 52 + 4 * 2 * 2 + 16 * 3 * 2 + 3 * 2 * 2;
  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  const set32 = (at, v) => view.setUint32(at, v, false);
  const set16 = (at, v) => view.setUint16(at, v, false);
  buf.set([0x43, 0x4d, 0x59, 0x4b], 16); // data colour space 'CMYK'
  buf.set([0x4c, 0x61, 0x62, 0x20], 20); // PCS 'Lab '
  set32(128, 1); // one tag
  buf.set([0x41, 0x32, 0x42, 0x30], 132); // 'A2B0'
  set32(136, lutAt);
  set32(140, size - lutAt);
  buf.set([0x6d, 0x66, 0x74, 0x32], lutAt); // 'mft2'
  buf[lutAt + 8] = 4; buf[lutAt + 9] = 3; buf[lutAt + 10] = 2; // channels, grid
  set16(lutAt + 48, 2); set16(lutAt + 50, 2); // curve entries
  let at = lutAt + 52;
  for (let c = 0; c < 4; c += 1) { set16(at, 0); set16(at + 2, 65535); at += 4; } // input curves
  // CLUT: paper white (Lab 100, 0, 0) at the origin corner, black elsewhere.
  for (let p = 0; p < 16; p += 1) {
    const white = p === 0;
    set16(at, white ? 65535 : 0);
    set16(at + 2, white ? 32896 : 32896);
    set16(at + 4, white ? 32896 : 32896);
    at += 6;
  }
  for (let c = 0; c < 3; c += 1) { set16(at, 0); set16(at + 2, 65535); at += 4; } // output curves
  const transform = iccCmykTransform(buf);
  assert.ok(transform);
  const paper = transform({ c: 0, m: 0, y: 0, k: 0 });
  assert.ok(paper.r > 245 && paper.g > 245 && paper.b > 245, `paper white, got ${JSON.stringify(paper)}`);
  const inked = transform({ c: 255, m: 255, y: 255, k: 255 });
  assert.ok(inked.r < 60 && inked.g < 60 && inked.b < 60, `full ink is dark, got ${JSON.stringify(inked)}`);
  assert.equal(iccCmykTransform(new Uint8Array(200)), null, 'a non-ICC buffer is not a profile');
});

test('payload: loda inline appearance (fill / outline / font)', () => {
  const re03 = payloadOfStream(CdrArchive.open(read('re03_rect_fill_c100.cdr')), 'loda', 'page1.dat')
    .map((p) => decodeLoda(p.bytes))
    .find((loda) => loda.objectKind === 'rectangle');
  assert.ok(re03);
  assert.deepEqual(re03.fill, { space: 'cmyk', c: 255, m: 0, y: 0, k: 0 });
  assert.equal(re03.outline, null, 'width "0" means no stroke');

  const re21 = payloadOfStream(CdrArchive.open(read('re21_outline_red.cdr')), 'loda', 'page1.dat')
    .map((p) => decodeLoda(p.bytes))
    .find((loda) => loda.objectKind === 'rectangle');
  assert.ok(re21);
  assert.equal(re21.outline.widthRaw, 10000);
  assert.deepEqual(re21.outline.color, { space: 'cmyk', c: 0, m: 255, y: 255, k: 0 });
  assert.equal(re21.fill, null);

  const text = payloadOfStream(CdrArchive.open(read('re19_text_hello_only.cdr')), 'loda', 'page1.dat')
    .map((p) => decodeLoda(p.bytes))
    .find((loda) => loda.objectKind === 'text');
  assert.ok(text);
  assert.equal(typeof text.fontFamily, 'string');
});

test('payload: colour models normalise to 0..255 CMYK', () => {
  assert.deepEqual(parseColorString('CMYK,USER,0,0,0,100,100,0000'), {
    space: 'cmyk',
    c: 0,
    m: 0,
    y: 0,
    k: 255,
  });
  assert.deepEqual(parseColorString('CMYK255,USER,0,255,255,0,100,0000'), {
    space: 'cmyk',
    c: 0,
    m: 255,
    y: 255,
    k: 0,
  });
  assert.deepEqual(parseColorString('RGB255,USER,255,0,0,100,0000'), {
    space: 'rgb',
    r: 255,
    g: 0,
    b: 0,
  });
  assert.equal(parseColorString('not a colour'), null);
});

test('payload: flgs / spid / txtj', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  // Page-level `flgs`: 0x9001_0040 on the master/desktop scope and
  // 0x9000_0040 on a content page — the difference is the 0x0001_0000 bit.
  assert.equal(decodeFlags(0x9001_0040).bits.masterScope, true);
  assert.equal(decodeFlags(0x9000_0040).bits.masterScope, false);
  assert.equal(decodeFlags(0x9801_015a).bits.visible, true);
  assert.deepEqual(decodeSpriteId(new Uint8Array(16).fill(0xab)).guid, 'abababab-abab-abab-abab-abababababab');
  const txtj = payloadOfStream(CdrArchive.open(read('re19_text_hello_only.cdr')), 'txtj', 'page1.dat');
  if (txtj.length) {
    const decoded = decodeTxtj(txtj[0].bytes);
    assert.equal(decoded.field, 81);
    assert.ok(decoded.codeUnits.length > 10);
  }
});

test('geometry: page units are 0.1 µm (10 000 per mm)', () => {
  const archive = CdrArchive.open(read('re02_rect.cdr'));
  const boxes = payloadOfStream(archive, 'bbox', 'page1.dat').map((entry) => decodeBbox(entry.bytes));
  const objectBox = boxes.find((candidate) => candidate.widthUnits === 500_000);
  assert.ok(objectBox);
  assert.equal(objectBox.width, 50);
  assert.equal(objectBox.height, 30);
});

test('payload: CMYK conversion is calibrated on Corel previews', () => {
  const solid = (c, m, y, k) => cmykToRgb({ space: 'cmyk', c, m, y, k });
  // A solid 100 % patch lands exactly on the colour Corel prints for it.
  assert.deepEqual(solid(255, 0, 0, 0), { r: 0, g: 175, b: 239 }, 'cyan');
  assert.deepEqual(solid(0, 255, 0, 0), { r: 236, g: 38, b: 143 }, 'magenta');
  assert.deepEqual(solid(0, 0, 0, 255), { r: 55, g: 52, b: 53 }, 'black');
  assert.deepEqual(solid(0, 0, 0, 0), { r: 255, g: 255, b: 255 }, 'paper');
  assert.deepEqual(INK_TARGETS.c, [0, 175, 239]);

  // The ramp is not linear: the black → white fountain of `samples/test.cdr`
  // measures 233 / 153 / 75 at 20 / 50 / 80 % ink.
  const measured = [
    [0.2, 233],
    [0.5, 153],
    [0.8, 75],
  ];
  for (const [amount, expected] of measured) {
    const channel = solid(0, 0, 0, Math.round(amount * 255)).r;
    assert.ok(Math.abs(channel - expected) <= 3, `${amount * 100}% ink: ${channel} vs ${expected}`);
  }
  // Two inks interpolate between measured patches instead of clamping at the
  // first one: cyan + yellow prints as a green (the plate of `test.cdr`).
  assert.deepEqual(solid(255, 0, 255, 0), { r: 0, g: 168, b: 89 }, 'cyan + yellow');
  assert.deepEqual(solid(0, 255, 255, 0), { r: 237, g: 50, b: 55 }, 'magenta + yellow');
  // ...and CMYK mixes stay inside the ink cube.
  const mixed = solid(255, 255, 0, 128);
  assert.ok(mixed.r <= 75 && mixed.g <= 93 && mixed.b <= 136);
});

test('xml: colour-management attributes are read from a self-closing element', () => {
  const xml = `<rdf:Description>
      <cdr:ClipRect rect:bottom="-399917" />
      <cdrinfo:ColorInfo inClr:CmykProfileName="ISO Coated v2 (ECI)" inClr:ColorMode="1"
        inClr:GrayscaleProfileName="Dot Gain 15%" inClr:RenderingIntent="1"
        inClr:RgbProfileName="sRGB IEC61966-2.1" xmlns:inClr="http://x/" />
    </rdf:Description>`;
  assert.deepEqual(xmlAttributes(xml, 'ColorInfo'), {
    CmykProfileName: 'ISO Coated v2 (ECI)',
    ColorMode: '1',
    GrayscaleProfileName: 'Dot Gain 15%',
    RenderingIntent: '1',
    RgbProfileName: 'sRGB IEC61966-2.1',
  });
  assert.equal(xmlAttributes(xml, 'Missing'), null);
  const profile = xmlColorProfile(xml);
  assert.deepEqual(profile, {
    cmyk: 'ISO Coated v2 (ECI)',
    rgb: 'sRGB IEC61966-2.1',
    grayscale: 'Dot Gain 15%',
    mode: 1,
    intent: 1,
  });
  assert.equal(xmlColorProfile('<x/>'), null);
  // Entities are decoded, so an `&amp;` in a profile name survives.
  assert.equal(
    xmlColorProfile('<ColorInfo c:CmykProfileName="A &amp; B"/>').cmyk,
    'A & B',
  );
});

test('payload: the ISO Coated press prints differently from SWOP', () => {
  // Corel stores the active profile name in `metadata.xml`; the same ink
  // numbers land on different pixels under the two presses (`re13` vs `re04`).
  const swop = inkTargetsFor('U.S. Web Coated (SWOP) v2');
  const iso = inkTargetsFor('ISO Coated v2 (ECI)');
  assert.equal(swop, INK_TARGETS, 'SWOP is the calibrated default');
  assert.deepEqual(iso.c, [0, 160, 227]);
  assert.deepEqual(iso.m, [229, 9, 127]);
  assert.deepEqual(iso.k, [43, 42, 41]);
  assert.equal(iso.y, INK_TARGETS.y, 'unmeasured inks fall back to the shared table');

  assert.deepEqual(cmykToRgb({ space: 'cmyk', c: 0, m: 255, y: 0, k: 0 }, iso), { r: 229, g: 9, b: 127 });
  assert.deepEqual(cmykToRgb({ space: 'cmyk', c: 0, m: 255, y: 0, k: 0 }, swop), { r: 236, g: 38, b: 143 });
  assert.equal(cmykToCss({ space: 'cmyk', c: 0, m: 0, y: 0, k: 255 }, iso), '#2b2a29');

  // Names are matched case-insensitively and by prefix; unknown presses — and
  // documents that name none at all — get the calibrated default.
  assert.equal(inkTargetsFor('iso coated v2 (eci)'), iso);
  assert.equal(inkTargetsFor('ISO Coated v2'), iso);
  assert.equal(inkTargetsFor('Japan Color 2001 Coated'), INK_TARGETS);
  assert.equal(inkTargetsFor(null), INK_TARGETS);
  assert.equal(inkTargetsFor(undefined), INK_TARGETS);
});

test('payload: polygon objects are rebuilt from one side plus a rotation', () => {
  // `test.cdr` object 12 is an equilateral triangle: the geometry argument holds
  // one side and the polygon transform rotates it into a closed contour.
  const doc = CdrDocument.open(read('test.cdr'));
  const triangle = [...doc.objects()].find((object) => object.id === 12);
  assert.equal(triangle.loda.typeCode, 20);
  assert.equal(triangle.loda.geometry.kind, 'path');
  assert.equal(triangle.loda.geometry.closed, true);
  assert.equal(triangle.loda.geometry.commands.length, 3);
  assert.deepEqual(
    triangle.loda.geometry.commands.map((command) => command.op),
    ['move', 'line', 'line'],
  );
  // The contour spans the object box once the `trfd` scale is applied.
  const xs = triangle.loda.geometry.points.map((point) => point.x);
  const ys = triangle.loda.geometry.points.map((point) => point.y);
  const matrix = triangle.transform.matrix;
  // Local page units × `trfd` scale → millimetres (10 000 units per mm).
  const width = ((Math.max(...xs) - Math.min(...xs)) * Math.abs(matrix.xx)) / 10_000;
  const height = ((Math.max(...ys) - Math.min(...ys)) * Math.abs(matrix.yy)) / 10_000;
  assert.ok(Math.abs(width - triangle.bbox.width) < 0.01, `width ${width}`);
  assert.ok(Math.abs(height - triangle.bbox.height) < 0.01, `height ${height}`);
  assert.equal(triangle.geometry.type, 'path');
});

test('format: rectangle and ellipse sections keep the sign of their local corner', () => {
  // Corel stores the local corner **opposite** the object origin and writes
  // either sign: the corpus rectangle is `+87.19 / -87.19`, while the colour
  // patches of `colorBarR5.cdr` are `-3.9 / -3.9`. Dropping the sign piles
  // every other patch on its neighbour, which is exactly how that file
  // rendered before this was pinned.
  const positive = rectExtentsMm({ kind: 'rectangle', v0: 871938, v1: -871938 });
  assert.deepEqual(positive, { x0: 0, x1: 87.1938, y0: -87.1938, y1: 0 });
  const negative = rectExtentsMm({ kind: 'rectangle', v0: -39000, v1: -39000 });
  assert.deepEqual(negative, { x0: -3.9, x1: 0, y0: -3.9, y1: 0 });
  assert.equal(rectExtentsMm({ kind: 'path' }), null);

  const ellipse = ellipseExtentsMm({ kind: 'ellipse', a: 484239, b: -484239 });
  assert.deepEqual(ellipse, { x0: 0, x1: 48.4239, y0: -48.4239, y1: 0 });
  assert.equal(ellipseExtentsMm({ kind: 'rectangle' }), null);
});

test('payload: a colour block is read through its model, not as raw CMYK', () => {
  /** Build a 12-byte block: model, palette, four reserved bytes, value. */
  const block = (model, bytes) => {
    const out = new Uint8Array(12);
    const view = new DataView(out.buffer);
    view.setUint16(0, model, true);
    view.setUint16(2, 5, true);
    for (let i = 0; i < 4; i += 1) out[8 + i] = bytes[i] ?? 0;
    return out;
  };

  // CMYK100 stores 0..100 and has to be scaled: 100 % cyan is `(100, 0, 0, 0)`,
  // which read as 0..255 bytes would be a 39 % tint.
  assert.deepEqual(decodeColorBlock(block(COLOR_MODEL.CMYK100_X2, [100, 0, 0, 0]), 0).color, {
    space: 'cmyk', c: 255, m: 0, y: 0, k: 0,
  });
  // CMYK255 keeps its bytes.
  assert.deepEqual(decodeColorBlock(block(COLOR_MODEL.CMYK255_X11, [0, 102, 0, 0]), 0).color, {
    space: 'cmyk', c: 0, m: 102, y: 0, k: 0,
  });
  // Model 5 is RGB, stored blue-first.
  assert.deepEqual(decodeColorBlock(block(COLOR_MODEL.RGB, [154, 0, 102, 0]), 0).color, {
    space: 'rgb', r: 102, g: 0, b: 154,
  });
  // Registration grey is a percentage too.
  assert.deepEqual(decodeColorBlock(block(COLOR_MODEL.REGISTRATION, [100, 0, 0, 0]), 0).color, {
    space: 'rgb', r: 255, g: 255, b: 255,
  });
  // Spot colours need the document palette: the block reports the index and
  // tint instead of inventing a colour.
  const spot = decodeColorBlock(block(COLOR_MODEL.SPOT, [7, 0, 40, 0]), 0);
  assert.equal(spot.color, null);
  assert.deepEqual(spot.spot, { index: 7, tint: 40 });
  assert.equal(colorModelName(COLOR_MODEL.HLS), 'hls');
});

test('payload: a fountain fill style keeps its own stop positions', () => {
  // `colorBarR5.cdr`-style record: blue → 50 % white → blue over 45-byte stops.
  /** @type {[number, number[], number][]} */
  const stops = [
    [COLOR_MODEL.RGB, [201, 102, 3, 0], 0],
    [COLOR_MODEL.CMYK100_X2, [0, 0, 0, 0], 50],
    [COLOR_MODEL.RGB, [201, 102, 3, 0], 100],
  ];
  // Same overall size as the real record: header, then one 45-byte block per
  // stop, then the record's trailing padding.
  const bytes = new Uint8Array(69 + stops.length * 45 + 11);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 42, true); // fill id
  view.setUint32(4, 1300, true); // version
  view.setUint32(8, bytes.length - 12, true); // length
  view.setUint16(12, 2, true); // fountain
  bytes[22] = 1; // linear
  stops.forEach(([model, channels, percent], index) => {
    const at = 69 + index * 45;
    bytes.set([0x01, 0x0c, 0x00, 0x00, 0x00], at - 5);
    view.setUint16(at, model, true);
    view.setUint16(at + 2, 5, true);
    bytes.set(channels, at + 8);
    view.setUint16(at + 38, percent, true);
  });
  const decoded = decodeFild(bytes);
  assert.equal(decoded.fillType, 2);
  assert.deepEqual(
    decoded.gradient.stops.map((stop) => [stop.offset, stop.color.space]),
    [[0, 'rgb'], [0.5, 'cmyk'], [1, 'rgb']],
  );
  assert.deepEqual(decoded.gradient.stops[0].color, { space: 'rgb', r: 3, g: 102, b: 201 });
});
