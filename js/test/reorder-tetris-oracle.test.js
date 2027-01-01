import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../../tools/reorder-tetris-oracle.mjs', import.meta.url));

test('tetris oracle tool refuses a different input without creating output', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-oracle-'));
  try {
    const input = path.join(dir, 'input.cdr');
    const output = path.join(dir, 'output.cdr');
    writeFileSync(input, 'not the research fixture');
    const result = spawnSync(process.execPath, [tool, input, output], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unexpected input SHA-256/);
    assert.equal(existsSync(output), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
