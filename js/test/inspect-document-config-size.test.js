import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CdrDocument } from '../src/index.js';
import { inspectConfigSize, inspectDocumentConfigSize } from '../../tools/inspect-document-config-size.mjs';

test('config size research: bounded candidate decoding and unsupported versions', () => {
  const bytes = new Uint8Array(20);
  const view = new DataView(bytes.buffer);
  view.setInt32(12, 2100000, true);
  view.setInt32(16, 2970000, true);
  assert.deepEqual(inspectConfigSize(bytes, 2600), { status: 'candidate', offset: 12, rawWidth: 2100000, rawHeight: 2970000, widthMm: 210, heightMm: 297 });
  assert.equal(inspectConfigSize(bytes.subarray(0, 19), 2600).reason, 'truncated');
  assert.equal(inspectConfigSize(bytes, 0).reason, 'version-not-supported');
  view.setInt32(12, -1, true);
  assert.equal(inspectConfigSize(bytes, 2600).reason, 'non-positive-size');
});

test('config size research: modern and X7 fixtures match document metadata', () => {
  for (const filename of ['../../samples/re02_rect.cdr', '../../samples/req06_text_sizes/req06_text_sizes_v15.cdr']) {
    const doc = CdrDocument.open(readFileSync(fileURLToPath(new URL(filename, import.meta.url))));
    const result = inspectDocumentConfigSize(doc);
    assert.equal(result.status, 'candidate');
    assert.ok('widthMm' in result && 'heightMm' in result && 'matchesMetadata' in result);
    assert.equal(result.widthMm, 210);
    assert.equal(result.heightMm, 297);
    assert.equal(result.matchesMetadata, true);
  }
});

test('config size research: unsupported unknown version stays unresolved', () => {
  const doc = CdrDocument.open(readFileSync(fileURLToPath(new URL('../../samples/req06_text_sizes/req06_text_sizes_v27.cdr', import.meta.url))));
  assert.equal(inspectDocumentConfigSize(doc).reason, 'version-not-supported');
});
