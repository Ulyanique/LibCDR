#!/usr/bin/env node
/** Research-only controlled edit of one pinned req06 backup. Not a general CDR editor.
 * Usage: node tools/patch-req06-size-probe.mjs input.cdr output.cdr sixDigitRawSize
 * Only six ASCII digits in the known latin base-style size field are changed.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CdrDocument, writeArchive } from '../js/src/index.js';
import { inspectModernDocument } from './inspect-modern-text-styles.mjs';

const SOURCE_HASH = 'c8a6983bfaa485fc24928e6c4cbc835dd826ff99adf9d0c5ad4ea627de89bb11';
const STREAM = 'content/data/page1.dat';
const CHUNK_OFFSET = 3840, PAYLOAD_OFFSET = 26584, PAYLOAD_SIZE = 10790, VALUE_OFFSET = 1304;
const LIMIT = 128 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

/** @param {Uint8Array} input @param {string} rawSize @returns {Uint8Array} */
export function patchReq06SizeProbe(input, rawSize) {
  if (typeof rawSize !== 'string' || !/^[1-9]\d{5}$/.test(rawSize)) throw new Error('size must be six ASCII digits without leading zero');
  if (input.length > LIMIT || hash(input) !== SOURCE_HASH) throw new Error('unexpected source hash or size');
  const doc = CdrDocument.open(input, { verifyZipCrc: true, maxZipEntryBytes: LIMIT, maxZipTotalBytes: 2 * LIMIT });
  const story = inspectModernDocument(doc).stories.find(s => s.chunkOffset === CHUNK_OFFSET);
  if (!story || story.status !== 'inspected' || story.stream !== STREAM || story.payloadOffset !== PAYLOAD_OFFSET ||
      story.payloadSize !== PAYLOAD_SIZE || story.baseStyle?.sizeRaw !== '169333') throw new Error('unexpected pinned text story');
  const stream = doc.archive.streamByPath(STREAM);
  const entry = doc.archive.zip?.entry(STREAM);
  if (!stream || !entry) throw new Error('missing pinned stream');
  const offset = PAYLOAD_OFFSET + VALUE_OFFSET;
  const original = Buffer.from(stream);
  if (original.subarray(offset, offset + 6).toString('ascii') !== '169333') throw new Error('unexpected field bytes');
  const replacement = Buffer.from(original);
  replacement.write(rawSize, offset, 6, 'ascii');
  entry.setData(replacement);
  const output = writeArchive(doc.archive.zip);
  // Verify the rebuilt archive, byte-locality and the observed latin style field.
  const check = CdrDocument.open(output, { verifyZipCrc: true, maxZipEntryBytes: LIMIT, maxZipTotalBytes: 2 * LIMIT });
  const checkStream = check.archive.streamByPath(STREAM);
  const checkStory = inspectModernDocument(check).stories.find(s => s.chunkOffset === CHUNK_OFFSET);
  if (!checkStream || !Buffer.from(checkStream).equals(replacement) || !checkStory || checkStory.status !== 'inspected' ||
      String(checkStory.baseStyle?.sizeRaw) !== rawSize || checkStory.descriptorText?.text !== story.descriptorText?.text ||
      JSON.stringify(checkStory.keySegments) !== JSON.stringify(story.keySegments)) throw new Error('patched output verification failed');
  return output;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 3) throw new Error('Usage: patch-req06-size-probe.mjs input.cdr output.cdr sixDigitRawSize');
  if (statSync(args[0]).size > LIMIT) throw new Error('input exceeds 128 MiB');
  const input = readFileSync(args[0]);
  const output = patchReq06SizeProbe(input, args[2]);
  writeFileSync(args[1], output, { flag: 'wx' });
  console.log(JSON.stringify({ sourceSha256: SOURCE_HASH, outputSha256: hash(output), chunkOffset: CHUNK_OFFSET,
    stream: STREAM, payloadOffset: PAYLOAD_OFFSET, valueOffsetInPayload: VALUE_OFFSET, rawSize: args[2],
    limitations: ['Research fixture mutation; not a Corel-validated or general-purpose edit',
      'Only the pinned latin base-style size is changed; other script blocks and document metadata are not updated'] }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
