import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyWidths, classifyRunCounts, classifyKeyOrder, summarizeStories } from '../../tools/audit-modern-text-stories.mjs';

const script = fileURLToPath(new URL('../../tools/audit-modern-text-stories.mjs', import.meta.url));
const sample = name => fileURLToPath(new URL(`../../samples/req06_text_sizes/req06_text_sizes_${name}.cdr`, import.meta.url));
const story = (candidate, decodedText, extra = {}) => ({ status: 'inspected', runCount: 1, characterCount: 1,
  runs: [{ key: 0, declaredCharacters: 2, flags1: 0, flags2: 4 }], usage: [{ key: 0, describedCharacters: 1, twoByteCharacters: 0 }],
  unmatchedStyleIndices: [], keyOrder: 'ascending', keyTransitions: 0, keyDecreases: 0, keyReentries: 0,
  remainingBytes: 0, remainingHexPrefix: '', remainingTruncated: false, textBytes: 1,
  descriptorText: candidate, decodedText, ...extra });

test('corpus modern text summary separates hypotheses, missing heuristic and real comparisons', () => {
  const report = summarizeStories({ stories: [
    story({ status: 'candidate', text: 'A' }, 'A', { runCount: 2, characterCount: 2,
      runs: [{ key: 0, declaredCharacters: 3, flags1: 0, flags2: 4 }, { key: 2, declaredCharacters: 0, flags1: 0x3fff, flags2: 0x14 }], usage: [{ key: 0, describedCharacters: 2, twoByteCharacters: 1 }], unmatchedStyleIndices: [2], remainingBytes: 4, remainingHexPrefix: '00000000' }),
    story({ status: 'candidate', text: 'B' }, 'C'),
    story({ status: 'candidate', text: 'D' }, null),
    story({ status: 'unresolved', reason: 'unknown encoding' }, 'E'),
    { status: 'probed', chunkOffset: 42, speculativeFields: [{ byteLength: 1 }] },
    { status: 'unresolved', chunkOffset: 43, reason: 'multi-frame' },
  ] });
  assert.deepEqual(report.counts, { stories: 6, inspected: 4, unresolved: 1, probed: 1, candidates: 3,
    candidateUnresolved: 1, heuristicMissing: 1, equal: 1, different: 1, multipleRuns: 1,
    twoByteUnits: 1, unmatchedKeys: 1, trailingBytes: 1,
    widthSingleByte: 3, widthTwoByte: 0, widthMixed: 1, widthEmpty: 0, widthUnknown: 0, differentMixedWidth: 0,
    tailNone: 3, tailFourZeroBytes: 1, tailOther: 0, tailUnknown: 0,
    textOverHeuristicWindow: 0, textByteLengthUnknown: 0, textEndsWithZero: 0, textEndsWithZeroDifferent: 0,
    runFlags1Nonzero: 1, runFlags2OtherBits: 1, runFlagsUnknown: 0,
    runCountExact: 0, runCountFirstPlusOne: 4, runCountOther: 0, runCountUnknown: 0,
    keyOrderAscending: 4, keyOrderNonmonotonic: 0, keyOrderRepeated: 0, keyOrderEmpty: 0, keyOrderUnknown: 0,
    candidateLeadingBreak: 0, candidateTrailingBreak: 0, candidateCRLF: 0, candidateEmpty: 0, candidateTextUnknown: 1 });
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

test('exceptions retain separate RIFF and payload provenance for all story statuses', () => {
  const source = { chunkOffset: 12, stream: 'content/data/page1.dat', payloadOffset: 80, payloadSize: 100 };
  const result = summarizeStories({ stories: [
    story({ status: 'candidate', text: 'A' }, 'B', source),
    { ...source, status: 'unresolved', reason: 'unknown' },
    { ...source, status: 'probed', speculativeFields: [] },
    { status: 'unresolved', reason: 'missing' },
  ] });
  for (const item of result.exceptions.slice(0, 3)) {
    for (const [key, value] of Object.entries(source)) assert.equal(item[key], value);
  }
  assert.equal(result.exceptions[3].stream, null);
  assert.equal(result.exceptions[3].payloadOffset, null);
});

test('descriptor width categories reject inconsistent counts and do not infer encodings', () => {
  const entry = (n, w) => ({ describedCharacters: n, twoByteCharacters: w });
  assert.equal(classifyWidths({ characterCount: 4, usage: [entry(2, 0), entry(2, 0)] }), 'singleByte');
  assert.equal(classifyWidths({ characterCount: 4, usage: [entry(4, 4)] }), 'twoByte');
  assert.equal(classifyWidths({ characterCount: 4, usage: [entry(1, 1), entry(3, 0)] }), 'mixed');
  assert.equal(classifyWidths({ characterCount: 0, usage: [] }), 'empty');
  assert.equal(classifyWidths({ characterCount: 3, usage: [entry(4, 2)] }), 'unknown');
  assert.equal(classifyWidths({ characterCount: 4, usage: [entry(4, 5)] }), 'unknown');
  assert.equal(classifyWidths({ characterCount: -1, usage: [] }), 'unknown');
  assert.equal(classifyWidths({ characterCount: 1 }), 'unknown');
  const result = summarizeStories({ stories: [story({ status: 'candidate', text: 'A' }, 'B',
    { characterCount: 2, usage: [entry(2, 1)] })] });
  assert.equal(result.counts.differentMixedWidth, 1);
  assert.equal(result.exceptions[0].widthKind, 'mixed');
});

test('tail patterns are counted without assigning semantics, including missing and nonzero data', () => {
  const candidate = { status: 'candidate', text: 'x' };
  const result = summarizeStories({ stories: [
    story(candidate, 'x'),
    story(candidate, 'x', { remainingBytes: 4, remainingHexPrefix: '00000000' }),
    story(candidate, 'x', { remainingBytes: 4, remainingHexPrefix: '01000000' }),
    story(candidate, 'x', { remainingBytes: 40, remainingHexPrefix: 'ff'.repeat(32), remainingTruncated: true }),
    story(candidate, 'x', { remainingBytes: null, remainingHexPrefix: null }),
    { status: 'probed' },
  ] });
  assert.deepEqual([result.counts.tailNone, result.counts.tailFourZeroBytes, result.counts.tailOther, result.counts.tailUnknown], [1, 1, 2, 1]);
  assert.equal(result.exceptions[2].remainingTruncated, true);
  assert.equal(result.exceptions[2].remainingHexPrefix.length, 64);
});

test('run declaration relationships are per-key totals with strict consistency checks', () => {
  const base = { characterCount: 4, runCount: 2,
    runs: [{ key: 0, declaredCharacters: 3 }, { key: 2, declaredCharacters: 2 }],
    usage: [{ key: 0, describedCharacters: 2 }, { key: 2, describedCharacters: 2 }] };
  assert.equal(classifyRunCounts(base), 'firstPlusOne');
  assert.equal(classifyRunCounts({ ...base, runs: [{ key: 0, declaredCharacters: 2 }, base.runs[1]] }), 'exact');
  assert.equal(classifyRunCounts({ ...base, runs: [base.runs[0], { key: 2, declaredCharacters: 3 }] }), 'other');
  assert.equal(classifyRunCounts({ ...base, usage: [...base.usage, base.usage[0]] }), 'unknown');
  assert.equal(classifyRunCounts({ ...base, characterCount: 3 }), 'unknown');
  assert.equal(classifyRunCounts({ ...base, runs: [{ key: null, declaredCharacters: 3 }, base.runs[1]] }), 'unknown');
  assert.equal(classifyRunCounts({ ...base, usage: [{ key: 4, describedCharacters: 4 }] }), 'unknown');
  assert.equal(classifyRunCounts({ characterCount: 0, runCount: 0, runs: [], usage: [] }), 'exact');
  const changed = story({ status: 'candidate', text: 'x' }, 'x', { ...base,
    runs: [{ key: 0, declaredCharacters: 3, flags1: 0, flags2: 4 }, { key: 2, declaredCharacters: 3, flags1: 0, flags2: 4 }] });
  const result = summarizeStories({ stories: [changed, { status: 'probed' }] });
  assert.equal(result.counts.runCountOther, 1);
  assert.equal(result.exceptions[0].runCountRelation, 'other');
  assert.equal(result.exceptions[0].comparison, 'equal');
});

test('probed stories retain bounded structural observations without contributing evidence or exposing text', () => {
  const probe = { status: 'probed', chunkOffset: 42, runCount: 2, characterCount: 3, textBytes: 4,
    descriptorText: { status: 'candidate', text: 'AПB' }, decodedText: 'AПB', unmatchedStyleIndices: [],
    remainingBytes: 0, speculativeFields: [{ byteLength: 1, hexPrefix: '30' }] };
  const report = summarizeStories({ stories: [probe] });
  assert.equal(report.counts.probed, 1);
  assert.equal(report.counts.inspected, 0);
  assert.equal(report.counts.candidates, 0);
  assert.equal(report.counts.equal, 0);
  assert.deepEqual(report.exceptions[0].probeObservation, { runCount: 2, descriptorUnits: 3, textBytes: 4,
    candidateStatus: 'candidate', heuristicComparison: 'equal', unmatchedKeyCount: 0, remainingBytes: 0 });
  assert.ok(!JSON.stringify(report).includes('AПB'));
  const missing = summarizeStories({ stories: [{ status: 'probed', runCount: -1 }] }).exceptions[0].probeObservation;
  assert.equal(missing.runCount, null);
  assert.equal(missing.heuristicComparison, 'unavailable');
  assert.equal(missing.candidateStatus, 'unresolved');
  assert.equal(missing.unmatchedKeyCount, null);
  assert.equal(summarizeStories({ stories: [{ ...probe, decodedText: 'different' }] }).exceptions[0].probeObservation.heuristicComparison, 'different');
});

test('candidate line break counts overlap and retain equal-text cases without normalization', () => {
  const s = text => story({ status: 'candidate', text }, text);
  const result = summarizeStories({ stories: [s('\rA'), s('A\n'), s('\r\n'), s(''),
    story({ status: 'unresolved', reason: 'unknown encoding' }, 'x'), { status: 'probed' }] });
  assert.equal(result.counts.candidateLeadingBreak, 2);
  assert.equal(result.counts.candidateTrailingBreak, 2);
  assert.equal(result.counts.candidateCRLF, 1);
  assert.equal(result.counts.candidateEmpty, 1);
  assert.equal(result.counts.candidateTextUnknown, 1);
  assert.equal(result.exceptions.filter(e => e.candidateLeadingBreak).length, 2);
  assert.ok(result.exceptions.filter(e => e.candidateLeadingBreak).every(e => e.comparison === 'equal'));
  assert.equal(result.exceptions.filter(e => e.candidateEmpty).length, 1);
});

test('descriptor order classes reject inconsistent metadata and retain unusual orders', () => {
  const base = { characterCount: 4, keyTransitions: 2, keyDecreases: 0, keyReentries: 0, keyOrder: 'ascending' };
  assert.equal(classifyKeyOrder(base), 'ascending');
  assert.equal(classifyKeyOrder({ ...base, keyDecreases: 1, keyOrder: 'nonmonotonic' }), 'nonmonotonic');
  assert.equal(classifyKeyOrder({ ...base, keyDecreases: 1, keyReentries: 1, keyOrder: 'repeated' }), 'repeated');
  assert.equal(classifyKeyOrder({ characterCount: 0, keyTransitions: 0, keyDecreases: 0, keyReentries: 0, keyOrder: 'empty' }), 'empty');
  assert.equal(classifyKeyOrder({ ...base, keyTransitions: 4 }), 'unknown');
  assert.equal(classifyKeyOrder({ ...base, keyOrder: 'repeated' }), 'unknown');
  assert.equal(classifyKeyOrder({ ...base, keyReentries: 1, keyOrder: 'repeated' }), 'unknown');
  assert.equal(classifyKeyOrder({}), 'unknown');
  const result = summarizeStories({ stories: [story({ status: 'candidate', text: 'x' }, 'x',
    { characterCount: 3, keyTransitions: 2, keyDecreases: 1, keyReentries: 1, keyOrder: 'repeated' }), { status: 'probed' }] });
  assert.equal(result.counts.keyOrderRepeated, 1);
  assert.equal(result.exceptions[0].keyOrder, 'repeated');
});

test('run flags are overlapping per-story observations, not validated semantics', () => {
  const candidate = { status: 'candidate', text: 'x' };
  const make = runs => story(candidate, 'x', { runs, runCount: runs.length });
  const result = summarizeStories({ stories: [
    make([{ flags1: 0, flags2: 4 }]),
    make([{ flags1: 1, flags2: 4 }, { flags1: 0, flags2: 0x14 }]),
    make([]), make([{ flags1: 0, flags2: 65536 }]),
    story(candidate, 'x', { runs: [], runCount: 1 }),
    { status: 'probed', runs: [{ flags1: 1, flags2: 5 }], runCount: 1 },
  ] });
  assert.equal(result.counts.runFlags1Nonzero, 1);
  assert.equal(result.counts.runFlags2OtherBits, 1);
  assert.equal(result.counts.runFlagsUnknown, 2);
});

test('zero final text bytes are counted independently of comparison and do not imply an error', () => {
  const result = summarizeStories({ stories: [
    story({ status: 'candidate', text: 'AB' }, 'AB', { textEndsWithZero: true }),
    story({ status: 'candidate', text: 'AB' }, 'B', { textEndsWithZero: true, lastDescriptorWidth: 2 }),
    story({ status: 'candidate', text: 'AB' }, null, { textEndsWithZero: true }),
    story({ status: 'candidate', text: 'C' }, 'D', { textEndsWithZero: false }),
    { status: 'probed', textEndsWithZero: true },
  ] });
  assert.equal(result.counts.textEndsWithZero, 3);
  assert.equal(result.counts.textEndsWithZeroDifferent, 1);
  assert.equal(result.exceptions[0].comparison, 'equal');
  assert.equal(result.exceptions[0].textEndsWithZero, true);
  assert.equal(result.exceptions[1].lastDescriptorWidth, 2);
});

test('byte-length limits remain visible even when text matches', () => {
  const candidate = { status: 'candidate', text: 'x' };
  const result = summarizeStories({ stories: [
    story(candidate, 'x', { textBytes: 4092 }),
    story(candidate, 'x', { textBytes: 4093 }),
    story(candidate, 'x', { textBytes: -1 }),
    { status: 'probed', textBytes: 5000 },
  ] });
  assert.equal(result.counts.textOverHeuristicWindow, 1);
  assert.equal(result.counts.textByteLengthUnknown, 1);
  assert.equal(result.exceptions[0].comparison, 'equal');
  assert.equal(result.exceptions[0].textBytes, 4093);
  assert.equal(result.exceptions[0].overHeuristicWindow, true);
  assert.equal(result.exceptions[1].textBytes, null);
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

test('corpus modern text CLI locates mixed-width disagreement in the controlled req06 backup', () => {
  const path = fileURLToPath(new URL('../../samples/req06_text_sizes/Резервная_копия_req06_text_sizes_v21.cdr', import.meta.url));
  const run = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.summary.widthSingleByte, 1);
  assert.equal(report.summary.widthMixed, 1);
  assert.equal(report.summary.differentMixedWidth, 1);
  assert.equal(report.summary.runCountFirstPlusOne, 2);
  assert.equal(report.summary.runCountOther, 0);
  assert.equal(report.summary.runCountUnknown, 0);
  const note = report.files[0].exceptions.find(item => item.comparison === 'different');
  assert.equal(note.chunkOffset, 3840);
  assert.equal(note.stream, 'content/data/page1.dat');
  assert.equal(note.payloadOffset, 26584);
  assert.equal(note.payloadSize, 10790);
  assert.equal(note.widthKind, 'mixed');
  assert.equal(note.keyOrder, 'repeated');
  assert.equal(note.keyTransitions, 5);
  assert.equal(note.keyDecreases, 2);
  assert.equal(note.keyReentries, 2);
  assert.equal(note.remainingBytes, 4);
});

test('req06 version pair exposes the observed four-zero tail without interpreting it', () => {
  for (const [version, none, zero] of [['v21', 5, 0], ['v22', 0, 5]]) {
    const run = spawnSync(process.execPath, [script, sample(version)], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.summary.tailNone, none);
    assert.equal(report.summary.tailFourZeroBytes, zero);
    assert.equal(report.summary.tailOther, 0);
    if (zero) assert.ok(report.files[0].exceptions.every(note => note.remainingHexPrefix === '00000000'));
  }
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
