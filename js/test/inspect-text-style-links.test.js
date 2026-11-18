import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdrDocument } from '../src/index.js';
import { inspectDocument, inspectStyleTable15, inspectTextHeader15 } from '../../tools/inspect-text-style-links.mjs';

const sample = fileURLToPath(new URL('../../samples/req06_text_sizes/req06_text_sizes_v15.cdr', import.meta.url));
const modern = fileURLToPath(new URL('../../samples/req06_text_sizes/req06_text_sizes_v16.cdr', import.meta.url));
const script = fileURLToPath(new URL('../../tools/inspect-text-style-links.mjs', import.meta.url));
const open = (file) => CdrDocument.open(new Uint8Array(readFileSync(file)));

test('text style inventory: req06 v15 exposes explicit story, style and font record IDs', () => {
  const report = inspectDocument(open(sample));
  assert.equal(report.tables.length, 1);
  const table = report.tables[0];
  assert.ok('fonts' in table, 'style table was parsed');
  assert.equal(table.offset, 29516);
  assert.equal(table.remainingBytes, 0);
  assert.deepEqual(table.fonts.map(({ id, sizeRaw, flags }) => [id, sizeRaw, flags]), [
    [3, 42333, 64], [4, 49389, 64], [5, 63500, 64], [6, 169333, 128], [7, 84667, 4096],
  ]);
  assert.deepEqual(table.styles.map(({ id, fontRecord, parent }) => [id, fontRecord, parent]), [
    [1, 4, 0], [2, 5, 0], [3, 6, 0], [4, 7, 0], [5, 3, 0],
  ]);
  assert.deepEqual(report.stories.map((story) => {
    assert.ok('frameId' in story, 'story header was parsed');
    return [story.frameId, story.styleId, story.runCount];
  }), [
    [1, 1, 1], [2, 2, 1], [3, 3, 1], [4, 4, 1], [5, 5, 1],
  ]);
  assert.ok('text' in report.stories[2]);
  assert.equal(report.stories[2].text, 'Arial 48 Italic');
  for (const story of report.stories) {
    assert.ok('runs' in story);
    assert.equal(story.runCount, 1);
    assert.equal(story.runs[0].flags, 0, 'no size, font or weight override');
    assert.equal(story.runs[0].flags2, 8, 'the encoding field is present');
    assert.deepEqual(story.styleIndices, [0]);
    assert.equal(story.remainingBytes, 0);
    assert.equal(story.textBytes, story.characterCount + story.twoByteCharacters);
  }
  const cli = JSON.parse(execFileSync(process.execPath, [script, sample], { encoding: 'utf8' }));
  assert.deepEqual(cli, report);
});

test('text style inventory: record bounds and unsupported versions are explicit', () => {
  const doc = open(sample);
  const list = [...doc.rootRiff.root.walk()].find((chunk) => chunk.isList && chunk.form === 'stlt');
  const bytes = doc.rootRiff.bytes.subarray(list.dataOffset, list.dataOffset + 4 + list.dataLength);
  assert.throws(() => inspectStyleTable15(bytes.subarray(0, 100)), /truncated|invalid/);
  const changedIds = bytes.slice();
  const changedView = new DataView(changedIds.buffer);
  changedView.setUint32(1596, 42, true); // first style ID, not its position
  changedView.setUint32(1624, 7, true); // first style's referenced font ID
  const changed = inspectStyleTable15(changedIds);
  assert.equal(changed.styles[0].id, 42);
  assert.equal(changed.styles[0].fontRecord, 7);
  const oversized = bytes.slice();
  new DataView(oversized.buffer).setUint32(8, 0xffffffff, true);
  assert.throws(() => inspectStyleTable15(oversized), /invalid record count/);
  const stories = [...doc.rootRiff.root.walk()].filter((chunk) => chunk.name === 'txsm');
  const txsm = stories[0];
  const story = doc.rootRiff.bytes.subarray(txsm.dataOffset, txsm.dataOffset + txsm.dataLength);
  const artistic = doc.rootRiff.bytes.slice(stories[1].dataOffset, stories[1].dataOffset + stories[1].dataLength);
  const artisticHeader = inspectTextHeader15(artistic);
  new DataView(artistic.buffer).setUint32(0, 0xffffffff, true);
  assert.deepEqual(inspectTextHeader15(artistic), artisticHeader, 'the alternate frame flag preserves the header layout');

  // Add a per-run size field without changing the original character table.
  const sizeOverride = new Uint8Array(artistic.length + 4);
  sizeOverride.set(artistic.subarray(0, 127));
  sizeOverride.set(artistic.subarray(127), 131);
  sizeOverride[125] |= 4;
  new DataView(sizeOverride.buffer).setUint32(127, 84667, true);
  assert.equal(inspectTextHeader15(sizeOverride).runs[0].sizeRaw, 84667);

  // A second run and character index must be observed, not collapsed to one.
  const multipleRuns = new Uint8Array(artistic.length + 14);
  multipleRuns.set(artistic.subarray(0, 137));
  multipleRuns.set(artistic.subarray(123, 137), 137);
  multipleRuns.set(artistic.subarray(137), 151);
  const multipleView = new DataView(multipleRuns.buffer);
  multipleView.setUint32(119, 2, true);
  multipleView.setUint32(155, multipleView.getUint32(155, true) | (2 << 16), true);
  const mixed = inspectTextHeader15(multipleRuns);
  assert.equal(mixed.runCount, 2);
  assert.deepEqual(mixed.styleIndices, [0, 2]);
  const badFlags = artistic.slice();
  badFlags[126] |= 0x40;
  assert.throws(() => inspectTextHeader15(badFlags), /unsupported secondary text-run flags/);
  assert.throws(() => inspectTextHeader15(story.subarray(0, 40)), /truncated/);
  const mutated = story.slice();
  new DataView(mutated.buffer).setUint32(37, 2, true);
  assert.throws(() => inspectTextHeader15(mutated), /single-frame/);
  assert.throws(() => inspectDocument(open(modern)), /only inline X7/);
  assert.notEqual(spawnSync(process.execPath, [script, modern]).status, 0);
});
