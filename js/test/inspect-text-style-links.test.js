import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdrDocument } from '../src/index.js';
import { inspectDocument, inspectStyleTable15, inspectTextHeader15, correlateTextStyles15, traceTextStyleParents15 } from '../../tools/inspect-text-style-links.mjs';
import { decodeStltTextStyles } from '../src/payload/stlt.js';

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
  assert.deepEqual(report.ancestry.map((entry) => [entry.status, entry.chain.length, entry.chain[0].fontRecord]), [
    ['root-reached', 1, 4], ['root-reached', 1, 5], ['root-reached', 1, 6], ['root-reached', 1, 7], ['root-reached', 1, 3],
  ]);
  assert.deepEqual(report.candidates.map((entry) => {
    assert.ok('sizeRaw' in entry);
    return [entry.status, entry.sizeRaw];
  }), [
    ['candidate', 49389], ['candidate', 63500], ['candidate', 169333], ['candidate', 84667], ['candidate', 42333],
  ]);
  for (const story of report.stories) {
    assert.ok('runs' in story);
    assert.equal(story.runCount, 1);
    assert.equal(story.runs[0].flags, 0, 'no size, font or weight override');
    assert.equal(story.runs[0].flags2, 8, 'the encoding field is present');
    assert.deepEqual(story.styleIndices, [0]);
    assert.deepEqual(story.unmatchedStyleIndices, []);
    assert.equal(story.runUsage[0].describedCharacters, story.characterCount);
    assert.equal(story.runUsage[0].twoByteCharacters, story.twoByteCharacters);
    assert.equal(story.runUsage[0].declaredCharacters, story.runs[0].characters);
    assert.equal(story.remainingBytes, 0);
    assert.equal(story.textBytes, story.characterCount + story.twoByteCharacters);
  }
  const cli = JSON.parse(execFileSync(process.execPath, [script, sample], { encoding: 'utf8' }));
  assert.deepEqual(cli, report);
});

test('text style inventory: explicit IDs survive reordered X7 style and font records', () => {
  const doc = open(sample);
  const report = inspectDocument(doc);
  const chunk = [...doc.rootRiff.root.walk()].find((entry) => entry.isList && entry.form === 'stlt');
  const original = doc.rootRiff.bytes.subarray(chunk.dataOffset, chunk.dataOffset + 4 + chunk.dataLength);
  const reordered = original.slice();
  const fontRecords = Array.from({ length: 5 }, (_, i) => original.slice(92 + i * 60, 152 + i * 60));
  fontRecords.reverse().forEach((record, i) => reordered.set(record, 92 + i * 60));
  const boundaries = [1592, 1664, 1716, 1768, 1820, 1872];
  const styles = boundaries.slice(0, -1).map((start, i) => original.slice(start, boundaries[i + 1])).reverse();
  let offset = boundaries[0];
  for (const record of styles) { reordered.set(record, offset); offset += record.length; }
  const table = { offset: chunk.offset, ...inspectStyleTable15(reordered) };
  assert.deepEqual(correlateTextStyles15([table], report.stories), report.candidates);
  const before = decodeStltTextStyles(original);
  const after = decodeStltTextStyles(reordered);
  assert.notEqual(before[1].fontSizePt, after[1].fontSizePt, 'the existing ordinal heuristic changes under reordering');
});

test('text style inventory: ambiguous or partial cases never produce candidates', () => {
  const report = inspectDocument(open(sample));
  const tables = structuredClone(report.tables);
  const stories = structuredClone(report.stories);
  const reasons = (ts, ss) => correlateTextStyles15(ts, ss).map((entry) => 'reason' in entry ? entry.reason : 'candidate');
  assert.deepEqual(reasons([], stories), Array(5).fill('table-missing-ambiguous-or-incomplete'));
  assert.deepEqual(reasons([tables[0], tables[0]], stories), Array(5).fill('table-missing-ambiguous-or-incomplete'));
  const incomplete = structuredClone(tables);
  assert.ok('remainingBytes' in incomplete[0]);
  incomplete[0].remainingBytes = 1;
  assert.deepEqual(reasons(incomplete, stories), Array(5).fill('table-missing-ambiguous-or-incomplete'));
  const duplicate = structuredClone(tables);
  assert.ok('fonts' in duplicate[0]);
  duplicate[0].fonts[1].id = duplicate[0].fonts[0].id;
  assert.deepEqual(reasons(duplicate, stories), Array(5).fill('duplicate-or-zero-id'));
  const inherited = structuredClone(tables);
  assert.ok('styles' in inherited[0]);
  inherited[0].styles[0].parent = 77;
  assert.equal(reasons(inherited, stories)[0], 'inheritance-not-inspected');
  const badSize = structuredClone(tables);
  assert.ok('fonts' in badSize[0]);
  badSize[0].fonts[1].sizeRaw = 0;
  assert.equal(reasons(badSize, stories)[0], 'font-size-out-of-range');
  const noFont = structuredClone(tables);
  assert.ok('styles' in noFont[0]);
  noFont[0].styles[0].fontRecord = 999999;
  assert.equal(reasons(noFont, stories)[0], 'font-record-not-found');
  const override = structuredClone(stories);
  assert.ok('runs' in override[0]);
  override[0].runs[0].flags = 4;
  assert.equal(reasons(tables, override)[0], 'run-override');
  const multi = structuredClone(stories);
  assert.ok('runCount' in multi[0]);
  multi[0].runCount = 2;
  assert.equal(reasons(tables, multi)[0], 'unsupported-runs-or-character-layout');
  const inconsistent = structuredClone(stories);
  assert.ok('textBytes' in inconsistent[0]);
  inconsistent[0].textBytes++;
  assert.equal(reasons(tables, inconsistent)[0], 'unsupported-runs-or-character-layout');
  const missing = structuredClone(stories);
  assert.ok('styleId' in missing[0]);
  missing[0].styleId = 999999;
  assert.equal(reasons(tables, missing)[0], 'style-not-found');
});

test('text style inventory: parent paths reject cycles, missing records and ambiguity', () => {
  const table = { remainingBytes: 0, fonts: [{ id: 10 }, { id: 20 }], styles: [
    { id: 1, parent: 2, fontRecord: 10 },
    { id: 2, parent: 0, fontRecord: 20 },
    { id: 3, parent: 4, fontRecord: null },
    { id: 5, parent: 6, fontRecord: 999 },
    { id: 6, parent: 5, fontRecord: null },
    { id: 7, parent: 0, fontRecord: 999 },
  ] };
  const stories = [1, 3, 5, 7, 8].map((styleId) => ({ offset: styleId * 100, styleId }));
  const result = traceTextStyleParents15([table], stories);
  assert.deepEqual(result.map((entry) => entry.status), ['root-reached', 'unresolved', 'unresolved', 'root-reached', 'unresolved']);
  assert.deepEqual(result[0].chain.map((entry) => [entry.id, entry.fontRecord, entry.fontPresent]), [[1, 10, true], [2, 20, true]]);
  assert.ok('reason' in result[1]);
  assert.equal(result[1].reason, 'parent-not-found');
  assert.ok('reason' in result[2]);
  assert.equal(result[2].reason, 'parent-cycle');
  assert.equal(result[3].chain[0].fontPresent, false, 'a root is not proof its font is available');
  assert.ok('reason' in result[4]);
  assert.equal(result[4].reason, 'style-not-found');

  const duplicate = { ...table, styles: [...table.styles, table.styles[0]] };
  const ambiguous = traceTextStyleParents15([duplicate], stories)[0];
  assert.ok('reason' in ambiguous);
  assert.equal(ambiguous.reason, 'duplicate-or-zero-style-id');
  const dupFont = { ...table, fonts: [...table.fonts, table.fonts[0]] };
  const ambiguousFont = traceTextStyleParents15([dupFont], stories)[0];
  assert.ok('reason' in ambiguousFont);
  assert.equal(ambiguousFont.reason, 'duplicate-or-zero-font-id');
  const unknownStory = traceTextStyleParents15([table], [{ offset: 1, error: 'bad txsm' }])[0];
  assert.ok('reason' in unknownStory);
  assert.equal(unknownStory.reason, 'missing-story-style-id');
  const incomplete = traceTextStyleParents15([{ ...table, remainingBytes: 1 }], stories)[0];
  assert.ok('reason' in incomplete);
  assert.equal(incomplete.reason, 'table-missing-ambiguous-or-incomplete');
  const deep = { remainingBytes: 0, fonts: [], styles: Array.from({ length: 257 }, (_, i) => ({ id: i + 1, parent: i < 256 ? i + 2 : 0, fontRecord: null })) };
  const overflow = traceTextStyleParents15([deep], [{ offset: 1, styleId: 1 }])[0];
  assert.ok('reason' in overflow);
  assert.equal(overflow.reason, 'parent-depth-limit');
  assert.equal(overflow.chain.length, 256);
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
  assert.deepEqual(artisticHeader.runs[0].encodingField, { units: 3, byteLength: 6, prefixHex: '520055005300', truncated: false });
  new DataView(artistic.buffer).setUint32(0, 0xffffffff, true);
  assert.deepEqual(inspectTextHeader15(artistic), artisticHeader, 'the alternate frame flag preserves the header layout');

  // Add a per-run size field without changing the original character table.
  const sizeOverride = new Uint8Array(artistic.length + 4);
  sizeOverride.set(artistic.subarray(0, 127));
  sizeOverride.set(artistic.subarray(127), 131);
  sizeOverride[125] |= 4;
  new DataView(sizeOverride.buffer).setUint32(127, 84667, true);
  assert.equal(inspectTextHeader15(sizeOverride).runs[0].sizeRaw, 84667);

  // Secondary 0x20 has either a single zero byte or a 52-byte record.
  const unknownZero = new Uint8Array(artistic.length - 9);
  unknownZero.set(artistic.subarray(0, 127));
  unknownZero[126] = 32;
  unknownZero.set(artistic.subarray(137), 128);
  assert.deepEqual(inspectTextHeader15(unknownZero).runs[0].unknownField, { marker: 0, tail: null });
  const unknownNonzero = new Uint8Array(artistic.length + 42);
  unknownNonzero.set(artistic.subarray(0, 127));
  unknownNonzero[126] = 32;
  unknownNonzero[127] = 1;
  unknownNonzero[128] = 0xab;
  unknownNonzero.set(artistic.subarray(137), 179);
  const unknown = inspectTextHeader15(unknownNonzero).runs[0].unknownField;
  assert.equal(unknown.marker, 1);
  assert.equal(unknown.tail.byteLength, 51);
  assert.equal(unknown.tail.prefixHex, 'ab' + '00'.repeat(50));
  assert.equal(unknown.tail.truncated, false);
  assert.throws(() => inspectTextHeader15(unknownNonzero.subarray(0, 160)), /truncated/);

  const longEncoding = new Uint8Array(artistic.length + 60);
  longEncoding.set(artistic.subarray(0, 131));
  new DataView(longEncoding.buffer).setUint32(127, 33, true);
  longEncoding.fill(0x41, 131, 197);
  longEncoding.set(artistic.subarray(137), 197);
  const longField = inspectTextHeader15(longEncoding).runs[0].encodingField;
  assert.deepEqual(longField, { units: 33, byteLength: 66, prefixHex: '41'.repeat(64), truncated: true });
  const badLength = artistic.slice();
  new DataView(badLength.buffer).setUint32(127, 0xffffffff, true);
  assert.throws(() => inspectTextHeader15(badLength), /truncated|invalid/);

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
  assert.deepEqual(mixed.unmatchedStyleIndices, []);
  assert.equal(mixed.runUsage[0].describedCharacters, mixed.characterCount - 1);
  assert.equal(mixed.runUsage[1].describedCharacters, 1);
  // The first descriptor has an unmatched key; its low bit separately means
  // two-byte text and is not part of the run key.
  const originalWidth = multipleView.getUint32(155, true) & 1;
  multipleView.setUint32(155, (0xfe << 16) | (originalWidth ^ 1), true);
  const unmatched = inspectTextHeader15(multipleRuns);
  assert.deepEqual(unmatched.unmatchedStyleIndices, [254]);
  assert.deepEqual(unmatched.unmatchedUsage, [{ key: 254, describedCharacters: 1, twoByteCharacters: originalWidth ^ 1 }]);
  assert.equal(unmatched.runUsage[1].describedCharacters, 0);
  assert.equal(unmatched.twoByteCharacters, mixed.twoByteCharacters + (originalWidth ? -1 : 1));

  const manyRuns = new Uint8Array(artistic.length + 128 * 14);
  manyRuns.set(artistic.subarray(0, 123));
  for (let i = 0; i < 129; i++) manyRuns.set(artistic.subarray(123, 137), 123 + i * 14);
  manyRuns.set(artistic.subarray(137), 123 + 129 * 14);
  new DataView(manyRuns.buffer).setUint32(119, 129, true);
  const many = inspectTextHeader15(manyRuns);
  assert.equal(many.runUsage[127].key, 254);
  assert.equal(many.runUsage[128].key, null, 'a key beyond one byte is not representable');
  assert.equal(many.runUsage[128].describedCharacters, 0);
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
