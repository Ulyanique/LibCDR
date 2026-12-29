#!/usr/bin/env node
/** Research-only comparison of the document mcfg size and XML metadata.
 * Usage: node tools/inspect-document-config-size.mjs file.cdr
 * This does not establish per-page sizes or modify the document.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdrDocument } from '../js/src/index.js';
import { pageSizeMm } from '../js/src/xml.js';

/** Interpret only the observed >=1300 configuration layout.
 * @param {Uint8Array} bytes
 * @param {number} version
 */
export function inspectConfigSize(bytes, version) {
  if (!Number.isInteger(version) || version < 1300) return { status: 'unresolved', reason: 'version-not-supported' };
  if (bytes.length < 20) return { status: 'unresolved', reason: 'truncated' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rawWidth = view.getInt32(12, true), rawHeight = view.getInt32(16, true);
  if (rawWidth <= 0 || rawHeight <= 0) return { status: 'unresolved', reason: 'non-positive-size', rawWidth, rawHeight };
  return { status: 'candidate', offset: 12, rawWidth, rawHeight, widthMm: rawWidth / 10000, heightMm: rawHeight / 10000 };
}

/** @param {CdrDocument} doc */
export function inspectDocumentConfigSize(doc) {
  const version = doc.version?.coreVersion ?? null;
  const metadata = pageSizeMm(doc.metadata);
  if (!doc.rootRiff) return { version, metadata, status: 'unresolved', reason: 'riff-unavailable' };
  const records = [...doc.rootRiff.root.walk()].filter(chunk => chunk.name === 'mcfg' && chunk.parent?.form === 'doc');
  if (records.length !== 1) return { version, metadata, status: 'unresolved', reason: 'config-count', count: records.length };
  const chunk = records[0];
  if (chunk.truncated) return { version, metadata, status: 'unresolved', reason: 'truncated-riff-chunk' };
  if (version === null || version < 1300) return { version, metadata, status: 'unresolved', reason: 'version-not-supported' };
  let bytes = doc.rootRiff.payload(chunk);
  if (doc.version?.layout === 'modern' && chunk.size === 16) {
    const ref = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const id = ref.getUint32(0, true), length = ref.getUint32(4, true), start = ref.getUint32(8, true);
    if (ref.getUint32(12, true) !== 0) return { version, metadata, status: 'unresolved', reason: 'descriptor-reserved' };
    const path = doc.archive.streamPathForId(id);
    const stream = path ? doc.archive.streamByPath(path) : null;
    if (!stream || start > stream.length || length > stream.length - start) return { version, metadata, status: 'unresolved', reason: 'stream-unavailable' };
    bytes = stream.subarray(start, start + length);
  }
  const result = inspectConfigSize(bytes, version);
  const matchesMetadata = result.status === 'candidate' && metadata
    ? Math.abs(result.widthMm - metadata.width) < 0.01 && Math.abs(result.heightMm - metadata.height) < 0.01 : null;
  return { version, metadata, ...result, matchesMetadata };
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Usage: node tools/inspect-document-config-size.mjs file.cdr');
  const doc = CdrDocument.open(new Uint8Array(await readFile(process.argv[2])), { verifyZipCrc: true });
  console.log(JSON.stringify(inspectDocumentConfigSize(doc), null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
