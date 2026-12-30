#!/usr/bin/env node
/** Read-only inventory of CDR diagnostics. Input defaults to ./samples.
 * Example: node tools/corpus-audit.mjs samples --verify-zip-crc > corpus-report.json
 * Individual failures are included in the output and result in exit code 1.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve, join, relative } from 'node:path';
import { CdrDocument } from '../js/src/index.js';

const args = process.argv.slice(2);
const verifyZipCrc = args.includes('--verify-zip-crc');
const paths = args.filter((arg) => arg !== '--verify-zip-crc');
if (paths.length > 1 || paths.some((arg) => arg.startsWith('--'))) {
  throw new Error('Usage: corpus-audit.mjs [path] [--verify-zip-crc]');
}
const root = resolve(paths[0] ?? 'samples');
async function filesAt(path) {
  const info = await stat(path);
  if (info.isFile()) return /\.cdr$/i.test(path) ? [path] : [];
  if (!info.isDirectory()) return [];
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(entries.filter((entry) => entry.isFile() || entry.isDirectory())
    .map((entry) => filesAt(join(path, entry.name))));
  return nested.flat().sort();
}

const files = await filesAt(root);
if (!files.length) throw new Error(`No .cdr files found in ${root}`);
const summary = { files: files.length, opened: 0, errors: 0, pages: 0, objects: 0, drawable: 0,
  unsupported: 0, salvaged: 0, unplacedVectorObjects: 0, outsidePage: 0, spotObjects: 0, spotTinted: 0,
  textSpotObjects: 0, textSpotSegments: 0, masterTextSpotObjects: 0, masterTextSpotSegments: 0,
  transparencyGradient: 0, transparencyOther: 0, geometryShifted: 0, geometryStretched: 0,
  geometrySynthesized: 0, textSpndStyle: 0, textDocumentSize: 0, textMissingSize: 0, textParagraphFrames: 0, textUniformStyleObjects: 0, textDecodingObjects: 0,
  pageSizeCandidates: 0, pageSizeConflicts: 0, pageSizeUnresolved: 0,
  masterDrawable: 0, masterUnsupported: 0, masterGuides: 0, masterUnknownChunks: 0,
  masterTextSpndStyle: 0, masterTextDocumentSize: 0, masterTextMissingSize: 0, masterTextParagraphFrames: 0, masterTextUniformStyleObjects: 0, masterTextDecodingObjects: 0,
  textSourceIssues: { unavailable: 0, invalid: 0, empty: 0, skipped: 0, truncated: 0 },
  masterTextSourceIssues: { unavailable: 0, invalid: 0, empty: 0, skipped: 0, truncated: 0 },
  unassignedTextSources: { page: 0, master: 0, outside: 0, unknown: 0, filesUnavailable: 0, filesWithRiffWarnings: 0 },
  zipDuplicateEntries: { filesWithDuplicates: 0, groups: 0, extraEntries: 0, filesUnavailable: 0 },
  zipEncryptionFlags: { filesWithFlags: 0, entries: 0, filesUnavailable: 0 },
  zipHeaderIssues: { filesWithIssues: 0, entries: 0, localSizeComparisonSkipped: 0, filesUnavailable: 0 },
  containerFills: { resolved: 0, unresolved: 0, nested: 0, filesWithReferences: 0 },
  textLinks: { filesNotChecked: 0 },
  styleUnresolved: 0, styleUnsupported: 0,
  filesWithUnsupported: 0, filesWithSalvaged: 0, filesWithUnknownChunks: 0, filesWithMasterUnknownChunks: 0 };
const chunks = new Map();
const masterChunks = new Map();
const reports = [];
for (const path of files) {
  const name = relative(root, path) || path.split(/[\\/]/).pop();
  try {
    const doc = CdrDocument.open(new Uint8Array(await readFile(path)), { verifyZipCrc });
    const d = doc.diagnostics();
    const zipIntegrity = doc.archive.zip ? (verifyZipCrc ? 'verified' : 'not-checked') : 'not-applicable';
    const report = { file: name, zipIntegrity, pages: d.pages, objects: d.objects, drawable: d.drawable,
      unsupported: d.unsupported, salvaged: d.salvaged, unplacedVectorObjects: d.unplacedVectorObjects, outsidePage: d.outsidePage,
      containerFills: d.containerFills, spotColors: d.spotColors, textSpotColors: d.textSpotColors, transparencyEffects: d.transparencyEffects,
      geometryFallbacks: d.geometryFallbacks, textFallbacks: d.textFallbacks, textLayout: d.textLayout, textDecoding: d.textDecoding, textLinks: d.textLinks,
      pageSizeCandidates: d.pageSizeCandidates, unassignedTextSources: d.unassignedTextSources, zipDuplicateEntries: d.zipDuplicateEntries,
      zipEncryptionFlags: d.zipEncryptionFlags, zipHeaderIssues: d.zipHeaderIssues, master: d.master,
      styles: d.styles, unknownChunks: d.unknownChunks, warnings: doc.warnings };
    reports.push(report);
    summary.opened++;
    for (const key of ['pages', 'objects', 'drawable', 'unsupported', 'salvaged', 'unplacedVectorObjects', 'outsidePage']) summary[key] += d[key];
    for (const key of ['resolved', 'unresolved', 'nested']) summary.containerFills[key] += d.containerFills[key];
    if (d.containerFills.resolved || d.containerFills.unresolved) summary.containerFills.filesWithReferences++;
    summary.spotObjects += d.spotColors.objects;
    summary.spotTinted += d.spotColors.tinted;
    summary.textSpotObjects += d.textSpotColors.objects;
    summary.textSpotSegments += d.textSpotColors.segments;
    summary.masterTextSpotObjects += d.master.textSpotColors.objects;
    summary.masterTextSpotSegments += d.master.textSpotColors.segments;
    summary.transparencyGradient += d.transparencyEffects.gradient;
    summary.transparencyOther += d.transparencyEffects.other;
    summary.geometryShifted += d.geometryFallbacks.shifted;
    summary.geometryStretched += d.geometryFallbacks.stretched;
    summary.geometrySynthesized += d.geometryFallbacks.synthesized;
    summary.textSpndStyle += d.textFallbacks.spndStyle;
    summary.textDocumentSize += d.textFallbacks.documentSize;
    summary.textMissingSize += d.textFallbacks.missingSize;
    summary.textParagraphFrames += d.textLayout.paragraphFrames;
    summary.textUniformStyleObjects += d.textLayout.uniformStyleObjects;
    summary.textDecodingObjects += d.textDecoding.textObjects;
    if (!d.textLinks.checked) summary.textLinks.filesNotChecked++;
    for (const key of Object.keys(summary.textSourceIssues)) summary.textSourceIssues[key] += d.textDecoding.sourceIssues[key];
    for (const key of ['page', 'master', 'outside', 'unknown']) summary.unassignedTextSources[key] += d.unassignedTextSources[key];
    if (!d.unassignedTextSources.available) summary.unassignedTextSources.filesUnavailable++;
    if (d.unassignedTextSources.riffWarnings) summary.unassignedTextSources.filesWithRiffWarnings++;
    if (!d.zipDuplicateEntries.available) summary.zipDuplicateEntries.filesUnavailable++;
    if (d.zipDuplicateEntries.groups) summary.zipDuplicateEntries.filesWithDuplicates++;
    summary.zipDuplicateEntries.groups += d.zipDuplicateEntries.groups;
    summary.zipDuplicateEntries.extraEntries += d.zipDuplicateEntries.extraEntries;
    if (!d.zipEncryptionFlags.available) summary.zipEncryptionFlags.filesUnavailable++;
    if (d.zipEncryptionFlags.entries) summary.zipEncryptionFlags.filesWithFlags++;
    summary.zipEncryptionFlags.entries += d.zipEncryptionFlags.entries;
    if (!d.zipHeaderIssues.available) summary.zipHeaderIssues.filesUnavailable++;
    if (d.zipHeaderIssues.entries) summary.zipHeaderIssues.filesWithIssues++;
    summary.zipHeaderIssues.entries += d.zipHeaderIssues.entries;
    summary.zipHeaderIssues.localSizeComparisonSkipped += d.zipHeaderIssues.localSizeComparisonSkipped;
    summary.pageSizeCandidates += d.pageSizeCandidates.candidates;
    summary.pageSizeConflicts += d.pageSizeCandidates.conflicts.length;
    summary.pageSizeUnresolved += d.pageSizeCandidates.unresolved;
    summary.masterDrawable += d.master.drawable;
    summary.masterUnsupported += d.master.unsupported;
    summary.masterGuides += d.master.guides;
    summary.masterUnknownChunks += d.master.chunks;
    if (d.master.chunks) summary.filesWithMasterUnknownChunks++;
    for (const chunk of d.master.unknownChunks) masterChunks.set(chunk.name, (masterChunks.get(chunk.name) ?? 0) + chunk.count);
    summary.masterTextSpndStyle += d.master.textFallbacks.spndStyle;
    summary.masterTextDocumentSize += d.master.textFallbacks.documentSize;
    summary.masterTextMissingSize += d.master.textFallbacks.missingSize;
    summary.masterTextParagraphFrames += d.master.textLayout.paragraphFrames;
    summary.masterTextUniformStyleObjects += d.master.textLayout.uniformStyleObjects;
    summary.masterTextDecodingObjects += d.master.textDecoding.textObjects;
    for (const key of Object.keys(summary.masterTextSourceIssues)) summary.masterTextSourceIssues[key] += d.master.textDecoding.sourceIssues[key];
    for (const style of Object.values(d.styles)) {
      summary.styleUnresolved += style.unresolved;
      summary.styleUnsupported += style.unsupported;
    }
    if (d.unsupported) summary.filesWithUnsupported++;
    if (d.salvaged) summary.filesWithSalvaged++;
    if (d.unknownChunks.length) summary.filesWithUnknownChunks++;
    for (const chunk of d.unknownChunks) chunks.set(chunk.name, (chunks.get(chunk.name) ?? 0) + chunk.count);
  } catch (error) {
    summary.errors++;
    reports.push({ file: name, error: error instanceof Error ? error.message : String(error) });
  }
}
const histogram = (entries) => [...entries].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .map(([name, count]) => ({ name, count }));
console.log(JSON.stringify({ summary, unknownChunks: histogram(chunks), masterUnknownChunks: histogram(masterChunks), files: reports }, null, 2));
if (summary.errors) process.exitCode = 1;
