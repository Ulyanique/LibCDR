#!/usr/bin/env node
/** Bounded, read-only corpus survey of the experimental modern txsm inventory.
 * Usage: node tools/audit-modern-text-stories.mjs [file-or-directory] [--probe-run-bit0] [--timeout-ms=N]
 * Each input runs in a separate process; errors, timeouts and unknown versions remain visible.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const INSPECTOR = fileURLToPath(new URL('./inspect-modern-text-styles.mjs', import.meta.url));
const MAX_INPUT = 128 * 1024 * 1024, MAX_OUTPUT = 32 * 1024 * 1024;
const REASON_LIMIT = 2048;

/** Classify descriptor unit widths, not Unicode characters, glyphs or encodings. */
export function classifyWidths(story) {
  if (!Number.isSafeInteger(story?.characterCount) || story.characterCount < 0 || !Array.isArray(story.usage)) return 'unknown';
  let total = 0, wide = 0;
  for (const entry of story.usage) {
    const n = entry?.describedCharacters, w = entry?.twoByteCharacters;
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(w) || n < 0 || w < 0 || w > n) return 'unknown';
    total += n; wide += w;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(wide)) return 'unknown';
  }
  if (total !== story.characterCount) return 'unknown';
  if (!total) return 'empty';
  if (!wide) return 'singleByte';
  if (wide === total) return 'twoByte';
  return 'mixed';
}

/** Compare per-key run declarations with descriptor counts, without inferring semantics or order. */
export function classifyRunCounts(story) {
  if (!Number.isSafeInteger(story?.characterCount) || story.characterCount < 0 ||
      !Number.isSafeInteger(story.runCount) || story.runCount < 0 || story.runCount > 128 ||
      !Array.isArray(story.runs) || story.runs.length !== story.runCount || !Array.isArray(story.usage)) return 'unknown';
  const usage = new Map();
  let total = 0;
  for (const item of story.usage) {
    if (!Number.isInteger(item?.key) || item.key < 0 || item.key >= story.runCount * 2 || item.key % 2 || usage.has(item.key) ||
        !Number.isSafeInteger(item.describedCharacters) || item.describedCharacters < 0) return 'unknown';
    usage.set(item.key, item.describedCharacters);
    total += item.describedCharacters;
    if (!Number.isSafeInteger(total)) return 'unknown';
  }
  if (total !== story.characterCount) return 'unknown';
  let exact = true, firstPlusOne = story.runCount > 0;
  for (let i = 0; i < story.runs.length; i++) {
    const run = story.runs[i];
    if (run?.key !== i * 2 || !Number.isInteger(run.declaredCharacters) || run.declaredCharacters < 0 || run.declaredCharacters > 0xffff) return 'unknown';
    const count = usage.get(run.key) ?? 0;
    if (run.declaredCharacters !== count) exact = false;
    if (run.declaredCharacters !== count + (i === 0 ? 1 : 0)) firstPlusOne = false;
  }
  if (exact) return 'exact';
  if (firstPlusOne) return 'firstPlusOne';
  return 'other';
}

/** Validate bounded descriptor-key order metadata without reconstructing the descriptor sequence. */
export function classifyKeyOrder(story) {
  const n = story?.characterCount, t = story?.keyTransitions, d = story?.keyDecreases, r = story?.keyReentries;
  if (![n, t, d, r].every(Number.isSafeInteger) || n < 0 || t < 0 || t > Math.max(0, n - 1) ||
      d < 0 || d > t || r < 0 || r > t || (r > 0 && d === 0)) return 'unknown';
  const expected = n === 0 ? 'empty' : r > 0 ? 'repeated' : d > 0 ? 'nonmonotonic' : 'ascending';
  return story.keyOrder === expected ? expected : 'unknown';
}

/** Summarise only inspected stories. Probed stories and unresolved ones are not folded into evidence counts. */
export function summarizeStories(inventory) {
  if (!Array.isArray(inventory?.stories)) throw new Error('invalid story inventory');
  const counts = { stories: inventory.stories.length, inspected: 0, unresolved: 0, probed: 0,
    candidates: 0, candidateUnresolved: 0, heuristicMissing: 0, equal: 0, different: 0,
    multipleRuns: 0, twoByteUnits: 0, unmatchedKeys: 0, trailingBytes: 0,
    widthSingleByte: 0, widthTwoByte: 0, widthMixed: 0, widthEmpty: 0, widthUnknown: 0, differentMixedWidth: 0,
    tailNone: 0, tailFourZeroBytes: 0, tailOther: 0, tailUnknown: 0,
    textOverHeuristicWindow: 0, textByteLengthUnknown: 0,
    textEndsWithZero: 0, textEndsWithZeroDifferent: 0,
    runFlags1Nonzero: 0, runFlags2OtherBits: 0, runFlagsUnknown: 0,
    runCountExact: 0, runCountFirstPlusOne: 0, runCountOther: 0, runCountUnknown: 0,
    keyOrderAscending: 0, keyOrderNonmonotonic: 0, keyOrderRepeated: 0, keyOrderEmpty: 0, keyOrderUnknown: 0,
    candidateLeadingBreak: 0, candidateTrailingBreak: 0, candidateCRLF: 0, candidateEmpty: 0, candidateTextUnknown: 0 };
  /** @type {Array<Record<string, any>>} */
  const exceptions = [];
  for (const story of inventory.stories) {
    // chunkOffset addresses the RIFF tree; payloadOffset addresses the stream (or inline RIFF).
    const source = { chunkOffset: story?.chunkOffset ?? null, stream: story?.stream ?? null,
      payloadOffset: story?.payloadOffset ?? null, payloadSize: story?.payloadSize ?? null };
    if (story?.status === 'unresolved') {
      counts.unresolved++;
      exceptions.push({ ...source, status: 'unresolved', reason: story.reason ?? 'unknown' });
      continue;
    }
    if (story?.status === 'probed') {
      counts.probed++;
      // Retain structural observations without folding a speculative parse into evidence counts or copying its text.
      const candidate = story.descriptorText;
      const validCandidate = candidate?.status === 'candidate' && typeof candidate.text === 'string';
      const heuristicComparison = validCandidate && typeof story.decodedText === 'string'
        ? (candidate.text === story.decodedText ? 'equal' : 'different') : 'unavailable';
      const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
      const unmatched = Array.isArray(story.unmatchedStyleIndices) ? story.unmatchedStyleIndices : null;
      exceptions.push({ ...source, status: 'probed', speculativeFields: story.speculativeFields ?? [],
        probeObservation: { runCount: nonnegative(story.runCount), descriptorUnits: nonnegative(story.characterCount),
          textBytes: nonnegative(story.textBytes), candidateStatus: validCandidate ? 'candidate' : 'unresolved',
          heuristicComparison, unmatchedKeyCount: unmatched?.length ?? null, remainingBytes: nonnegative(story.remainingBytes) } });
      continue;
    }
    if (story?.status !== 'inspected') throw new Error('unknown story status');
    counts.inspected++;
    const widthKind = classifyWidths(story);
    const widthKey = { singleByte: 'widthSingleByte', twoByte: 'widthTwoByte', mixed: 'widthMixed', empty: 'widthEmpty', unknown: 'widthUnknown' }[widthKind];
    counts[widthKey]++;
    const runCountRelation = classifyRunCounts(story);
    counts[{ exact: 'runCountExact', firstPlusOne: 'runCountFirstPlusOne', other: 'runCountOther', unknown: 'runCountUnknown' }[runCountRelation]]++;
    const keyOrder = classifyKeyOrder(story);
    counts[{ ascending: 'keyOrderAscending', nonmonotonic: 'keyOrderNonmonotonic', repeated: 'keyOrderRepeated', empty: 'keyOrderEmpty', unknown: 'keyOrderUnknown' }[keyOrder]]++;
    // This is a byte-pattern inventory, not an interpretation of the tail.
    if (!Number.isSafeInteger(story.remainingBytes) || story.remainingBytes < 0 ||
        typeof story.remainingHexPrefix !== 'string') counts.tailUnknown++;
    else if (story.remainingBytes === 0 && story.remainingHexPrefix === '') counts.tailNone++;
    else if (story.remainingBytes === 4 && story.remainingHexPrefix === '00000000') counts.tailFourZeroBytes++;
    else counts.tailOther++;
    if (story.runCount > 1) counts.multipleRuns++;
    const validRuns = Number.isSafeInteger(story.runCount) && story.runCount >= 0 && Array.isArray(story.runs) &&
      story.runs.length === story.runCount && story.runs.every(run =>
        Number.isInteger(run?.flags1) && run.flags1 >= 0 && run.flags1 <= 0xffff &&
        Number.isInteger(run?.flags2) && run.flags2 >= 0 && run.flags2 <= 0xffff);
    if (!validRuns) counts.runFlagsUnknown++;
    else {
      if (story.runs.some(run => run.flags1 !== 0)) counts.runFlags1Nonzero++;
      if (story.runs.some(run => (run.flags2 & 0xfffb) !== 0)) counts.runFlags2OtherBits++;
    }
    if (story.usage?.some(entry => entry.twoByteCharacters > 0)) counts.twoByteUnits++;
    if (story.unmatchedStyleIndices?.length) counts.unmatchedKeys++;
    if (story.remainingBytes > 0) counts.trailingBytes++;
    const validTextBytes = Number.isSafeInteger(story.textBytes) && story.textBytes >= 0;
    const overHeuristicWindow = validTextBytes && story.textBytes > 4092;
    if (!validTextBytes) counts.textByteLengthUnknown++;
    else if (overHeuristicWindow) counts.textOverHeuristicWindow++;
    if (story.textEndsWithZero === true) counts.textEndsWithZero++;
    const candidate = story.descriptorText;
    const validCandidate = candidate?.status === 'candidate' && typeof candidate.text === 'string';
    const leadingBreak = validCandidate && /^[\r\n]/.test(candidate.text);
    const trailingBreak = validCandidate && /[\r\n]$/.test(candidate.text);
    const hasCRLF = validCandidate && candidate.text.includes('\r\n');
    const emptyCandidate = validCandidate && !candidate.text.length;
    if (!validCandidate) counts.candidateTextUnknown++;
    else {
      if (emptyCandidate) counts.candidateEmpty++;
      if (leadingBreak) counts.candidateLeadingBreak++;
      if (trailingBreak) counts.candidateTrailingBreak++;
      if (hasCRLF) counts.candidateCRLF++;
    }
    let comparison;
    if (!validCandidate) {
      counts.candidateUnresolved++; comparison = 'candidate-unresolved';
    } else {
      counts.candidates++;
      if (typeof story.decodedText !== 'string') { counts.heuristicMissing++; comparison = 'heuristic-missing'; }
      else if (candidate.text === story.decodedText) { counts.equal++; comparison = 'equal'; }
      else {
        counts.different++; comparison = 'different';
        if (widthKind === 'mixed') counts.differentMixedWidth++;
        if (story.textEndsWithZero === true) counts.textEndsWithZeroDifferent++;
      }
    }
    if (comparison !== 'equal' || story.unmatchedStyleIndices?.length || story.remainingBytes > 0 || overHeuristicWindow || !validTextBytes || !validRuns || runCountRelation === 'other' || runCountRelation === 'unknown' || keyOrder === 'repeated' || keyOrder === 'nonmonotonic' || keyOrder === 'unknown' || story.textEndsWithZero === true || leadingBreak || trailingBreak || hasCRLF || emptyCandidate) {
      exceptions.push({ ...source, status: 'inspected-note', comparison, widthKind,
        candidateLeadingBreak: leadingBreak, candidateTrailingBreak: trailingBreak, candidateCRLF: hasCRLF, candidateEmpty: emptyCandidate,
        runFlagsAvailable: validRuns, runCountRelation, keyOrder,
        keyTransitions: story.keyTransitions ?? null, keyDecreases: story.keyDecreases ?? null, keyReentries: story.keyReentries ?? null,
        textBytes: validTextBytes ? story.textBytes : null, overHeuristicWindow,
        lastDescriptorWidth: story.lastDescriptorWidth ?? null, textEndsWithZero: story.textEndsWithZero ?? null,
        candidateReason: comparison === 'candidate-unresolved' ? (candidate?.reason ?? 'unknown') : null,
        unmatchedStyleIndices: story.unmatchedStyleIndices ?? [], remainingBytes: story.remainingBytes ?? null,
        remainingHexPrefix: story.remainingHexPrefix ?? null, remainingTruncated: story.remainingTruncated ?? null });
    }
  }
  return { counts, exceptions };
}

function collectFiles(path) {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return [];
  if (info.isFile()) return /\.cdr$/i.test(path) ? [path] : [];
  if (!info.isDirectory()) return [];
  return readdirSync(path, { withFileTypes: true }).filter(e => e.isFile() || e.isDirectory())
    .flatMap(e => collectFiles(join(path, e.name))).sort();
}
function main() {
  const args = process.argv.slice(2);
  const flags = args.filter(arg => arg.startsWith('--'));
  const paths = args.filter(arg => !arg.startsWith('--'));
  const timeoutFlags = flags.filter(arg => arg.startsWith('--timeout-ms='));
  if (paths.length > 1 || flags.some(arg => arg !== '--probe-run-bit0' && !/^--timeout-ms=\d+$/.test(arg)) ||
      flags.filter(arg => arg === '--probe-run-bit0').length > 1 || timeoutFlags.length > 1) {
    throw new Error('Usage: audit-modern-text-stories.mjs [file-or-directory] [--probe-run-bit0] [--timeout-ms=N]');
  }
  const timeoutMs = timeoutFlags.length ? Number(timeoutFlags[0].slice('--timeout-ms='.length)) : 30000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('timeout must be 1–120000 ms');
  const probe = flags.includes('--probe-run-bit0'), root = resolve(paths[0] ?? 'samples'), files = collectFiles(root);
  if (!files.length) throw new Error('no CDR inputs');
  const summary = { files: files.length, inspectedFiles: 0, versionUninspected: 0, errors: 0, timeouts: 0,
    stories: 0, inspected: 0, unresolved: 0, probed: 0, candidates: 0, candidateUnresolved: 0,
    heuristicMissing: 0, equal: 0, different: 0, multipleRuns: 0, twoByteUnits: 0, unmatchedKeys: 0, trailingBytes: 0,
    widthSingleByte: 0, widthTwoByte: 0, widthMixed: 0, widthEmpty: 0, widthUnknown: 0, differentMixedWidth: 0,
    tailNone: 0, tailFourZeroBytes: 0, tailOther: 0, tailUnknown: 0,
    textOverHeuristicWindow: 0, textByteLengthUnknown: 0,
    textEndsWithZero: 0, textEndsWithZeroDifferent: 0,
    runFlags1Nonzero: 0, runFlags2OtherBits: 0, runFlagsUnknown: 0,
    runCountExact: 0, runCountFirstPlusOne: 0, runCountOther: 0, runCountUnknown: 0,
    keyOrderAscending: 0, keyOrderNonmonotonic: 0, keyOrderRepeated: 0, keyOrderEmpty: 0, keyOrderUnknown: 0,
    candidateLeadingBreak: 0, candidateTrailingBreak: 0, candidateCRLF: 0, candidateEmpty: 0, candidateTextUnknown: 0 };
  const results = [];
  for (const path of files) {
    const file = relative(root, path) || basename(path);
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INPUT) throw new Error('not a regular file or input exceeds 128 MiB');
      const result = spawnSync(process.execPath, ['--max-old-space-size=768', INSPECTOR, path, ...(probe ? ['--probe-run-bit0'] : [])],
        { encoding: 'utf8', timeout: timeoutMs, maxBuffer: MAX_OUTPUT, env: process.env });
      if (/** @type {NodeJS.ErrnoException|undefined} */ (result.error)?.code === 'ETIMEDOUT') {
        summary.timeouts++;
        results.push({ file, status: 'timeout', error: `inspector exceeded ${timeoutMs} ms` });
        continue;
      }
      if (result.error || result.status !== 0) {
        const message = (result.error?.message ?? result.stderr?.trim() ?? '').slice(0, REASON_LIMIT);
        if (!result.error && result.status !== null && message === 'known CoreVersion 1600–2600 required') {
          summary.versionUninspected++;
          results.push({ file, status: 'version-uninspected', reason: message });
        } else {
          summary.errors++;
          results.push({ file, status: 'error', exitCode: result.status, signal: result.signal, error: message || 'inspector failed' });
        }
        continue;
      }
      const inventory = JSON.parse(result.stdout), { counts, exceptions } = summarizeStories(inventory);
      summary.inspectedFiles++;
      for (const key of Object.keys(counts)) summary[key] += counts[key];
      results.push({ file, status: 'inspected', sha256: inventory.sha256, zipIntegrity: inventory.zipIntegrity,
        coreVersion: inventory.coreVersion, counts, exceptions });
    } catch (error) {
      summary.errors++;
      results.push({ file, status: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  }
  console.log(JSON.stringify({ probeRunBit0: probe, timeoutMs, summary, files: results, limitations: [
    'Version-uninspected files are not evidence of a complete or valid document',
    'Only single-frame, single-paragraph, no-path stories are inspected; exceptions are retained',
    'Probed stories use an unverified hypothesis; their structural observations are not proof and are excluded from candidate and match totals',
    'Width categories count descriptor units, not Unicode characters, glyphs or encodings',
    'Tail categories describe bytes after the text terminator, not their meaning; exception prefixes may contain file data',
    'Text bytes over 4092 exceed the production structured-tail heuristic window; shorter stories may still fail decoding',
    'A zero last text byte can be part of a code unit; it does not by itself establish an error or encoding',
    'Run flag counts are per story and overlapping; bits other than flags2 bit 2 are not individually interpreted or proven safe',
    'Run count relationships are observational per-key totals, not proof of declaration semantics, contiguous runs or visual styles',
    'Descriptor-key order describes numeric transitions, not Unicode offsets, style inheritance or visual layout',
    'Candidate line-break counts are overlapping raw-string observations, not proof of visual line layout or correctness',
    'Matching strings do not prove Corel output, object ownership, typography or layout',
    'Input and output limits plus timeouts are not a security sandbox' ] }, null, 2));
  if (summary.errors || summary.timeouts) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
