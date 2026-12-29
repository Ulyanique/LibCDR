/**
 * The browser render check (`tools/render/check.mjs`), as a test.
 *
 * It needs Chromium — `@sparticuz/chromium` from `tools/render/node_modules` —
 * so it runs only when that directory has already been installed, and is
 * skipped otherwise. CI and a plain `git clone && node --test` therefore stay
 * browser-free, while a machine that wants the visual number gets it from the
 * same command (`node --test test/browser.test.js`).
 *
 * What is asserted is deliberately weak: the library reads the corpus, renders
 * every page in a real engine, and reaches a Corel preview for the files that
 * have one. Exact percentages belong in `tools/render/README.md`, not in a
 * test that would fail on a font update.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const check = fileURLToPath(new URL('../../tools/render/check.mjs', import.meta.url));
const deps = fileURLToPath(new URL('../../tools/render/node_modules/@sparticuz/chromium', import.meta.url));
const available = existsSync(deps);

test('browser: the corpus renders in Chromium and matches Corel previews', { skip: !available && 'tools/render/node_modules is not installed' }, () => {
  const run = spawnSync(process.execPath, [check, '--json', '/tmp/libcdr-browser-report.json', '../../samples'], {
    cwd: fileURLToPath(new URL('../../tools/render/', import.meta.url)),
    encoding: 'utf8',
    timeout: 300_000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const rows = JSON.parse(readFileSync('/tmp/libcdr-browser-report.json', 'utf8'));
  assert.ok(rows.length >= 50, `expected the whole corpus, got ${rows.length} file(s)`);
  // Every sample carries a preview, and every page that has one is scored.
  const unseen = rows.filter((row) => row.scored === 0);
  assert.deepEqual(unseen.map((row) => row.file), [], 'files with no comparable preview');
  const scored = rows.filter((row) => typeof row.mean === 'number');
  // The author-supplied requested files (`samples/req01_*/` and friends) are
  // scored separately: a two-colour checkerboard at preview scale aliases
  // on both sides, so its honest number (~92 %) would mask a regression in
  // the main corpus if the two were averaged together.
  // Backup variants of the same requested designs have the Corel-generated
  // prefix, and must be scored with their originals rather than as main corpus.
  const requested = scored.filter((row) => /(^|\/)(?:Резервная_копия_)?req\d/i.test(row.file));
  const main = scored.filter((row) => !requested.includes(row));
  const mainMean = main.reduce((sum, row) => sum + row.mean, 0) / main.length;
  assert.ok(mainMean > 99, `main corpus mean match ${mainMean.toFixed(2)} % is below 99 %`);
  for (const row of requested) {
    assert.ok(row.mean > 90, `${row.file}: match ${row.mean.toFixed(2)} % is below 90 %`);
  }
});
