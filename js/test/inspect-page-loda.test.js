import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdrArchive, CdrDocument, leafNode, listNode, serializeRiff, toRiffNode, writeArchive } from '../src/index.js';
import { inspectPageLoda, inspectDocumentPages, inspectPreviewDimensions } from '../../tools/inspect-page-loda.mjs';

const sample = fileURLToPath(new URL('../../samples/re02_rect.cdr', import.meta.url));
const script = fileURLToPath(new URL('../../tools/inspect-page-loda.mjs', import.meta.url));
// Synthetic X6+ page record: argument types are stored in reverse order.
function payload() {
  const bytes = new Uint8Array(60);
  const view = new DataView(bytes.buffer);
  [60, 2, 20, 32, 0, 40, 56, 60, 0x2ee0, 0x4aba, 1500000, 3000000, 0, 0, 1].forEach((v, i) => view.setUint32(i * 4, v, true));
  return bytes;
}

test('page loda inventory: complete page-size argument is a candidate, not an applied size', () => {
  const result = inspectPageLoda(payload());
  assert.ok('widthMm' in result);
  assert.deepEqual([result.widthMm, result.heightMm], [150, 300]);
  assert.deepEqual(result.args, [{ type: 0x4aba, offset: 40 }, { type: 0x2ee0, offset: 56 }]);
  const archive = CdrArchive.open(new Uint8Array(readFileSync(sample)));
  const riff = archive.riff();
  const root = toRiffNode(riff.root, riff.bytes);
  /** @type {any[]} */ const pages = [];
  /** @param {any} node */ const collect = (node) => {
    if ((node.formType ?? '').trim() === 'page') pages.push(node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(root);
  pages[1].children.push(listNode('LIST', [leafNode('loda', payload()), leafNode('loda', new Uint8Array([1, 2, 3]))], 'lgob'));
  pages[1].children.push(listNode('LIST', [leafNode('loda', payload())], 'othr'));
  archive.entries.find((entry) => entry.name === 'content/root.dat').setData(serializeRiff(root));
  const doc = CdrDocument.open(writeArchive(archive.zip));
  const report = inspectDocumentPages(doc);
  const entry = report.pages.find((p) => p.spread === 'page').records.find((r) => r.status === 'candidate');
  assert.ok(entry && 'widthMm' in entry);
  assert.equal(entry.widthMm, 150);
  assert.deepEqual(doc.pages[0].size, { width: 210, height: 297 }, 'the research tool never changes the model');
  const diagnostics = doc.diagnostics();
  assert.equal(diagnostics.unknownChunks.filter((r) => r.name === 'loda').reduce((sum, r) => sum + r.count, 0), 3);
  assert.equal(diagnostics.pageSizeCandidates.inspected, 2, 'only page lgob records are considered');
  assert.equal(diagnostics.pageSizeCandidates.candidates, 1);
  assert.equal(diagnostics.pageSizeCandidates.unresolved, 1);
  const conflict = diagnostics.pageSizeCandidates.conflicts[0];
  assert.deepEqual(conflict.candidateMm, { width: 150, height: 300 });
  assert.deepEqual(conflict.modelMm, { width: 210, height: 297 });
  assert.equal(conflict.page, 1);
  assert.equal(conflict.rawRiff, false);
  assert.match(doc.toSVG({ pageIndex: 1 }), /width="210mm" height="297mm"/);
  doc.pages[0].size = { width: 150, height: 300 };
  assert.equal(doc.diagnostics().pageSizeCandidates.conflicts.length, 0, 'matching known sizes are not conflicts');
});

test('page loda inventory: malformed or ambiguous arguments remain unresolved', () => {
  const reason = (bytes) => {
    const result = inspectPageLoda(bytes);
    assert.ok('reason' in result);
    return result.reason;
  };
  assert.equal(reason(new Uint8Array(10)), 'truncated-header');
  let b = payload(); new DataView(b.buffer).setUint32(4, 0xffffffff, true);
  assert.equal(reason(b), 'invalid-argument-table');
  b = payload(); new DataView(b.buffer).setUint32(12, 20, true);
  assert.equal(reason(b), 'overlapping-argument-tables');
  b = payload(); new DataView(b.buffer).setUint32(20, 4, true);
  assert.equal(reason(b), 'invalid-argument-offset');
  b = payload(); new DataView(b.buffer).setUint32(32, 0x4aba, true);
  assert.equal(reason(b), 'ambiguous-page-size-argument');
  b = payload(); new DataView(b.buffer).setUint32(24, 44, true);
  assert.equal(reason(b), 'truncated-or-overlapping-page-size');
  b = payload(); new DataView(b.buffer).setInt32(40, 0, true);
  assert.equal(reason(b), 'invalid-page-size');
  b = payload(); new DataView(b.buffer).setUint32(36, 0x2ee0, true);
  assert.equal(inspectPageLoda(b).status, 'no-page-size-argument');
  b = payload(); new DataView(b.buffer).setUint32(0, 59, true);
  assert.equal(reason(b), 'invalid-argument-table');
});

test('page loda inventory: optional thumbnail dimensions are evidence, not inferred page sizes', () => {
  const doc = CdrDocument.open(new Uint8Array(readFileSync(sample)), { verifyZipCrc: true });
  const plain = inspectDocumentPages(doc);
  assert.ok(!('preview' in plain.pages.find((page) => page.spread === 'page')));
  const withPreview = inspectDocumentPages(doc, { previewDimensions: true });
  const page = withPreview.pages.find((entry) => entry.spread === 'page');
  assert.ok(page && 'preview' in page && page.preview?.status === 'available');
  assert.ok('widthPx' in page.preview && page.preview.widthPx > 0 && page.preview.heightPx > 0);
  assert.equal(page.preview.scope, 'page-thumbnail');
  assert.deepEqual(page.modelSizeMm, { width: 210, height: 297 });
  assert.equal(inspectPreviewDimensions(doc, 999).status, 'missing-or-unreadable');
  const broken = /** @type {any} */ ({ archive: { outerRiff: null, zip: {
    entry: () => ({ uncompressedSize: 3, compressedSize: 3, method: 0, data: () => new Uint8Array([1, 2, 3]) }),
  } } });
  const brokenResult = inspectPreviewDimensions(broken, 1);
  assert.equal(brokenResult.status, 'error');
  assert.ok('message' in brokenResult && /truncated|signature/i.test(brokenResult.message));
  assert.ok(!('preview' in withPreview.pages.find((entry) => entry.spread === 'master')));
  const report = JSON.parse(execFileSync(process.execPath, [script, sample, '--previews'], { encoding: 'utf8' }));
  assert.equal(report.coreVersion, 2600);
  assert.deepEqual(report.pages.find((entry) => entry.spread === 'page').preview, page.preview);
  assert.ok(report.limitations.some((text) => /not applied/.test(text)));
  assert.ok(report.limitations.some((text) => /cannot establish physical page size/.test(text)));
});
