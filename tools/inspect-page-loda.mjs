#!/usr/bin/env node
/** Research inventory for unconsumed page-level loda records.
 * Usage: node tools/inspect-page-loda.mjs file.cdr [--previews]
 * A candidate is not applied to the document or evidence of visual accuracy.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdrDocument } from '../js/src/index.js';
import { previewPng } from '../web/fidelity.js';

/**
 * Inspect the X6+ loda argument table for type 0x4aba, which libcdr treats as
 * page dimensions. Only a complete, unambiguous record is a candidate.
 * @param {Uint8Array} bytes
 */
export function inspectPageLoda(bytes) {
  const unresolved = (reason) => ({ status: 'unresolved', reason });
  if (bytes.length < 20) return unresolved('truncated-header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset) => view.getUint32(offset, true);
  const size = u32(0), count = u32(4), offsetsAt = u32(8), typesAt = u32(12), kind = u32(16);
  if (size !== bytes.length || count > 4096 || offsetsAt < 20 || typesAt < 20 ||
      offsetsAt > size || typesAt > size || count > Math.floor((size - offsetsAt) / 4) ||
      count > Math.floor((size - typesAt) / 4)) return unresolved('invalid-argument-table');
  const offsetsEnd = offsetsAt + count * 4, typesEnd = typesAt + count * 4;
  if (count && offsetsAt < typesEnd && typesAt < offsetsEnd) return unresolved('overlapping-argument-tables');
  /** @type {{type: number, offset: number}[]} */
  const args = [];
  for (let i = 0; i < count; i++) {
    const offset = u32(offsetsAt + i * 4);
    const type = u32(typesAt + (count - 1 - i) * 4);
    if (offset < Math.max(offsetsEnd, typesEnd) || offset > size) return unresolved('invalid-argument-offset');
    args.push({ type, offset });
  }
  const pageArgs = args.filter((entry) => entry.type === 0x4aba);
  if (pageArgs.length === 0) return { status: 'no-page-size-argument', kind, args };
  if (pageArgs.length !== 1) return unresolved('ambiguous-page-size-argument');
  const offset = pageArgs[0].offset;
  if (offset > size - 8 || args.some((entry) => entry !== pageArgs[0] && entry.offset >= offset && entry.offset < offset + 8)) {
    return unresolved('truncated-or-overlapping-page-size');
  }
  const widthRaw = view.getInt32(offset, true), heightRaw = view.getInt32(offset + 4, true);
  if (widthRaw <= 0 || heightRaw <= 0) return unresolved('invalid-page-size');
  return { status: 'candidate', kind, args, widthRaw, heightRaw,
    widthMm: widthRaw / 10000, heightMm: heightRaw / 10000 };
}

/**
 * Observed preview raster dimensions, not a page-size measurement. DISP can
 * be a cropped drawing; even page thumbnails may include margins or rounding.
 * @param {CdrDocument} doc
 * @param {number} index
 */
export function inspectPreviewDimensions(doc, index) {
  try {
    const preview = previewPng(doc, index);
    if (!preview) return { status: 'missing-or-unreadable' };
    // previewPng produces a checked PNG or an encoded BMP/DIB conversion.
    const view = new DataView(preview.bytes.buffer, preview.bytes.byteOffset, preview.bytes.byteLength);
    return { status: 'available', name: preview.name,
      widthPx: view.getUint32(16, false), heightPx: view.getUint32(20, false),
      scope: preview.name === 'DISP' ? 'drawing-crop-or-unknown' : 'page-thumbnail' };
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** @param {CdrDocument} doc
 * @param {{previewDimensions?: boolean}} [options]
 */
export function inspectDocumentPages(doc, options = {}) {
  if (!doc.rootRiff || (doc.version?.coreVersion ?? 0) < 600) throw new Error('only readable documents with 32-bit coordinates (CoreVersion >= 600) are supported');
  const pages = [...(doc.masterPage ? [doc.masterPage] : []), ...doc.pages];
  return {
    coreVersion: doc.version.coreVersion,
    pages: pages.map((page) => ({
      index: page.index, spread: page.spread, modelSizeMm: page.size,
      ...(options.previewDimensions && page.spread !== 'master' ? { preview: inspectPreviewDimensions(doc, page.index) } : {}),
      records: page.unknown.filter((/** @type {any} */ entry) => entry.name === 'loda').map((/** @type {any} */ entry) => {
        const source = entry.stream ? doc.archive.streamByPath(entry.stream) : doc.rootRiff.bytes;
        if (!source || !Number.isSafeInteger(entry.offset) || !Number.isSafeInteger(entry.size) ||
            entry.offset < 0 || entry.size < 0 || entry.offset > source.length || entry.size > source.length - entry.offset) {
          return { path: entry.path, stream: entry.stream ?? null, offset: entry.offset, status: 'unresolved', reason: 'payload-unavailable' };
        }
        return { path: entry.path, stream: entry.stream ?? null, offset: entry.offset,
          ...inspectPageLoda(source.subarray(entry.offset, entry.offset + entry.size)) };
      }),
    })),
    limitations: ['Research only: candidates are not applied to page size or SVG',
      'Only page-scope unconsumed loda records and 32-bit-coordinate layouts are inspected; remaining arguments are not interpreted',
      'Preview dimensions alone cannot establish physical page size: crops, margins and pixel rounding may affect the aspect ratio'],
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 1 || args.length > 2 || args[0].startsWith('--') || (args.length === 2 && args[1] !== '--previews')) {
    throw new Error('Usage: inspect-page-loda.mjs file.cdr [--previews]');
  }
  const doc = CdrDocument.open(new Uint8Array(await readFile(args[0])), { verifyZipCrc: true });
  console.log(JSON.stringify(inspectDocumentPages(doc, { previewDimensions: args[1] === '--previews' }), null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
