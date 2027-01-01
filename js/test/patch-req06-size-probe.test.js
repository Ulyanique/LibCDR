import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdrDocument } from '../src/index.js';
import { inspectModernDocument } from '../../tools/inspect-modern-text-styles.mjs';
import { patchReq06SizeProbe } from '../../tools/patch-req06-size-probe.mjs';

const inputPath = fileURLToPath(new URL('../../samples/req06_text_sizes/Резервная_копия_req06_text_sizes_v21.cdr', import.meta.url));
const script = fileURLToPath(new URL('../../tools/patch-req06-size-probe.mjs', import.meta.url));
const streamPath = 'content/data/page1.dat';

test('pinned probe changes only six bytes of one stream and retains CRC-valid data', () => {
  const input = readFileSync(inputPath), saved = Buffer.from(input);
  const output = patchReq06SizeProbe(input, '168451');
  assert.deepEqual(input, saved);
  const before = CdrDocument.open(input, { verifyZipCrc: true });
  const after = CdrDocument.open(output, { verifyZipCrc: true });
  const oldStream = before.archive.streamByPath(streamPath), newStream = after.archive.streamByPath(streamPath);
  assert.equal(oldStream.length, newStream.length);
  const start = 26584 + 1304;
  assert.deepEqual(newStream.subarray(0, start), oldStream.subarray(0, start));
  assert.equal(Buffer.from(newStream.subarray(start, start + 6)).toString(), '168451');
  assert.deepEqual(newStream.subarray(start + 6), oldStream.subarray(start + 6));
  for (const entry of before.archive.zip.entries) {
    const other = after.archive.zip.entry(entry.name);
    assert.ok(other, entry.name);
    if (entry.name !== streamPath) assert.ok(Buffer.from(other.rawData).equals(Buffer.from(entry.rawData)), entry.name);
  }
  const oldStory = inspectModernDocument(before).stories.find(s => s.chunkOffset === 3840);
  const newStory = inspectModernDocument(after).stories.find(s => s.chunkOffset === 3840);
  assert.ok(oldStory && oldStory.status === 'inspected');
  assert.ok(newStory && newStory.status === 'inspected');
  assert.equal(newStory.baseStyle.sizeRaw, '168451');
  assert.equal(newStory.descriptorText.text, oldStory.descriptorText.text);
  assert.deepEqual(newStory.keySegments, oldStory.keySegments);
});

test('rejects wrong input and malformed size; CLI never overwrites existing files', () => {
  const input = readFileSync(inputPath), corrupted = Buffer.from(input);
  corrupted[0] ^= 1;
  assert.throws(() => patchReq06SizeProbe(corrupted, '168451'), /hash/);
  for (const size of ['', '000001', '12', '1234567', '-12345', '１２３４５６']) {
    assert.throws(() => patchReq06SizeProbe(input, size), /six ASCII digits/);
  }
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-size-probe-'));
  try {
    const output = join(dir, 'existing.cdr');
    writeFileSync(output, 'keep');
    const result = spawnSync(process.execPath, [script, inputPath, output, '168451'], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(output, 'utf8'), 'keep');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
