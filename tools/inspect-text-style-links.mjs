#!/usr/bin/env node
/** Research inventory for X7 (CoreVersion 1500) style links. Not a renderer.
 * node tools/inspect-text-style-links.mjs path/to/file.cdr
 * Only bounded, explicitly recognised layouts are interpreted; text-run
 * overrides, inheritance and other versions are deliberately not resolved.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdrDocument, decodeTxsm } from '../js/src/index.js';

function reader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const need = (n) => {
    if (!Number.isSafeInteger(n) || n < 0 || n > bytes.length - pos) throw new Error(`truncated or invalid record at ${pos}`);
  };
  return {
    u32() { need(4); const n = view.getUint32(pos, true); pos += 4; return n; },
    u8() { need(1); const n = view.getUint8(pos); pos += 1; return n; },
    u16() { need(2); const n = view.getUint16(pos, true); pos += 2; return n; },
    skip(n) { need(n); pos += n; },
    hexPrefix(n, max = 64) {
      need(n);
      const prefixHex = Array.from(bytes.subarray(pos, pos + Math.min(n, max)), (b) => b.toString(16).padStart(2, '0')).join('');
      pos += n;
      return { byteLength: n, prefixHex, truncated: n > max };
    },
    get pos() { return pos; },
    get remaining() { return bytes.length - pos; },
  };
}

/** Inspect one inline X7 `LIST stlt` payload, including the form word. */
export function inspectStyleTable15(bytes) {
  const r = reader(bytes);
  if (r.u32() !== 0x746c7473) throw new Error('missing stlt form word');
  const styleCount = r.u32();
  if (styleCount > 4096) throw new Error('too many styles');
  const count = (width) => {
    const n = r.u32();
    if (n > 4096 || n > Math.floor(r.remaining / width)) throw new Error('invalid record count');
    return n;
  };
  const skipTable = (width) => r.skip(count(width) * width);
  skipTable(60); // fill records
  skipTable(12); // outline records
  const fonts = [];
  for (let i = 0, n = count(60); i < n; i++) {
    const id = r.u32(); r.skip(20);
    const fontId = r.u16(); const encoding = r.u16(); r.skip(8);
    const sizeRaw = r.u32(); r.skip(8);
    const flags = r.u32(); r.skip(8);
    fonts.push({ id, fontId, encoding, sizeRaw, flags });
  }
  skipTable(12); // alignment
  skipTable(52); // spacing
  skipTable(152); // set5
  skipTable(784); // tabs
  for (let i = 0, n = count(60); i < n; i++) {
    r.skip(44);
    const extended = r.u32();
    r.skip(extended ? 68 : 12);
  }
  skipTable(28); // indents
  skipTable(36); // hyphenation
  skipTable(28); // drop caps
  skipTable(12); // set11
  const styles = [];
  for (let i = 0; i < styleCount; i++) {
    const kind = r.u32();
    if (kind < 1 || kind > 3) throw new Error(`unsupported style record kind ${kind}`);
    const id = r.u32(); const parent = r.u32(); r.skip(8);
    const nameUnits = r.u32();
    if (nameUnits > Math.floor(r.remaining / 2)) throw new Error('invalid style name length');
    r.skip(nameUnits * 2);
    const fillRecord = r.u32(); const outlineRecord = r.u32();
    let fontRecord = null;
    if (kind > 1) { fontRecord = r.u32(); r.skip(16); }
    if (kind > 2) r.skip(20);
    styles.push({ id, kind, parent, fillRecord, outlineRecord, fontRecord });
  }
  return { fonts, styles, remainingBytes: r.remaining };
}

/** Inspect a single-frame, single-paragraph X7 txsm, including run flags.
 * Unknown flag layouts are rejected rather than guessed. */
export function inspectTextHeader15(bytes) {
  const r = reader(bytes);
  const frameFlag = r.u32();
  // X7 samples use 0 for a frame and either 1 or all bits set for artistic text.
  if (frameFlag !== 0 && frameFlag !== 1 && frameFlag !== 0xffffffff) throw new Error('unsupported frame flag');
  r.skip(33);
  if (r.u32() !== 1) throw new Error('not a single-frame story');
  const frameId = r.u32(); r.skip(48);
  if (r.u32() !== 0) throw new Error('text-on-path layout not inspected');
  r.skip(8);
  r.skip(frameFlag ? 4 : 40);
  if (r.u32() !== 1) throw new Error('not a single-paragraph story');
  const styleId = r.u32();
  r.skip(frameFlag ? 2 : 1);
  const runCount = r.u32();
  if (runCount > Math.floor(r.remaining / 4) || runCount > 4096) throw new Error('invalid text-run count');
  const runs = [];
  for (let i = 0; i < runCount; i++) {
    const characters = r.u16();
    const flags = r.u8();
    const flags2 = r.u8();
    if (flags2 & ~0x28) throw new Error(`unsupported secondary text-run flags 0x${flags2.toString(16)}`);
    const fontId = flags & 1 ? r.u16() : null;
    const encoding = flags & 1 ? r.u16() : null;
    const styleFlags = flags & 2 ? r.u32() : null;
    const sizeRaw = flags & 4 ? r.u32() : null;
    if (flags & 8) r.skip(4); // rotation
    if (flags & 16) r.skip(4); // x offset
    if (flags & 32) r.skip(4); // y offset
    if (flags & 64) r.skip(52); // fill id + metadata
    if (flags & 128) r.skip(4); // outline id
    let encodingField = null;
    let unknownField = null;
    if (flags2 & 8) {
      const units = r.u32();
      encodingField = { units, ...r.hexPrefix(units * 2) };
    }
    if (flags2 & 32) {
      const marker = r.u8();
      // libcdr interprets the nonzero branch as a 4-byte fill ID and 48
      // additional bytes. Keep bytes, without asserting their semantics.
      const tail = marker ? r.hexPrefix(51) : null;
      unknownField = { marker, tail };
    }
    runs.push({ characters, flags, flags2, fontId, encoding, styleFlags, sizeRaw, encodingField, unknownField });
  }
  const characterCount = r.u32();
  if (characterCount > Math.floor(r.remaining / 8)) throw new Error('invalid character count');
  // libcdr maps runs to even keys (2*i); the descriptor's low bit is
  // character width, not part of that key. Counts below describe the raw
  // descriptor table, before any handling of line breaks or fitted text.
  const usage = new Map();
  let twoByteCharacters = 0;
  for (let i = 0; i < characterCount; i++) {
    const descriptor = r.u32(); r.skip(4);
    const key = (descriptor >>> 16) & 0xfe;
    const counts = usage.get(key) ?? { describedCharacters: 0, twoByteCharacters: 0 };
    counts.describedCharacters++;
    if (descriptor & 1) { counts.twoByteCharacters++; twoByteCharacters++; }
    usage.set(key, counts);
  }
  const styleIndices = [...usage.keys()].sort((a, b) => a - b);
  const runUsage = runs.map((run, index) => {
    // The character descriptor carries only an 8-bit even key.
    const addressable = index < 128;
    const counts = addressable ? usage.get(index * 2) : undefined;
    return { runIndex: index, key: addressable ? index * 2 : null,
      declaredCharacters: run.characters, describedCharacters: counts?.describedCharacters ?? 0,
      twoByteCharacters: counts?.twoByteCharacters ?? 0 };
  });
  const unmatchedStyleIndices = styleIndices.filter((key) => key / 2 >= runCount);
  const unmatchedUsage = unmatchedStyleIndices.map((key) => ({ key, ...usage.get(key) }));
  const textBytes = r.u32();
  r.skip(textBytes);
  if (r.u8() !== 0) throw new Error('missing text terminator');
  return { frameId, styleId, runCount, runs, characterCount, styleIndices, runUsage, unmatchedStyleIndices, unmatchedUsage, twoByteCharacters, textBytes, remainingBytes: r.remaining };
}

/**
 * Correlate a deliberately narrow single-run subset for research, not rendering.
 * Duplicate IDs, inheritance, overrides and unparsed records remain unresolved.
 * @param {any[]} tables
 * @param {any[]} stories
 */
export function correlateTextStyles15(tables, stories) {
  const result = (story, reason) => ({ offset: story.offset, status: 'unresolved', reason });
  if (tables.length !== 1 || tables[0].error || tables[0].remainingBytes !== 0) {
    return stories.map((story) => result(story, 'table-missing-ambiguous-or-incomplete'));
  }
  const table = tables[0];
  const unique = (entries) => {
    const map = new Map();
    for (const entry of entries) {
      if (!entry.id || map.has(entry.id)) return null;
      map.set(entry.id, entry);
    }
    return map;
  };
  const styles = unique(table.styles);
  const fonts = unique(table.fonts);
  if (!styles || !fonts) return stories.map((story) => result(story, 'duplicate-or-zero-id'));
  return stories.map((story) => {
    if (story.error) return result(story, 'unsupported-story');
    if (typeof story.text !== 'string' || !story.text || story.remainingBytes !== 0 || story.runCount !== 1 || story.characterCount === 0 ||
        story.styleIndices.length !== 1 || story.styleIndices[0] !== 0 ||
        story.textBytes !== story.characterCount + story.twoByteCharacters) {
      return result(story, 'unsupported-runs-or-character-layout');
    }
    const run = story.runs[0];
    if (!run || run.flags !== 0 || (run.flags2 & ~8) !== 0) return result(story, 'run-override');
    const style = styles.get(story.styleId);
    if (!style) return result(story, 'style-not-found');
    if (style.parent !== 0) return result(story, 'inheritance-not-inspected');
    const font = fonts.get(style.fontRecord);
    if (!font) return result(story, 'font-record-not-found');
    if (font.sizeRaw < 3000 || font.sizeRaw > 1200000) return result(story, 'font-size-out-of-range');
    return { offset: story.offset, status: 'candidate', styleId: story.styleId,
      fontRecord: font.id, sizeRaw: font.sizeRaw, flags: font.flags };
  });
}

const MAX_STYLE_ANCESTORS = 256;

/**
 * Trace parent references only: no values are inherited or applied to text.
 * Every traversed ID must be unique, present and acyclic. The depth bound also
 * protects this research tool from pathological or hostile style graphs.
 * @param {any[]} tables
 * @param {any[]} stories
 */
export function traceTextStyleParents15(tables, stories) {
  const failAll = (reason) => stories.map((story) => ({ offset: story.offset, status: 'unresolved', reason, chain: [] }));
  if (tables.length !== 1 || tables[0].error || tables[0].remainingBytes !== 0) {
    return failAll('table-missing-ambiguous-or-incomplete');
  }
  const styles = new Map();
  const fontIds = new Set();
  for (const style of tables[0].styles) {
    if (!style.id || styles.has(style.id)) return failAll('duplicate-or-zero-style-id');
    styles.set(style.id, style);
  }
  for (const font of tables[0].fonts) {
    if (!font.id || fontIds.has(font.id)) return failAll('duplicate-or-zero-font-id');
    fontIds.add(font.id);
  }
  return stories.map((story) => {
    const chain = [];
    const seen = new Set();
    const unresolved = (reason) => ({ offset: story.offset, status: 'unresolved', reason, chain });
    if (story.error || !story.styleId) return unresolved('missing-story-style-id');
    let id = story.styleId;
    while (id) {
      if (seen.has(id)) return unresolved('parent-cycle');
      if (chain.length >= MAX_STYLE_ANCESTORS) return unresolved('parent-depth-limit');
      const style = styles.get(id);
      if (!style) return unresolved(chain.length ? 'parent-not-found' : 'style-not-found');
      seen.add(id);
      chain.push({ id: style.id, parent: style.parent, fontRecord: style.fontRecord,
        fontPresent: style.fontRecord ? fontIds.has(style.fontRecord) : null });
      id = style.parent;
    }
    return { offset: story.offset, status: 'root-reached', chain };
  });
}

/** Produce raw and provisional links only; matching IDs do not prove rendering. */
export function inspectDocument(doc) {
  if (doc.version?.coreVersion !== 1500 || doc.archive.layout !== 'legacy-x7' || !doc.rootRiff) {
    throw new Error('only inline X7 (CoreVersion 1500) is supported');
  }
  const riff = doc.rootRiff;
  const tables = [];
  const stories = [];
  for (const chunk of riff.root.walk()) {
    if (chunk.isList && chunk.form === 'stlt') {
      const bytes = riff.bytes.subarray(chunk.dataOffset, chunk.dataOffset + 4 + chunk.dataLength);
      try {
        if (chunk.truncated) throw new Error('truncated stlt container');
        tables.push({ offset: chunk.offset, ...inspectStyleTable15(bytes) });
      }
      catch (error) { tables.push({ offset: chunk.offset, error: error instanceof Error ? error.message : String(error) }); }
    }
    if (!chunk.isList && chunk.name === 'txsm') {
      const bytes = riff.bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength);
      try {
        if (chunk.truncated) throw new Error('truncated txsm chunk');
        const header = inspectTextHeader15(bytes);
        stories.push({ offset: chunk.offset, text: decodeTxsm(bytes).text, ...header });
      } catch (error) { stories.push({ offset: chunk.offset, error: error instanceof Error ? error.message : String(error) }); }
    }
  }
  return { coreVersion: doc.version.coreVersion, tables, stories,
    candidates: correlateTextStyles15(tables, stories),
    ancestry: traceTextStyleParents15(tables, stories),
    limitations: ['Candidates and parent chains are not applied to rendering and do not prove visual correctness',
      'No inference across multiple or incomplete tables, duplicate IDs, inheritance, or text-run overrides'] };
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Usage: inspect-text-style-links.mjs file.cdr');
  const doc = CdrDocument.open(new Uint8Array(await readFile(process.argv[2])));
  console.log(JSON.stringify(inspectDocument(doc), null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
