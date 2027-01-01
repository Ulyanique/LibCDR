/**
 * The author-supplied calibration ladders (`docs/REQUESTED-FILES.md`).
 *
 * req05 settles where modern writers keep uniform transparency: inside
 * the wrapped `0x1f40` record an `f64` percent sits at offset 69 — the
 * opaque square carries no argument at all, and from 2017 on the inline
 * JSON repeats only the non-default value. req06 settles text sizes:
 * the real size lives in the `txsm` JSON character style (Latin-1 from
 * X7-era modern writers, UTF-16LE in v16), never in the document `stlt`
 * table whose first record is a 12 pt default; writers without that
 * JSON (v15) currently use a corpus-calibrated `spnd`/`stlt` heuristic;
 * that relationship is not established generally.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument } from '../src/index.js';

const samplesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'samples');

function ladder(dir) {
  return readdirSync(path.join(samplesDir, dir))
    .filter((name) => name.endsWith('.cdr'))
    .sort()
    .map((name) => ({
      name,
      doc: CdrDocument.open(new Uint8Array(readFileSync(path.join(samplesDir, dir, name)))),
    }));
}

test('requested: req05 transparency ladder decodes 0/50/80 % (v15-v27)', () => {
  const files = ladder('req05_transparency');
  assert.equal(files.length, 15);
  for (const { name, doc } of files) {
    const squares = [...doc.objects()]
      .filter((object) => object.kind === 'shape' && object.geometry?.width === 50)
      .sort((a, b) => a.bbox.x - b.bbox.x);
    assert.equal(squares.length, 3, name);
    assert.equal(squares[0].opacity, null, `${name}: left square is opaque`);
    assert.ok(Math.abs((squares[1].opacity ?? 0) - 0.5) < 1e-9, `${name}: middle square is 50 % transparent`);
    assert.ok(Math.abs((squares[2].opacity ?? 0) - 0.2) < 1e-9, `${name}: right square is 80 % transparent`);
    assert.equal(squares[1].toJSON().opacity, squares[1].opacity, `${name}: JSON retains opacity`);
    assert.deepEqual(doc.diagnostics().transparencyEffects, { gradient: 0, other: 0 }, `${name}: uniform transparency is not a gradient`);
    const svg = doc.toSVG({ pageIndex: 1 });
    assert.match(svg, /fill-opacity="0\.5"/, name);
    assert.match(svg, /fill-opacity="0\.2"/, name);
  }
});

test('requested: req06 text sizes, weights and the Cyrillic string (v15-v27)', () => {
  const files = ladder('req06_text_sizes').filter(({ name }) => !name.startsWith('Резервная'));
  assert.equal(files.length, 15);
  const expected = new Map([
    ['Arial 12', { size: 12, bold: false, italic: false }],
    ['Arial 24 Bold', { size: 24, bold: true, italic: false }],
    ['Arial 48 Italic', { size: 48, bold: false, italic: true }],
    ['Привет, мир!', { size: 18, bold: false, italic: false }],
  ]);
  for (const { name, doc } of files) {
    const texts = new Map();
    for (const object of doc.objects()) {
      if (object.kind === 'text' && object.text) texts.set(object.text.content, object.text);
    }
    for (const [content, want] of expected) {
      const text = texts.get(content);
      assert.ok(text, `${name}: text ${JSON.stringify(content)} is present`);
      assert.ok(
        Math.abs((text.fontSizePt ?? 0) - want.size) < 0.01,
        `${name}: ${content} is ${want.size} pt (got ${text.fontSizePt})`,
      );
      assert.equal(text.bold, want.bold, `${name}: ${content} bold`);
      assert.equal(text.italic, want.italic, `${name}: ${content} italic`);
    }
    const fallbacks = doc.diagnostics().textFallbacks;
    assert.equal(fallbacks.spndStyle, name.endsWith('_v15.cdr') ? 5 : 0, `${name}: inferred styles are reported`);
    assert.equal(fallbacks.documentSize, 0, `${name}: no document-size fallback`);
    assert.equal(doc.diagnostics().textLayout.paragraphFrames, 1, `${name}: paragraph layout limitation reported`);
    for (const text of texts.values()) {
      assert.equal(Boolean(text.inferredSpndStyle), name.endsWith('_v15.cdr'), `${name}: per-object provenance`);
    }
    const paragraph = [...texts.values()].find((text) => text.content.startsWith('Lorem ipsum'));
    assert.ok(paragraph, `${name}: paragraph text is present`);
    assert.ok(Math.abs((paragraph.fontSizePt ?? 0) - 14) < 0.01, `${name}: paragraph is 14 pt`);
    const svg = doc.toSVG({ pageIndex: 1 });
    assert.match(svg, /font-weight="bold"/, name);
    assert.match(svg, /font-style="italic"/, name);
    assert.match(svg, /Привет, мир!/, name);
  }
});

test('requested: missing font size is reported when SVG uses its 12 pt default', () => {
  const bytes = new Uint8Array(readFileSync(path.join(samplesDir, 'req06_text_sizes/req06_text_sizes_v15.cdr')));
  const doc = CdrDocument.open(bytes);
  const object = [...doc.objects()].find((entry) => entry.text?.content === 'Arial 48 Italic');
  assert.ok(object);
  object.text.fontSizePt = null;
  assert.equal(doc.diagnostics().textFallbacks.missingSize, 1);
  assert.match(doc.toSVG({ pageIndex: 1 }), /font-size="4\.2333"/);
});

test('requested: document-wide text size fallback is marked separately', () => {
  const proto = /** @type {any} */ (CdrDocument.prototype);
  const originalSpnd = proto._textStyleForSpnd;
  const originalSize = proto._documentFontSizePt;
  proto._textStyleForSpnd = () => null;
  proto._documentFontSizePt = () => 9;
  try {
    const bytes = new Uint8Array(readFileSync(path.join(samplesDir, 'req06_text_sizes/req06_text_sizes_v15.cdr')));
    const doc = CdrDocument.open(bytes);
    const marked = [...doc.objects()].filter((object) => object.text?.documentSizeFallback);
    assert.ok(marked.length > 0);
    assert.equal(doc.diagnostics().textFallbacks.documentSize, marked.length);
    assert.equal(doc.diagnostics().textFallbacks.spndStyle, 0);
    assert.equal(marked[0].text.fontSizePt, 9);
    assert.equal(marked[0].toJSON().text.documentSizeFallback, true);
  } finally {
    proto._textStyleForSpnd = originalSpnd;
    proto._documentFontSizePt = originalSize;
  }
});
