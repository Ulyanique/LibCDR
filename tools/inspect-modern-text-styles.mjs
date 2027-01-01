#!/usr/bin/env node
/** Bounded research inventory for simple modern txsm records, not a renderer.
 * Usage: node tools/inspect-modern-text-styles.mjs file.cdr [--probe-run-bit0]
 * Content and style associations are preliminary; unsupported cases stay visible.
 */
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdrDocument, collectIndirections, payloadOf, decodeTxsm } from '../js/src/index.js';

const MAX_STYLE = 1024 * 1024;
const MAX_CANDIDATE_CHARACTERS = 100000;
const MAX_CACHED_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_PROBE_FIELD = 4096;
const MAX_PROBE_STRING_CODEPOINTS = 128;
const MAX_KEY_SEGMENTS = 32;

/** Bounded UTF-8 interpretation of the opt-in field, not a semantic claim.
 * @param {Uint8Array} bytes
 */
export function probeOptionalString(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const points = Array.from(text);
    return { status: 'candidate', encoding: 'utf-8', textPrefix: points.slice(0, MAX_PROBE_STRING_CODEPOINTS).join(''),
      codePoints: points.length, truncated: points.length > MAX_PROBE_STRING_CODEPOINTS, containsNul: text.includes('\0') };
  } catch {
    return { status: 'unresolved', reason: 'invalid-utf8' };
  }
}

/** Conservative research candidate: ASCII single-byte units and UTF-16LE two-byte units only.
 * Other single-byte encodings, inconsistent lengths and invalid UTF-16 remain unresolved.
 * Descriptor widths refer to units, not necessarily Unicode code points or shaped glyphs.
 */
export function candidateText(widths, bytes) {
  let expected = 0;
  for (const width of widths) {
    if (width !== 1 && width !== 2) return { status: 'unresolved', reason: 'invalid width' };
    expected += width;
  }
  if (expected !== bytes.length) return { status: 'unresolved', reason: 'descriptor/text byte length mismatch' };
  const utf16 = new Uint8Array(widths.length * 2);
  let pos = 0;
  for (let i = 0; i < widths.length; i++) {
    if (widths[i] === 1 && bytes[pos] > 0x7f) return { status: 'unresolved', reason: 'unknown single-byte encoding' };
    utf16[i * 2] = bytes[pos++];
    if (widths[i] === 2) utf16[i * 2 + 1] = bytes[pos++];
  }
  try {
    return { status: 'candidate', text: new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(utf16) };
  } catch {
    return { status: 'unresolved', reason: 'invalid UTF-16' };
  }
}
/** Per-inspection LRU cache: never retain more than maxBytes, and never cache missing or oversized streams. */
export function boundedStreamReader(read, maxBytes = MAX_CACHED_STREAM_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('invalid stream cache limit');
  const cache = new Map();
  let cachedBytes = 0;
  return path => {
    const cached = cache.get(path);
    if (cached) { cache.delete(path); cache.set(path, cached); return cached; }
    const bytes = read(path);
    if (!bytes || !bytes.length || bytes.length > maxBytes) return bytes;
    while (cache.size >= 1024 || cachedBytes + bytes.length > maxBytes) {
      const oldest = cache.keys().next().value;
      const removed = cache.get(oldest);
      cache.delete(oldest);
      cachedBytes -= removed.length;
    }
    cache.set(path, bytes);
    cachedBytes += bytes.length;
    return bytes;
  };
}
function boundedReader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  function need(n) {
    if (!Number.isSafeInteger(n) || n < 0 || n > bytes.length - pos) throw new Error(`truncated or invalid record at ${pos}`);
  }
  return {
    u8() { need(1); return view.getUint8(pos++); },
    u16() { need(2); const n = view.getUint16(pos, true); pos += 2; return n; },
    u32() { need(4); const n = view.getUint32(pos, true); pos += 4; return n; },
    take(n) { need(n); const out = bytes.subarray(pos, pos + n); pos += n; return out; },
    skip(n) { need(n); pos += n; },
    get remaining() { return bytes.length - pos; },
    get position() { return pos; },
  };
}
function styleSummary(style) {
  const paragraph = style?.paragraph;
  const latin = style?.character?.latin;
  const character = style?.character;
  let fill = null;
  if (character && Object.hasOwn(character, 'fill')) {
    const raw = character.fill;
    const m = (raw?.type === '1' || raw?.type === 1) && typeof raw.primaryColor === 'string'
      ? /^RGB255,USER,(\d{1,3}),(\d{1,3}),(\d{1,3}),100(?:,|$)/i.exec(raw.primaryColor) : null;
    const channels = m?.slice(1).map(Number);
    fill = channels && channels.every(n => n <= 255)
      ? { status: 'rgb', color: '#' + channels.map(n => n.toString(16).padStart(2, '0')).join('') }
      : { status: 'unsupported', color: null };
  }
  const pick = (obj, key) => obj && Object.hasOwn(obj, key) && ['string', 'number', 'boolean'].includes(typeof obj[key]) ? obj[key] : null;
  return { hasParagraph: Boolean(paragraph && typeof paragraph === 'object' && !Array.isArray(paragraph)),
    justify: pick(paragraph, 'justify'), leftMargin: pick(paragraph, 'leftMargin'),
    firstLineIndent: pick(paragraph, 'firstLineIndent'), interLineSpacing: pick(paragraph, 'interLineSpacing'),
    font: pick(latin, 'font'), sizeRaw: pick(latin, 'size'), weight: pick(latin, 'weight'), italic: pick(latin, 'italic'), fill };
}

/** Inspect exactly one frame/paragraph and no text-on-path; rejects unknown layouts.
 * `probeRunBit0` tries a speculative length-prefixed field for flags2 bits 0
 * and 2 in CoreVersion 1700 only; this is not a verified format rule.
 * @param {Uint8Array} bytes
 * @param {number} coreVersion
 * @param {{probeRunBit0?: boolean}} [options]
 */
export function inspectModernTxsm(bytes, coreVersion, options = {}) {
  if (!Number.isInteger(coreVersion) || coreVersion < 1600 || coreVersion > 2600) throw new Error('known CoreVersion 1600–2600 required');
  const r = boundedReader(bytes);
  const frameFlag = r.u32();
  if (frameFlag !== 0 && frameFlag !== 1 && frameFlag !== 0xffffffff) throw new Error('unsupported frame flag');
  r.skip(37);
  if (r.u32() !== 1) throw new Error('not a single-frame story');
  const frameId = r.u32();
  r.skip(48);
  if (r.u32() !== 0) throw new Error('text-on-path or unknown path mode');
  r.skip(8);
  if (frameFlag === 0) {
    r.skip(16);
    const frameTextLength = r.u32();
    r.skip(frameTextLength * (coreVersion < 1700 ? 2 : 1));
  }
  if (r.u32() !== 1) throw new Error('not a single-paragraph story');
  const styleId = r.u32();
  r.skip(frameFlag ? 2 : 1);
  function readStyle() {
    const length = r.u32() * (coreVersion < 1700 ? 2 : 1);
    if (length > MAX_STYLE) throw new Error('style exceeds size limit');
    const raw = r.take(length);
    if (!raw.length) return { style: null, byteLength: 0 };
    const text = new TextDecoder(coreVersion < 1700 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(raw).replace(/\0+$/u, '');
    const style = JSON.parse(text);
    if (!style || typeof style !== 'object' || Array.isArray(style)) throw new Error('style JSON is not an object');
    return { style, byteLength: length };
  }
  const base = readStyle();
  const runCount = r.u32();
  if (runCount > 4096 || runCount > Math.floor(r.remaining / 6)) throw new Error('invalid run count');
  const runs = [];
  const speculativeFields = [];
  for (let i = 0; i < runCount; i++) {
    const declaredCharacters = r.u16(), flags1 = r.u16(), flags2 = r.u16();
    if (flags2 & 1) {
      if (!options.probeRunBit0 || coreVersion !== 1700 || !(flags2 & 4)) {
        throw new Error(`unsupported run flags2 bit 0 at run ${i}, offset ${r.position - 2}`);
      }
      const fieldOffset = r.position;
      const byteLength = r.u32();
      if (byteLength > MAX_PROBE_FIELD) throw new Error('speculative run field exceeds size limit');
      const data = r.take(byteLength);
      const hexPrefix = Array.from(data.subarray(0, 32), byte => byte.toString(16).padStart(2, '0')).join('');
      speculativeFields.push({ runIndex: i, flags1, flags2, fieldOffset, byteLength, hexPrefix, truncated: byteLength > 32,
        propertyCandidate: 'hotLink', stringCandidate: probeOptionalString(data) });
    }
    let encodingUnits = null;
    if (flags2 & 4) {
      encodingUnits = r.u32();
      if (encodingUnits > MAX_STYLE / 2) throw new Error('encoding field exceeds size limit');
      r.skip(encodingUnits * 2);
    }
    let override = null;
    if (flags1 || (flags2 & 4)) override = readStyle();
    runs.push({ key: i < 128 ? i * 2 : null, declaredCharacters, flags1, flags2, encodingUnits,
      overrideBytes: override?.byteLength ?? null, override: override?.style ? styleSummary(override.style) : null });
  }
  const characterCount = r.u32();
  if (characterCount > Math.floor(r.remaining / 8)) throw new Error('invalid character descriptor count');
  const usage = new Map();
  // The descriptor key occupies seven bits after the low bit is masked.
  // Keep only a bounded prefix of contiguous descriptor-key segments.
  const seenKeys = new Uint8Array(128);
  const keySegments = [];
  let previousKey = -1, keyTransitions = 0, keyDecreases = 0, keyReentries = 0, segmentCount = 0;
  const widths = characterCount <= MAX_CANDIDATE_CHARACTERS ? new Uint8Array(characterCount) : null;
  for (let i = 0; i < characterCount; i++) {
    const desc = r.u32(); r.skip(4);
    const key = (desc >>> 16) & 0xfe;
    if (key !== previousKey) {
      if (previousKey !== -1) {
        keyTransitions++;
        if (key < previousKey) keyDecreases++;
        if (seenKeys[key / 2]) keyReentries++;
      }
      seenKeys[key / 2] = 1;
      previousKey = key;
      segmentCount++;
      if (segmentCount <= MAX_KEY_SEGMENTS) keySegments.push({ key, startUnit: i, unitCount: 0 });
    }
    if (segmentCount <= MAX_KEY_SEGMENTS) keySegments[keySegments.length - 1].unitCount++;
    const entry = usage.get(key) ?? { key, describedCharacters: 0, twoByteCharacters: 0 };
    entry.describedCharacters++;
    if (desc & 1) entry.twoByteCharacters++;
    if (widths) widths[i] = (desc & 1) ? 2 : 1;
    usage.set(key, entry);
  }
  const textBytes = r.u32();
  const rawText = r.take(textBytes);
  const descriptorText = widths ? candidateText(widths, rawText)
    : { status: 'unresolved', reason: 'candidate character limit exceeded' };
  if (r.u8() !== 0) throw new Error('missing text terminator');
  const unmatchedStyleIndices = [...usage.keys()].filter(key => key / 2 >= runCount).sort((a, b) => a - b);
  const remainingBytes = r.remaining;
  const remainingPrefix = r.take(Math.min(remainingBytes, 32));
  const remainingHexPrefix = Array.from(remainingPrefix, byte => byte.toString(16).padStart(2, '0')).join('');
  return { frameFlag, frameId, styleId, baseStyleBytes: base.byteLength,
    baseStyle: base.style ? styleSummary(base.style) : null, runCount, runs,
    characterCount, usage: [...usage.values()].sort((a, b) => a.key - b.key), unmatchedStyleIndices,
    keyOrder: !characterCount ? 'empty' : keyReentries ? 'repeated' : keyDecreases ? 'nonmonotonic' : 'ascending',
    keyTransitions, keyDecreases, keyReentries, segmentCount, keySegments, keySegmentsTruncated: segmentCount > keySegments.length,
    textBytes, lastDescriptorWidth: widths?.length ? widths[widths.length - 1] : null,
    textEndsWithZero: rawText.length ? rawText[rawText.length - 1] === 0 : null,
    descriptorText, speculativeFields, remainingBytes, remainingHexPrefix, remainingTruncated: remainingBytes > remainingPrefix.length };
}

/** @param {CdrDocument} doc @param {{probeRunBit0?: boolean}} [options] */
export function inspectModernDocument(doc, options = {}) {
  const version = doc.version?.coreVersion ?? null;
  if (version === null || version < 1600 || version > 2600) throw new Error('known CoreVersion 1600–2600 required');
  const riff = doc.rootRiff;
  if (!riff) throw new Error('document RIFF unavailable');
  const entries = doc.archive.inlinePayloads ? [] : collectIndirections(riff.root, riff.bytes, doc.archive.dataFileList);
  const index = new Map(entries.map(entry => [entry.chunk.offset, entry]));
  // A dataFile can contain hundreds of stories. Avoid re-inflating it for every
  // chunk, while bounding retained bytes and leaving oversized streams uncached.
  const readStream = boundedStreamReader(path => doc.archive.streamByPath(path));
  const stories = [];
  for (const chunk of riff.root.walk()) {
    if (chunk.name !== 'txsm' || chunk.isList) continue;
    const entry = index.get(chunk.offset);
    const bytes = entry ? payloadOf(entry, readStream)
      : riff.bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength);
    const source = { chunkOffset: chunk.offset, stream: entry?.target.path ?? null,
      payloadOffset: entry?.record.offset ?? chunk.dataOffset, payloadSize: entry?.record.size ?? chunk.dataLength };
    try {
      if (chunk.truncated || !bytes) throw new Error('truncated or unavailable payload');
      const parsed = inspectModernTxsm(bytes, version, options);
      const decodedText = decodeTxsm(bytes).text;
      if (parsed.speculativeFields.length) {
        stories.push({ ...source, status: /** @type {const} */ ('probed'), decodedText, ...parsed });
      } else {
        stories.push({ ...source, status: /** @type {const} */ ('inspected'), decodedText, ...parsed });
      }
    } catch (error) {
      stories.push({ ...source, status: /** @type {const} */ ('unresolved'), reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { coreVersion: version, stories, limitations: [
    'Single frame, single paragraph, no text-on-path; unsupported stories are unresolved',
    'Optional run bit 0 field, hotLink property association and UTF-8 interpretation are limited research candidates; such stories are marked probed, not inspected',
    'A hotLink candidate is not a validated destination and is never activated as an SVG hyperlink',
    'UTF-8 candidate reports raw decoded bytes including NUL, not necessarily the behavior of Corel string APIs',
    'Other run flag bits are recorded but not individually interpreted; inspected does not prove their semantics or absence of extra fields',
    'Descriptor key segments are a bounded prefix in descriptor units, not Unicode code points, glyphs, resolved styles or visual layout',
    'Style records are observations, not resolved inheritance, object ownership or visual layout',
    'Decoded text uses existing heuristics; descriptorText is an unverified ASCII/UTF-16 candidate, not a verified text shaper',
    'No candidate is applied to the model, diagnostics or SVG' ] };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2 || (args.length === 2 && args[1] !== '--probe-run-bit0') || args[0].startsWith('--')) {
    throw new Error('Usage: inspect-modern-text-styles.mjs file.cdr [--probe-run-bit0]');
  }
  const path = args[0], probeRunBit0 = args.length === 2, limit = 128 * 1024 * 1024;
  if (statSync(path).size > limit) throw new Error('input exceeds 128 MiB');
  const bytes = readFileSync(path);
  if (bytes.length > limit) throw new Error('input exceeds 128 MiB');
  const doc = CdrDocument.open(bytes, { verifyZipCrc: true, maxZipEntryBytes: limit, maxZipTotalBytes: 2 * limit,
    maxZipEntries: 10000, maxCpngFrameBytes: limit, maxCpngTotalBytes: 2 * limit, maxBitmapPixels: 16 * 1024 * 1024 });
  console.log(JSON.stringify({ file: path, sha256: createHash('sha256').update(bytes).digest('hex'),
    zipIntegrity: doc.archive.zip ? 'verified' : 'not-applicable', probeRunBit0, ...inspectModernDocument(doc, { probeRunBit0 }) }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
