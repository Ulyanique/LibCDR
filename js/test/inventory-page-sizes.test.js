import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, openSync, closeSync, ftruncateSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../tools/inventory-page-sizes.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../../samples/re02_rect.cdr', import.meta.url));

test('page-size inventory: one sample reports hash, CRC and optional preview', () => {
  const report = JSON.parse(execFileSync(process.execPath, [script, sample, '--previews'], { encoding: 'utf8' }));
  assert.deepEqual([report.summary.files, report.summary.opened, report.summary.errors, report.summary.pages], [1, 1, 0, 1]);
  assert.match(report.files[0].sha256, /^[0-9a-f]{64}$/);
  assert.equal(report.files[0].zipIntegrity, 'verified');
  assert.equal(report.files[0].coreVersion, 2600);
  const page = report.files[0].pages.find((entry) => entry.spread === 'page');
  assert.equal(page.preview.status, 'available');
  assert.equal(page.preview.scope, 'page-thumbnail');
  assert.deepEqual([report.summary.previewAvailable, report.summary.previewMissingOrUnreadable, report.summary.previewErrors], [1, 0, 0]);
  assert.ok(report.limitations.some((line) => /not applied/.test(line)));
});

test('page-size inventory: failures and oversize inputs are explicit; symlinks are not followed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-page-inventory-'));
  try {
    copyFileSync(sample, path.join(dir, 'good.cdr'));
    writeFileSync(path.join(dir, 'bad.cdr'), new Uint8Array([1, 2, 3]));
    const fd = openSync(path.join(dir, 'oversize.cdr'), 'w');
    ftruncateSync(fd, 128 * 1024 * 1024 + 1); closeSync(fd);
    symlinkSync(sample, path.join(dir, 'link.cdr'));
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.summary.files, report.summary.opened, report.summary.errors], [3, 1, 2]);
    assert.deepEqual(report.files.map((entry) => entry.file), ['bad.cdr', 'good.cdr', 'oversize.cdr']);
    assert.match(report.files[0].error, /.+/);
    assert.match(report.files[2].error, /exceeds/);
    assert.equal(report.previews, false);
    assert.ok(!('preview' in report.files[1].pages.find((entry) => entry.spread === 'page')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('page-size inventory: invalid arguments and missing input fail', () => {
  assert.notEqual(spawnSync(process.execPath, [script, sample, '--bad'], { encoding: 'utf8' }).status, 0);
  assert.notEqual(spawnSync(process.execPath, [script, `${sample}-missing`], { encoding: 'utf8' }).status, 0);
});
