import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tool = fileURLToPath(new URL('../../tools/patch-libcdr-wasi-page.mjs', import.meta.url));

test('WASI oracle patcher rejects unknown binaries and invalid indices', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'libcdr-wasi-'));
  try {
    const input = path.join(dir, 'input.wasm');
    const output = path.join(dir, 'output.wasm');
    writeFileSync(input, 'not the pinned binary');
    const run = index => spawnSync(process.execPath, [tool, input, output, index, '/unused/index.js'], { encoding: 'utf8' });
    const badBinary = run('1');
    assert.notEqual(badBinary.status, 0);
    assert.match(badBinary.stderr, /unexpected input WASM SHA-256/);
    for (const index of ['256', '-1', '01', '1.0']) {
      const badIndex = run(index);
      assert.notEqual(badIndex.status, 0);
      assert.match(badIndex.stderr, /usage:/);
    }
    const highIndex = run('39');
    assert.notEqual(highIndex.status, 0);
    assert.match(highIndex.stderr, /unexpected input WASM SHA-256/);
    assert.equal(existsSync(output), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
