import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ZipArchive } from '../src/zip/reader.js';
import { CdrArchive, leafNode, listNode, serializeRiff, toRiffNode, writeArchive } from '../src/index.js';

const script = fileURLToPath(new URL('../../tools/corpus-audit.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../../samples/re02_rect.cdr', import.meta.url));

test('corpus audit: reports one real sample and its diagnostics', () => {
  const report = JSON.parse(execFileSync(process.execPath, [script, sample], { encoding: 'utf8' }));
  assert.equal(report.summary.files, 1);
  assert.equal(report.summary.opened, 1);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.objects, 1);
  assert.equal(report.summary.unplacedVectorObjects, report.files[0].unplacedVectorObjects);
  assert.deepEqual(report.summary.containerFills, { resolved: 0, unresolved: 0, nested: 0, filesWithReferences: 0 });
  assert.deepEqual(report.files[0].containerFills, { resolved: 0, unresolved: 0, nested: 0, rendered: false });
  assert.equal(report.files[0].file, 're02_rect.cdr');
  assert.equal(report.files[0].zipIntegrity, 'not-checked');
  assert.deepEqual(report.files[0].textLinks, { checked: false, svgExports: false });
  assert.deepEqual(report.summary.textLinks, { filesNotChecked: 1 });
  assert.deepEqual(report.files[0].textSpotColors, { objects: 0, segments: 0 });
  assert.equal(report.summary.textSpotObjects, report.files[0].textSpotColors.objects);
  assert.equal(report.summary.masterTextSpotSegments, report.files[0].master.textSpotColors.segments);
  assert.equal(report.summary.masterDrawable, report.files[0].master.drawable);
  assert.equal(report.summary.masterUnsupported, report.files[0].master.unsupported);
  assert.equal(report.summary.masterGuides, report.files[0].master.guides);
  assert.ok(report.summary.masterGuides > 0, 'real master guides remain separate');
  assert.equal(report.summary.masterUnknownChunks, report.files[0].master.chunks);
  assert.deepEqual(report.masterUnknownChunks, []);
  assert.equal(report.summary.filesWithMasterUnknownChunks, 0);
  assert.equal(report.summary.masterTextMissingSize, report.files[0].master.textFallbacks.missingSize);
});

test('corpus audit: duplicate ZIP entry names are counted and listed', () => {
  const archive = CdrArchive.open(new Uint8Array(readFileSync(sample)));
  const entry = archive.zip.entry('previews/thumbnail.png');
  const clone = /** @type {import('../src/zip/reader.js').ZipEntry} */ (Object.assign(Object.create(Object.getPrototypeOf(entry)), entry));
  clone.setData(Uint8Array.of(1, 2, 3));
  archive.zip.entries.push(clone);
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-duplicate-'));
  try {
    const file = path.join(dir, 'duplicate.cdr');
    writeFileSync(file, writeArchive(archive.zip));
    const report = JSON.parse(execFileSync(process.execPath, [script, file, '--verify-zip-crc'], { encoding: 'utf8' }));
    assert.deepEqual(report.summary.zipDuplicateEntries, { filesWithDuplicates: 1, groups: 1, extraEntries: 1, filesUnavailable: 0 });
    assert.deepEqual(report.files[0].zipDuplicateEntries, { available: true, groups: 1, extraEntries: 1,
      examples: [{ name: 'previews/thumbnail.png', count: 2, nameTruncated: false }], truncated: false });
    assert.ok(report.files[0].warnings.some(warning => /duplicate entry name/.test(warning)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('corpus audit: encryption-related ZIP flags are counted without decoding the flagged entry', () => {
  const archive = CdrArchive.open(new Uint8Array(readFileSync(sample)));
  // Synthetic flag only: the entry contents are not encrypted.
  archive.zip.entry('previews/thumbnail.png').flags |= 1;
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-zip-flags-'));
  try {
    const file = path.join(dir, 'flagged.cdr');
    writeFileSync(file, writeArchive(archive.zip));
    const report = JSON.parse(execFileSync(process.execPath, [script, file], { encoding: 'utf8' }));
    assert.deepEqual(report.summary.zipEncryptionFlags, { filesWithFlags: 1, entries: 1, filesUnavailable: 0 });
    assert.equal(report.files[0].zipEncryptionFlags.entries, 1);
    assert.equal(report.files[0].zipEncryptionFlags.examples[0].name, 'previews/thumbnail.png');
    assert.ok(report.files[0].warnings.some(warning => /encryption-flagged/.test(warning)));
    const crcCheck = spawnSync(process.execPath, [script, file, '--verify-zip-crc'], { encoding: 'utf8' });
    assert.equal(crcCheck.status, 1);
    assert.match(JSON.parse(crcCheck.stdout).files[0].error, /unsupported encryption-related flags/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('corpus audit: reports provisional text styles in req06 v15', () => {
  const sample15 = fileURLToPath(new URL('../../samples/req06_text_sizes/req06_text_sizes_v15.cdr', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [script, sample15], { encoding: 'utf8' }));
  assert.deepEqual(report.files[0].textFallbacks, { spndStyle: 5, documentSize: 0, missingSize: 0 });
  assert.equal(report.summary.textSpndStyle, 5);
  assert.equal(report.summary.textDocumentSize, 0);
  assert.equal(report.summary.textMissingSize, 0);
  assert.equal(report.files[0].textLayout.paragraphFrames, 1);
  assert.equal(report.summary.textParagraphFrames, 1);
  assert.equal(report.summary.textUniformStyleObjects, 5);
  assert.equal(report.files[0].textDecoding.textObjects, 5);
  assert.equal(report.summary.textDecodingObjects, 5);
  assert.equal(report.summary.masterTextDecodingObjects, report.files[0].master.textDecoding.textObjects);
  assert.equal(report.summary.masterTextUniformStyleObjects, report.files[0].master.textLayout.uniformStyleObjects);
  assert.equal(report.summary.masterTextParagraphFrames, report.files[0].master.textLayout.paragraphFrames);
});

test('corpus audit: object text records are counted separately for content and master', () => {
  const flag = number => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, number, true); return b; };
  const obj = () => listNode('LIST', [leafNode('txsm', Uint8Array.of(1))], 'obj');
  const bytes = serializeRiff(listNode('RIFF', [
    listNode('LIST', [leafNode('flgs', flag(0x10000)), obj()], 'page'),
    listNode('LIST', [leafNode('flgs', flag(0)), obj()], 'page'),
  ], 'CDRB'));
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-text-issues-'));
  try {
    const file = path.join(dir, 'bad-text.cdr');
    writeFileSync(file, bytes);
    const report = JSON.parse(execFileSync(process.execPath, [script, file, '--verify-zip-crc'], { encoding: 'utf8' }));
    assert.equal(report.summary.textSourceIssues.invalid, 1);
    assert.equal(report.summary.masterTextSourceIssues.invalid, 1);
    assert.deepEqual(report.summary.zipDuplicateEntries, { filesWithDuplicates: 0, groups: 0, extraEntries: 0, filesUnavailable: 1 });
    assert.equal(report.files[0].zipDuplicateEntries.available, false);
    assert.equal(report.files[0].textDecoding.sourceIssues.invalid, 1);
    assert.equal(report.files[0].master.textDecoding.sourceIssues.invalid, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('corpus audit: unassigned page and outside text sources are not silently discarded', () => {
  const bytes = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('txsm', Uint8Array.of(1))], 'page'),
    leafNode('txsm', Uint8Array.of(2))], 'CDRB'));
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-unassigned-text-'));
  try {
    const file = path.join(dir, 'unassigned.cdr');
    writeFileSync(file, bytes);
    const report = JSON.parse(execFileSync(process.execPath, [script, file, '--verify-zip-crc'], { encoding: 'utf8' }));
    assert.deepEqual(report.summary.unassignedTextSources, { page: 1, master: 0, outside: 1, unknown: 0, filesUnavailable: 0, filesWithRiffWarnings: 1 });
    assert.ok(report.files[0].unassignedTextSources.riffWarnings > 0);
    assert.equal(report.files[0].unassignedTextSources.examples.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('corpus audit: provisional page-size conflict is counted, not applied', () => {
  const archive = CdrArchive.open(new Uint8Array(readFileSync(sample)));
  const riff = archive.riff();
  const root = toRiffNode(riff.root, riff.bytes);
  /** @type {any[]} */ const pages = [];
  /** @param {any} node */ const collect = (node) => {
    if ((node.formType ?? '').trim() === 'page') pages.push(node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(root);
  const bytes = new Uint8Array(60);
  const view = new DataView(bytes.buffer);
  [60, 2, 20, 32, 0, 40, 56, 60, 0x2ee0, 0x4aba, 1500000, 3000000, 0, 0, 1]
    .forEach((v, i) => view.setUint32(i * 4, v, true));
  pages[1].children.push(listNode('LIST', [leafNode('loda', bytes)], 'lgob'));
  archive.entries.find((entry) => entry.name === 'content/root.dat').setData(serializeRiff(root));
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-pages-'));
  try {
    const file = path.join(dir, 'conflict.cdr');
    writeFileSync(file, writeArchive(archive.zip));
    const report = JSON.parse(execFileSync(process.execPath, [script, file, '--verify-zip-crc'], { encoding: 'utf8' }));
    assert.equal(report.summary.pageSizeCandidates, 1);
    assert.equal(report.summary.pageSizeConflicts, 1);
    assert.deepEqual(report.files[0].pageSizeCandidates.conflicts[0].candidateMm, { width: 150, height: 300 });
    assert.deepEqual(report.files[0].pageSizeCandidates.conflicts[0].modelMm, { width: 210, height: 297 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corpus audit: optional CRC verification reports failures', () => {
  const report = JSON.parse(execFileSync(process.execPath, [script, sample, '--verify-zip-crc'], { encoding: 'utf8' }));
  assert.equal(report.files[0].zipIntegrity, 'verified');
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-crc-'));
  try {
    const bytes = new Uint8Array(readFileSync(sample));
    const zip = ZipArchive.parse(bytes);
    const view = new DataView(bytes.buffer);
    const crc = zip.centralDirectoryOffset + 16;
    view.setUint32(crc, view.getUint32(crc, true) ^ 1, true);
    const localCrc = zip.entries[0].localHeaderOffset + 14;
    view.setUint32(localCrc, view.getUint32(localCrc, true) ^ 1, true);
    const damaged = path.join(dir, 'damaged.cdr');
    writeFileSync(damaged, bytes);
    const result = spawnSync(process.execPath, [script, damaged, '--verify-zip-crc'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    const failure = JSON.parse(result.stdout);
    assert.equal(failure.summary.errors, 1);
    assert.match(failure.files[0].error, /CRC-32 mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corpus audit: missing input is an error instead of a clean report', () => {
  const result = spawnSync(process.execPath, [script, `${sample}-missing`], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
});

test('corpus audit: detected ZIP header conflicts are counted', () => {
  const bytes = new Uint8Array(readFileSync(sample));
  const zip = ZipArchive.parse(bytes);
  const entry = zip.entry('previews/thumbnail.png');
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(entry.localHeaderOffset + 14, entry.crc ^ 1, true);
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-zip-headers-'));
  try {
    const file = path.join(dir, 'conflict.cdr');
    writeFileSync(file, bytes);
    const report = JSON.parse(execFileSync(process.execPath, [script, file], { encoding: 'utf8' }));
    assert.deepEqual(report.summary.zipHeaderIssues, { filesWithIssues: 1, entries: 1, localSizeComparisonSkipped: 0, filesUnavailable: 0 });
    assert.deepEqual(report.files[0].zipHeaderIssues.examples[0].issues, ['crc']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('corpus audit: unplaced vector source subtrees are counted separately', () => {
  const obj = () => listNode('LIST', [], 'obj');
  const bytes = serializeRiff(listNode('RIFF', [
    listNode('LIST', [listNode('LIST', [obj(), obj()], 'grp')], 'clpt'),
    listNode('LIST', [obj()], 'vect'),
    listNode('LIST', [obj()], 'other'),
  ], 'CDRB'));
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-vectors-'));
  try {
    const file = path.join(dir, 'vectors.cdr');
    writeFileSync(file, bytes);
    const report = JSON.parse(execFileSync(process.execPath, [script, file], { encoding: 'utf8' }));
    assert.equal(report.summary.unplacedVectorObjects, 4);
    assert.equal(report.files[0].unplacedVectorObjects, 4);
    assert.equal(report.files[0].salvaged, 5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
