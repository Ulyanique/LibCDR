#!/usr/bin/env node
/** Batch research inventory; does not apply candidate dimensions to documents.
 * Usage: node tools/inventory-page-sizes.mjs path [--previews]
 * Always verifies ZIP CRC when applicable. Individual failures are reported
 * and yield exit status 1; symlinks are not followed when scanning directories.
 */
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { CdrDocument } from '../js/src/index.js';
import { inspectDocumentPages } from './inspect-page-loda.mjs';

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2 || args[0].startsWith('--') || (args.length === 2 && args[1] !== '--previews')) {
  throw new Error('Usage: inventory-page-sizes.mjs path [--previews]');
}
const previews = args[1] === '--previews';
const root = resolve(args[0]);
const MAX_INPUT = 128 * 1024 * 1024;
async function filesAt(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return [];
  if (info.isFile()) return /\.cdr$/i.test(path) ? [path] : [];
  if (!info.isDirectory()) return [];
  const entries = await readdir(path, { withFileTypes: true });
  const all = await Promise.all(entries.filter((entry) => entry.isFile() || entry.isDirectory())
    .map((entry) => filesAt(join(path, entry.name))));
  return all.flat().sort();
}
const files = await filesAt(root);
if (!files.length) throw new Error(`No .cdr files found in ${root}`);
const summary = { files: files.length, opened: 0, errors: 0, pages: 0, inspected: 0, candidates: 0, unresolved: 0, conflicts: 0,
  previewAvailable: 0, previewMissingOrUnreadable: 0, previewErrors: 0 };
const reports = [];
for (const path of files) {
  const file = relative(root, path) || path.split(/[\\/]/).pop();
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('input is no longer a regular file');
    if (info.size > MAX_INPUT) throw new Error(`input exceeds ${MAX_INPUT} bytes`);
    const bytes = new Uint8Array(await readFile(path));
    if (bytes.length > MAX_INPUT) throw new Error(`input exceeds ${MAX_INPUT} bytes`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const doc = CdrDocument.open(bytes, { verifyZipCrc: true,
      maxZipEntryBytes: 128 * 1024 * 1024, maxZipTotalBytes: 256 * 1024 * 1024,
      maxZipEntries: 10000, maxCpngFrameBytes: 128 * 1024 * 1024,
      maxCpngTotalBytes: 256 * 1024 * 1024, maxBitmapPixels: 16 * 1024 * 1024 });
    const report = inspectDocumentPages(doc, { previewDimensions: previews });
    const diagnostics = doc.diagnostics();
    const sizes = diagnostics.pageSizeCandidates;
    reports.push({ file, sha256: hash, zipIntegrity: doc.archive.zip ? 'verified' : 'not-applicable',
      layout: doc.archive.layout, coreVersion: report.coreVersion, pages: report.pages,
      pageSizeCandidates: sizes, warnings: diagnostics.warnings });
    summary.opened++;
    summary.pages += doc.pages.length;
    summary.inspected += sizes.inspected;
    summary.candidates += sizes.candidates;
    summary.unresolved += sizes.unresolved;
    summary.conflicts += sizes.conflicts.length;
    for (const page of report.pages) {
      if (!('preview' in page) || !page.preview) continue;
      if (page.preview.status === 'available') summary.previewAvailable++;
      else if (page.preview.status === 'error') summary.previewErrors++;
      else summary.previewMissingOrUnreadable++;
    }
  } catch (error) {
    summary.errors++;
    reports.push({ file, error: error instanceof Error ? error.message : String(error) });
  }
}
console.log(JSON.stringify({ summary, previews, limitations: [
  'Candidates are provisional and are not applied to the model or SVG',
  'Candidate summary counts only content pages; master records remain in per-file results',
  'Only inspected page-scope records are counted; missing candidates do not prove the absence of page sizes',
  'Thumbnail dimensions alone do not establish physical page sizes; DISP may be cropped',
], files: reports }, null, 2));
if (summary.errors) process.exitCode = 1;
