#!/usr/bin/env node
/** Research-only frame candidates in type-6 loda; does not affect SVG or model.
 * Usage: node tools/inspect-paragraph-frames.mjs file.cdr
 */
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdrDocument } from '../js/src/index.js';
import { inspectPageLoda } from '../js/src/payload/page-loda.js';

/** Inspect a bounded 32-bit-coordinate loda argument, not a layout decoder. */
export function inspectParagraphLoda(bytes) {
  const unresolved = reason => ({ status: 'unresolved', reason });
  const record = inspectPageLoda(bytes);
  if (record.status === 'unresolved') return unresolved(`argument-table:${record.reason}`);
  if (record.kind !== 6) return unresolved('not-paragraph-type');
  const matches = record.args.filter(arg => arg.type === 0x1e);
  if (matches.length !== 1) return unresolved('missing-or-ambiguous-coordinate-argument');
  const target = matches[0], at = target.offset;
  if (at > bytes.length - 12 || record.args.some(arg => arg !== target && arg.offset >= at && arg.offset < at + 12)) {
    return unresolved('truncated-or-overlapping-coordinate-argument');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const prefixRaw = view.getInt32(at, true), widthRaw = view.getInt32(at + 4, true), heightRaw = view.getInt32(at + 8, true);
  if (widthRaw <= 0 || heightRaw <= 0) return unresolved('nonpositive-frame-dimensions');
  return { status: 'candidate', argumentOffset: at, prefixRaw, widthRaw, heightRaw,
    localMm: { width: widthRaw / 10000, height: heightRaw / 10000 } };
}

/** Candidate AABB for a local rectangle (0, 0) to (width, -height).
 * This orientation is a research hypothesis, not a guarantee for all files. */
export function candidateFrameAabb(localMm, matrix) {
  if (!matrix || ![matrix.xx, matrix.xy, matrix.yx, matrix.yy, matrix.tx, matrix.ty,
    localMm?.width, localMm?.height].every(Number.isFinite)) return null;
  const w = localMm.width * 10000, h = -localMm.height * 10000;
  const points = [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => ({
    x: (matrix.xx * x + matrix.xy * y + matrix.tx) / 10000,
    y: (matrix.yx * x + matrix.yy * y + matrix.ty) / 10000,
  }));
  if (points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

/** @param {CdrDocument} doc */
export function inspectParagraphFrames(doc) {
  const results = [];
  const pages = [...(doc.masterPage ? [doc.masterPage] : []), ...doc.pages];
  for (const page of pages) for (const layer of page.layers) for (const root of layer.objects) for (const object of root.walk()) {
    if (object.loda?.typeCode !== 6) continue;
    const raw = object.loda.raw;
    const parsed = doc.version?.coreVersion != null && doc.version.coreVersion < 600
      ? { status: 'unresolved', reason: 'unsupported-coordinate-version' }
      : raw instanceof Uint8Array ? inspectParagraphLoda(raw) : { status: 'unresolved', reason: 'missing-loda-payload' };
    const frameAabb = parsed.status === 'candidate' ? candidateFrameAabb(parsed.localMm, object.transform?.matrix) : null;
    results.push({ page: page.index, spread: page.spread, objectId: object.id, textPresent: Boolean(object.text),
      lodaRef: object.refs.loda ?? null, candidate: parsed, candidateAabbMm: frameAabb, modelBboxMm: object.bbox ?? null });
  }
  return { coreVersion: doc.version?.coreVersion ?? null, frames: results,
    limitations: ['Research candidates assume 32-bit coordinates; unknown versions are not verified',
      'AABB uses the hypothesis local corners (0,0) and (width,-height); not a verified layout',
      'Bounding-box agreement does not prove line breaks, alignment, glyph metrics or visual fidelity',
      'Candidates are not applied to the document, diagnostics or SVG'] };
}

function main() {
  if (process.argv.length !== 3) throw new Error('Usage: inspect-paragraph-frames.mjs file.cdr');
  const path = process.argv[2], limit = 128 * 1024 * 1024;
  if (statSync(path).size > limit) throw new Error('input exceeds 128 MiB');
  const bytes = readFileSync(path);
  if (bytes.length > limit) throw new Error('input exceeds 128 MiB');
  const doc = CdrDocument.open(bytes, { verifyZipCrc: true, maxZipEntryBytes: limit,
    maxZipTotalBytes: 2 * limit, maxZipEntries: 10000, maxCpngFrameBytes: limit,
    maxCpngTotalBytes: 2 * limit, maxBitmapPixels: 16 * 1024 * 1024 });
  console.log(JSON.stringify({ file: path, sha256: createHash('sha256').update(bytes).digest('hex'),
    zipIntegrity: doc.archive.zip ? 'verified' : 'not-applicable', ...inspectParagraphFrames(doc) }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
