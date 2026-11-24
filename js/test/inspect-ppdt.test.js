import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../tools/inspect-ppdt.mjs', import.meta.url));
const sample = fileURLToPath(new URL('../../samples/re02_rect.cdr', import.meta.url));

test('ppdt inventory: a sample without these chunks returns an empty list', () => {
  const result = JSON.parse(execFileSync(process.execPath, [script, sample], { encoding: 'utf8' }));
  assert.deepEqual(result.entries, []);
});

test('ppdt inventory: missing input fails', () => {
  assert.notEqual(spawnSync(process.execPath, [script, `${sample}-missing`]).status, 0);
});
