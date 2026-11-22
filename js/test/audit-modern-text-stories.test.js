import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { summarizeStories } from '../../tools/audit-modern-text-stories.mjs';

const script = fileURLToPath(new URL('../../tools/audit-modern-text-stories.mjs', import.meta.url));
const sample = name => fileURLToPath(new URL(`../../samples/req06_text_sizes/req06_text_sizes_${name}.cdr`, import.meta.url));
const story = (candidate, decodedText, extra = {}) => ({ status: 'inspected', runCount: 1, usage: [],
  unmatchedStyleIndices: [], remainingBytes: 0, descriptorText: candidate, decodedText, ...extra });

test('corpus modern text summary separates hypotheses, missing heuristic and real comparisons', () => {
  const report = summarizeStories({ stories: [
    story({ status: 'candidate', text: 'A' }, 'A', { runCount: 2, usage: [{ twoByteCharacters: 1 }], unmatchedStyleIndices: [2], remainingBytes: 4 }),
    story({ status: 'candidate', text: 'B' }, 'C'),
    story({ status: 'candidate', text: 'D' }, null),
    story({ status: 'unresolved', reason: 'unknown encoding' }, 'E'),
    { status: 'probed', chunkOffset: 42, speculativeFields: [{ byteLength: 1 }] },
    { status: 'unresolved', chunkOffset: 43, reason: 'multi-frame' },
  ] });
  assert.deepEqual(report.counts, { stories: 6, inspected: 4, unresolved: 1, probed: 1, candidates: 3,
    candidateUnresolved: 1, heuristicMissing: 1, equal: 1, different: 1, multipleRuns: 1,
    twoByteUnits: 1, unmatchedKeys: 1, trailingBytes: 1 });
  assert.equal(report.exceptions.length, 6);
  assert.equal(report.exceptions[0].comparison, 'equal');
  assert.equal(report.exceptions[0].remainingBytes, 4);
  assert.equal(report.exceptions[1].comparison, 'different');
  assert.equal(report.exceptions[2].comparison, 'heuristic-missing');
  assert.equal(report.exceptions[3].candidateReason, 'unknown encoding');
  assert.equal(report.exceptions[4].status, 'probed');
  assert.equal(report.exceptions[5].reason, 'multi-frame');
  assert.throws(() => summarizeStories({ stories: [{ status: 'other' }] }), /unknown story status/);
  assert.throws(() => summarizeStories({}), /invalid story inventory/);
});

test('corpus modern text CLI audits CRC-checked samples and reports unknown version without guessing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-modern-audit-'));
  try {
    copyFileSync(sample('v16'), join(dir, 'valid.cdr'));
    copyFileSync(sample('v27'), join(dir, 'unknown.cdr'));
    symlinkSync(join(dir, 'valid.cdr'), join(dir, 'link.cdr'));
    const run = spawnSync(process.execPath, [script, dir, '--probe-run-bit0', '--timeout-ms=30000'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.probeRunBit0, true);
    assert.equal(report.summary.files, 2);
    assert.equal(report.summary.inspectedFiles, 1);
    assert.equal(report.summary.versionUninspected, 1);
    assert.equal(report.summary.inspected, 5);
    assert.equal(report.summary.equal, 5);
    assert.equal(report.summary.probed, 0);
    const valid = report.files.find(f => f.file === 'valid.cdr');
    assert.equal(valid.zipIntegrity, 'verified');
    assert.equal(valid.sha256, '49bd506d3519257cc79f4b82e7790c9adac21e9b60a2412dcd208584abbe578e');
    assert.equal(report.files.find(f => f.file === 'unknown.cdr').status, 'version-uninspected');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('corpus modern text CLI reports a per-file timeout with a nonzero exit', () => {
  const result = spawnSync(process.execPath, [script, sample('v16'), '--timeout-ms=1'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.timeouts, 1);
  assert.equal(report.files[0].status, 'timeout');
});

test('corpus modern text CLI exposes failed inputs and rejects invalid options', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-modern-errors-'));
  try {
    writeFileSync(join(dir, 'damaged.cdr'), 'not a cdr');
    const run = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    const report = JSON.parse(run.stdout);
    assert.equal(report.summary.errors, 1);
    assert.equal(report.files[0].status, 'error');
    assert.ok(report.files[0].error);
    for (const arg of ['--timeout-ms=0', '--timeout-ms=120001', '--unknown']) {
      const bad = spawnSync(process.execPath, [script, dir, arg], { encoding: 'utf8' });
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, /timeout|Usage/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
