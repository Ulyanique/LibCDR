#!/usr/bin/env node
// Research-only fixture transformation for the specific tetris.cdr documented in
// CORPUS-RESEARCH.md. Never use this to edit arbitrary documents.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { CdrArchive, RiffFile, writeArchive } from '../js/src/index.js';
import { decodeX7Riff } from '../js/src/container/x7.js';

const [input, output] = process.argv.slice(2);
if (!input || !output || process.argv.length !== 4 || input === output) {
  throw new Error('usage: node tools/reorder-tetris-oracle.mjs tetris.cdr reordered.cdr');
}
const source = readFileSync(input);
const hash = createHash('sha256').update(source).digest('hex');
if (hash !== 'c63634ae704846c64b699329517b6464659c2eebe0569b59ca9c86dc11b22ca0') {
  throw new Error('unexpected input SHA-256');
}
const archive = CdrArchive.open(source, { verifyZipCrc: true });
const entry = archive.zip.entry('content/riffData.cdr');
if (!entry) throw new Error('missing RIFF entry');
const stored = entry.data();
const payload = decodeX7Riff(stored);
const riff = archive.riff();
const pages = [...riff.root.walk()].filter(node => node.isList && node.form === 'page');
if (pages.length !== 6 || payload.blocks.length !== 2 || payload.extraFrames.length || payload.warnings.length) {
  throw new Error('unexpected compressed layout');
}
const first = pages[1], second = pages[2]; // pages[0] is the master page
if (first.offset !== 35690 || second.offset !== 43398 || first.nextOffset !== second.offset || second.nextOffset !== 45286) {
  throw new Error('unexpected page bounds');
}
const body = Buffer.concat([
  payload.body.subarray(0, first.offset), payload.body.subarray(second.offset, second.nextOffset),
  payload.body.subarray(first.offset, first.nextOffset), payload.body.subarray(second.nextOffset),
]);
if (body.length !== payload.body.length) throw new Error('body length changed');
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const fcc = s => Buffer.from(s, 'ascii');
const chunk = (id, b) => Buffer.concat([fcc(id), u32(b.length), b, b.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
const frame1 = Buffer.concat([fcc('CPng'), u32(0x40001), deflateSync(body)]);
const old = payload.blocks[1];
const frame2 = stored.subarray(old.offset - 8, old.offset - 8 + old.compressedSize);
const group = chunk('LIST', Buffer.concat([
  fcc('cmpr'), u32(frame1.length), u32(body.length), u32(frame2.length), u32(old.uncompressedSize), frame1, frame2,
]));
const groups = RiffFile.parse(stored).root.children.filter(node => node.form === 'cmpr');
if (groups.length !== 2 || groups[1].offset !== 82) throw new Error('unexpected cmpr groups');
const main = groups[1];
const chunks = Buffer.concat([stored.subarray(12, main.offset), group, stored.subarray(main.nextOffset)]);
entry.setData(Buffer.concat([fcc('RIFF'), u32(chunks.length + 4), fcc('CDRF'), chunks]));
const result = writeArchive(archive.zip);
writeFileSync(output, result, { flag: 'wx' });
console.log(`Wrote research-only reordered fixture (${result.length} bytes, SHA-256 ${createHash('sha256').update(result).digest('hex')})`);
