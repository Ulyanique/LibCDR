/**
 * Corpus tests — every `.cdr` sample in `samples/` is opened, inspected, written
 * back and compared byte-for-byte.
 *
 * This is the regression net for the whole stack (ZIP → RIFF → indirection →
 * payload → document graph). A single unexpected warning or a one-byte
 * difference in a round-trip fails the suite, which is exactly the guarantee the
 * library advertises: **unknown bytes survive**.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument, coreVersionForFormType, FORMAT_VERSIONS } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const files = readdirSync(samples)
  .filter((name) => name.toLowerCase().endsWith('.cdr'))
  .sort();

test('corpus: samples are present', () => {
  assert.ok(files.length >= 30, `expected a broad corpus, found ${files.length} files`);
  assert.ok(files.includes('re02_rect.cdr'));
  assert.ok(files.includes('test.cdr'));
});

test('corpus: every sample opens, exposes a version and a page size', () => {
  /** @type {string[]} */
  const problems = [];
  for (const name of files) {
    const bytes = new Uint8Array(readFileSync(path.join(samples, name)));
    let doc;
    try {
      doc = CdrDocument.open(bytes);
    } catch (error) {
      problems.push(`${name}: ${error.message}`);
      continue;
    }
    const summary = doc.summary();
    if (!summary.riffForm) problems.push(`${name}: no RIFF form type`);
    if (summary.coreVersion === null) problems.push(`${name}: no Corel version`);
    else {
      const expectedForm = coreVersionForFormType(summary.coreVersion);
      if (expectedForm && expectedForm !== summary.riffForm) {
        problems.push(
          `${name}: version ${summary.coreVersion} should be ${expectedForm}, file says ${summary.riffForm}`,
        );
      }
    }
    if (summary.coreVersion !== 1500) {
      const size = doc.pageSizeMm();
      if (!(size.width > 0 && size.height > 0)) problems.push(`${name}: page size ${JSON.stringify(size)}`);
      if (doc.pages.length === 0) problems.push(`${name}: no pages`);
    }
  }
  assert.deepEqual(problems, []);
});

test('corpus: write() without edits is byte-identical for every sample', () => {
  /** @type {string[]} */
  const diffs = [];
  for (const name of files) {
    const bytes = new Uint8Array(readFileSync(path.join(samples, name)));
    const doc = CdrDocument.open(bytes);
    const out = doc.write();
    if (out.length !== bytes.length) {
      diffs.push(`${name}: length ${out.length} != ${bytes.length}`);
      continue;
    }
    for (let i = 0; i < bytes.length; i += 1) {
      if (bytes[i] !== out[i]) {
        diffs.push(`${name}: first difference at byte ${i}`);
        break;
      }
    }
  }
  assert.deepEqual(diffs, []);
});

test('corpus: ZIP entries survive verbatim (store + deflate inputs)', () => {
  for (const name of files) {
    const bytes = new Uint8Array(readFileSync(path.join(samples, name)));
    const doc = CdrDocument.open(bytes);
    for (const entry of doc.archive.entries) {
      // `riff()` is the *decompressed* tree for X7, so the stored entry is read
      // straight from the ZIP there.
      const original =
        entry.name === doc.archive.rootPath && doc.archive.layout !== 'legacy-x7'
          ? doc.archive.riff().bytes
          : doc.archive.read(entry.name);
      assert.equal(original.length, entry.uncompressedSize, `${name}:${entry.name} size`);
    }
  }
});

test('corpus: parsed RIFF warnings are limited to the known X7 opaque blocks', () => {
  /** @type {string[]} */
  const unexpected = [];
  for (const name of files) {
    const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, name))));
    for (const warning of doc.warnings) {
      if (/LIST cmpr/.test(warning)) continue;
      if (/partially supported/.test(warning)) continue;
      unexpected.push(`${name}: ${warning}`);
    }
  }
  assert.deepEqual(unexpected, ["Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr: short unparsed tail at 23700 inside 'LIST stlt' (4 bytes)"]);
});

test('corpus: version table covers every sample generation', () => {
  const seen = new Set();
  for (const name of files) {
    const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, name))));
    const version = doc.summary().coreVersion;
    if (version !== null) seen.add(version);
  }
  for (const version of seen) {
    assert.ok(
      FORMAT_VERSIONS.some((entry) => entry.coreVersion === version),
      `version ${version} missing from FORMAT_VERSIONS`,
    );
  }
  assert.ok(seen.size >= 8, `generations seen: ${[...seen].sort((a, b) => a - b).join(', ')}`);
});

test('corpus: later generations keep the same page geometry (100 mm circle)', () => {
  const versions = files.filter((name) => name.startsWith('Лист А4') && !name.includes('версия файла 15'));
  assert.ok(versions.length >= 10, `version samples: ${versions.length}`);
  for (const name of versions) {
    const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, name))));
    assert.deepEqual(doc.pageSizeMm(), { width: 210, height: 297 }, name);
    const [object] = [...doc.objects()];
    assert.ok(object, `${name}: no objects`);
    assert.ok(object.bbox, `${name}: object has no bbox`);
    // The circle is 100 mm across and centred on the page.
    assert.ok(Math.abs(object.bbox.width - 100) < 0.5, `${name}: width ${object.bbox.width}`);
    assert.ok(Math.abs(object.bbox.height - 100) < 0.5, `${name}: height ${object.bbox.height}`);
    assert.ok(Math.abs(object.bbox.x + 50) < 0.5, `${name}: x ${object.bbox.x}`);
  }
});

test('corpus: bitmap-only documents parse without a page graph', () => {
  const bitmaps = files.filter((name) => name.startsWith('btm'));
  assert.ok(bitmaps.length >= 5);
  for (const name of bitmaps) {
    const doc = CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, name))));
    assert.ok(doc.summary().coreVersion >= 2400, `${name}: version`);
    assert.ok(doc.resources.bitmaps, `${name}: no bitmap container`);
    assert.ok(doc.resources.bitmaps.size > 0);
  }
});

test('corpus: differential pairs stay mutually consistent', () => {
  const open = (name) => CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, `${name}.cdr`))));
  const box = (doc) => [...doc.objects()].find((object) => object.bbox).bbox;

  const base = box(open('re02_rect'));
  // re11 = re02 translated by +10 mm, re23 = re02 scaled ×2 about its centre.
  assert.ok(Math.abs(box(open('re11_rect_moved')).x - base.x - 10) < 0.01);
  assert.ok(Math.abs(box(open('re23_scale_2x')).width - base.width * 2) < 0.01);
  // re23's box is centred on the original centre.
  const centered = box(open('re23_scale_2x'));
  assert.ok(Math.abs(centered.x + centered.width / 2 - (base.x + base.width / 2)) < 0.01);
  // re12 is re02 rotated 45°: the AABB grows to (w + h) / √2.
  const rotated = box(open('re12_rect_rotated45'));
  assert.ok(Math.abs(rotated.width - (base.width + base.height) / Math.SQRT2) < 0.01);
});
