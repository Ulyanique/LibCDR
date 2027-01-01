#!/usr/bin/env node
/** Inspect ppid/ppdt records and their nearest object without inferring meaning.
 * Usage: node tools/inspect-ppdt.mjs path/to/file.cdr
 * RIFF offsets refer to the decoded root, not necessarily the original file.
 */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { CdrDocument, collectIndirections, decodeLoda, payloadOf } from '../js/src/index.js';

const path = process.argv[2];
if (!path || process.argv.length !== 3) {
  console.error('Usage: node tools/inspect-ppdt.mjs path/to/file.cdr');
  process.exitCode = 1;
} else {
  try {
    const doc = CdrDocument.open(new Uint8Array(await readFile(path)));
    const riff = doc.rootRiff;
    if (!riff) throw new Error('Document has no readable root RIFF');
    const streams = doc.archive.dataStreams();
    const records = doc.archive.inlinePayloads ? [] :
      collectIndirections(riff.root, riff.bytes, doc.archive.dataFileList);
    const byOffset = new Map(records.map((record) => [record.chunk.offset, record]));
    const payload = (chunk) => {
      const record = byOffset.get(chunk.offset);
      return record ? payloadOf(record, (name) => streams.get(name)) :
        riff.bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength);
    };
    const entries = [];
    for (const chunk of riff.root.walk()) {
      if (!['ppid', 'ppdt'].includes(chunk.name)) continue;
      const ancestors = [];
      let object = null;
      for (let parent = chunk.parent; parent; parent = parent.parent) {
        ancestors.unshift({ form: parent.form ?? parent.name, offset: parent.offset });
        if (!object && parent.isList && parent.form === 'obj') object = parent;
      }
      const lgob = object?.children.find((child) => child.isList && child.form === 'lgob');
      const loda = lgob && [...lgob.walk()].find((child) => child.name === 'loda');
      let objectType = null;
      if (loda) {
        try { const bytes = payload(loda); if (bytes) objectType = decodeLoda(bytes).typeCode; }
        catch { /* Missing or malformed loda: report an unknown object type. */ }
      }
      const bytes = payload(chunk);
      const view = bytes && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      entries.push({
        name: chunk.name, offset: chunk.offset, ancestors, objectType,
        length: bytes?.length ?? null,
        sha256: bytes ? createHash('sha256').update(bytes).digest('hex') : null,
        ppidHexPrefix: chunk.name === 'ppid' && bytes ? Buffer.from(bytes.subarray(0, 32)).toString('hex') : null,
        ppdtCount: chunk.name === 'ppdt' && view && bytes.length >= 2 ? view.getUint16(0, true) : null,
        ppdtHeaderHex: chunk.name === 'ppdt' && bytes && bytes.length >= 6 ? Buffer.from(bytes.subarray(2, 6)).toString('hex') : null,
      });
    }
    console.log(JSON.stringify({ entries }, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
