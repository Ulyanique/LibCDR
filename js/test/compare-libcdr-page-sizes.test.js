import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareSvgPageSize } from '../../tools/libcdr-size-compare.mjs';

const tool = fileURLToPath(new URL('../../tools/compare-libcdr-page-sizes.mjs', import.meta.url));

test('compare first-page SVG sizes with inch conversion and tolerance', () => {
  const svg = '<svg width="8.2677in" height="11.6929in"><rect width="1in"/></svg>';
  const match = compareSvgPageSize(svg, { width: 210, height: 297 });
  assert.equal(match.status, 'within-tolerance');
  assert.ok(Math.abs(match.differenceMm.width) < 0.001);
  assert.equal(compareSvgPageSize(svg, { width: 100, height: 297 }).status, 'different');
  assert.equal(compareSvgPageSize(svg, null).status, 'missing-model-page');
  assert.equal(compareSvgPageSize(svg, { width: NaN, height: 297 }).status, 'missing-model-page');
});

test('reject invalid SVG sizes instead of assuming units or child attributes', () => {
  for (const svg of [
    '<svg width="210mm" height="297mm">', '<svg width=".in" height="1in">',
    '<svg width="0in" height="1in">', '<svg data-width="1in" height="1in">',
    '<svg><rect width="1in" height="1in"/></svg>', 'not svg',
  ]) assert.equal(compareSvgPageSize(svg, { width: 210, height: 297 }).status, 'unrecognised-svg-size');
});

test('comparison tool rejects an unpinned WASM before opening inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-compare-test-'));
  try {
    const wasm = join(dir, 'unknown.wasm');
    writeFileSync(wasm, 'not the pinned WASM');
    const result = spawnSync(process.execPath, [tool, wasm, join(dir, 'missing')], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /unexpected WASM SHA-256/);
    assert.equal(existsSync(join(dir, 'missing')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
