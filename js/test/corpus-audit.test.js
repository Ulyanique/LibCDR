import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ZipArchive } from '../src/zip/reader.js';

const script = fileURLToPath(new URL('../../tools/corpus-audit.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../../samples/re02_rect.cdr', import.meta.url));

test('corpus audit: reports one real sample and its diagnostics', () => {
  const report = JSON.parse(execFileSync(process.execPath, [script, sample], { encoding: 'utf8' }));
  assert.equal(report.summary.files, 1);
  assert.equal(report.summary.opened, 1);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.objects, 1);
  assert.equal(report.files[0].file, 're02_rect.cdr');
  assert.equal(report.files[0].zipIntegrity, 'not-checked');
  assert.equal(report.summary.masterDrawable, report.files[0].master.drawable);
  assert.equal(report.summary.masterUnsupported, report.files[0].master.unsupported);
  assert.equal(report.summary.masterGuides, report.files[0].master.guides);
  assert.ok(report.summary.masterGuides > 0, 'real master guides remain separate');
  assert.equal(report.summary.masterUnknownChunks, report.files[0].master.chunks);
  assert.deepEqual(report.masterUnknownChunks, []);
  assert.equal(report.summary.filesWithMasterUnknownChunks, 0);
  assert.equal(report.summary.masterTextMissingSize, report.files[0].master.textFallbacks.missingSize);
});

test('corpus audit: reports provisional text styles in req06 v15', () => {
  const sample15 = fileURLToPath(new URL('../../samples/req06_text_sizes/req06_text_sizes_v15.cdr', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [script, sample15], { encoding: 'utf8' }));
  assert.deepEqual(report.files[0].textFallbacks, { spndStyle: 5, documentSize: 0, missingSize: 0 });
  assert.equal(report.summary.textSpndStyle, 5);
  assert.equal(report.summary.textDocumentSize, 0);
  assert.equal(report.summary.textMissingSize, 0);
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
