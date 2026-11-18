import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../tools/corpus-audit.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../../samples/re02_rect.cdr', import.meta.url));

test('corpus audit: reports one real sample and its diagnostics', () => {
  const report = JSON.parse(execFileSync(process.execPath, [script, sample], { encoding: 'utf8' }));
  assert.equal(report.summary.files, 1);
  assert.equal(report.summary.opened, 1);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.summary.objects, 1);
  assert.equal(report.files[0].file, 're02_rect.cdr');
});

test('corpus audit: missing input is an error instead of a clean report', () => {
  const result = spawnSync(process.execPath, [script, `${sample}-missing`], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
});
