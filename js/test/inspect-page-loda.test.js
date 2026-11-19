import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdrArchive, CdrDocument, leafNode, serializeRiff, toRiffNode, writeArchive } from '../src/index.js';
import { inspectPageLoda, inspectDocumentPages } from '../../tools/inspect-page-loda.mjs';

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
  pages[1].children.push(leafNode('loda', payload()));
  archive.entries.find((entry) => entry.name === 'content/root.dat').setData(serializeRiff(root));
  const doc = CdrDocument.open(writeArchive(archive.zip));
  const report = inspectDocumentPages(doc);
  const entry = report.pages.find((p) => p.spread === 'page').records.find((r) => r.status === 'candidate');
  assert.ok(entry && 'widthMm' in entry);
  assert.equal(entry.widthMm, 150);
  assert.deepEqual(doc.pages[0].size, { width: 210, height: 297 }, 'the research tool never changes the model');
  assert.equal(doc.diagnostics().unknownChunks.find((r) => r.name === 'loda')?.count, 1);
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

test('page loda inventory: CLI opens real file with CRC verification', () => {
  const report = JSON.parse(execFileSync(process.execPath, [script, sample], { encoding: 'utf8' }));
  assert.equal(report.coreVersion, 2600);
  assert.ok(report.pages.length >= 1);
  assert.ok(report.limitations.some((text) => /not applied/.test(text)));
});
