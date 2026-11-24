/**
 * The compressed-container generations around X7.
 *
 * X7 stores body + size table and nothing else; the X5 writer (a real
 * `certificate.cdr`, CoreVersion 1500 declared by an X5 install) adds a
 * whole `LIST bmpt` bitmap-table frame and a small bookkeeping frame
 * beside them. The layout search must find the body among the frames
 * instead of assuming it is "everything but the table" — with the old
 * assumption such a file opened with zero objects.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

import { CdrDocument, ResourceLimitError, decodeX7Riff, findBitmapsStream, parseBitmaps } from '../src/index.js';

const u32le = (value) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
};
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const fourcc = (text) => new TextEncoder().encode(text);

/**
 * Build an indexed body (chunk sizes in a side table).
 * Nodes: `{id, payload}` leaves, `{form, children}` lists.
 */
function buildIndexedBody(root) {
  /** @type {number[]} */
  const sizes = [];
  const serialize = (node) => {
    const payload = node.children
      ? cat(fourcc(node.form), ...node.children.map(serialize))
      : node.payload;
    const index = sizes.length;
    sizes.push(payload.length);
    const padded = payload.length % 2 ? cat(payload, new Uint8Array(1)) : payload;
    return cat(fourcc(node.children ? 'LIST' : node.id), u32le(index), padded);
  };
  const body = serialize({ id: 'LIST', ...root });
  return { body, sizes };
}

const leaf = (id, size) => ({ id, payload: new Uint8Array(size) });
const list = (form, children) => ({ form, children });

/** A `CPng` zlib frame. */
const frame = (data) => cat(fourcc('CPng'), u32le(0x00040001), new Uint8Array(deflateSync(data)));

/**
 * One `LIST cmpr` group: a 16-byte X5-style header, then frames.
 * (The decoder reads `u32` pairs up to the first frame, so the exact
 * header fields do not matter to it — only the frame count does.)
 */
const cmprGroup = (...frames) => {
  const payload = cat(u32le(0), u32le(0), u32le(28), u32le(12), ...frames);
  return cat(fourcc('LIST'), u32le(payload.length + 4), fourcc('cmpr'), payload);
};

/** A minimal Bitmaps stream holding one 2×2 BGR24 record. */
function bitmapsStream() {
  const header = new Uint8Array(40);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, 1, true);
  hv.setUint32(4, 1, true);
  hv.setUint32(8, 0x4955, true);
  const record = new Uint8Array(78);
  const rv = new DataView(record.buffer);
  record[0] = 0x52; // 'R'
  record[1] = 0x49; // 'I'
  rv.setUint32(0x0a, 78, true); // headerSize
  rv.setUint32(0x16, 2, true); // width
  rv.setUint32(0x1a, 2, true); // height
  rv.setUint32(0x22, 24, true); // bpp
  rv.setUint32(0x26, 8, true); // stride (2 px * 3 B padded to 4)
  rv.setUint32(0x2a, 16, true); // pixelBytes
  hv.setUint32(12, 40 + record.length + 16 - 8, true); // totalBytes (body after the size word)
  return cat(header, record, new Uint8Array(16));
}

test('x7 container: CPng budgets bound actual output across groups and reject forged size hints', () => {
  const bytes = cat(fourcc('RIFF'), u32le(0), fourcc('CDRF'),
    cmprGroup(frame(new Uint8Array(60))), cmprGroup(frame(new Uint8Array(50))));
  const payload = decodeX7Riff(bytes, { maxCpngFrameBytes: 60, maxCpngTotalBytes: 110 });
  assert.equal(payload.inflated.length, 110);
  assert.throws(() => decodeX7Riff(bytes, { maxCpngFrameBytes: 59 }), ResourceLimitError);
  assert.throws(() => decodeX7Riff(bytes, { maxCpngTotalBytes: 109 }), ResourceLimitError);
  assert.throws(() => decodeX7Riff(bytes, { maxCpngTotalBytes: 0 }), ResourceLimitError);
  assert.throws(() => decodeX7Riff(bytes, { maxCpngFrameBytes: -1 }), /maxCpngFrameBytes/);

  // Inflate hints come from an untrusted table; a huge hint must not cause a
  // huge allocation or a false rejection when the actual output fits.
  const forged = bytes.slice();
  new DataView(forged.buffer).setUint32(28, 0xfffffffe, true);
  assert.equal(decodeX7Riff(forged, { maxCpngFrameBytes: 60, maxCpngTotalBytes: 110 }).inflated.length, 110);
});

test('x7 container: limit failures propagate through CdrDocument.open', () => {
  const name = 'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr';
  const x7 = new Uint8Array(readFileSync(new URL(`../../samples/${name}`, import.meta.url)));
  assert.throws(() => CdrDocument.open(x7, { maxCpngFrameBytes: 100 }), ResourceLimitError);
  assert.throws(() => CdrDocument.open(x7, { maxCpngTotalBytes: 100 }), ResourceLimitError);
  assert.ok(CdrDocument.open(x7, { maxCpngTotalBytes: 30910 }).pages.length > 0);

  // A bare RIFF uses the same CPng decoder without a ZIP wrapper.
  const group = cmprGroup(frame(new Uint8Array(100)));
  const raw = cat(fourcc('RIFF'), u32le(group.length + 4), fourcc('CDRB'), group);
  assert.throws(() => CdrDocument.open(raw, { maxCpngFrameBytes: 50 }), ResourceLimitError);
  assert.throws(() => CdrDocument.open(raw, { maxCpngTotalBytes: 50 }), ResourceLimitError);
  assert.throws(() => CdrDocument.open(raw, { maxCpngTotalBytes: -1 }), /maxCpngTotalBytes/);
});

test('x7 container: the body is found beside an X5 bitmap-table frame', () => {
  const { body, sizes } = buildIndexedBody(list('doc ', [
    leaf('mcfg', 4),
    list('page', [
      list('obj ', [leaf('loda', 8), leaf('bbox', 32)]),
      list('obj ', [leaf('loda', 8), leaf('bbox', 32)]),
    ]),
  ]));
  const table = cat(...sizes.map(u32le));
  // The bitmap-table frame: a 20-byte `LIST bmpt` wrapper, then the stream.
  const bmpt = cat(fourcc('LIST'), u32le(0), fourcc('bmpt'), fourcc('bmp '), u32le(1), bitmapsStream());
  const riffData = cat(
    fourcc('RIFF'), u32le(0), fourcc('CDRF'),
    cat(fourcc('vrsn'), u32le(2), new Uint8Array([0xdc, 0x05])),
    cmprGroup(frame(bmpt), frame(body)),
    cmprGroup(frame(table)),
  );

  const payload = decodeX7Riff(riffData);
  assert.deepEqual(payload.sizeTable, sizes, 'the size table is located');
  assert.deepEqual(payload.body, body, 'the document body is the middle frame, not "everything else"');
  assert.equal(payload.extraFrames.length, 1, 'the bitmap-table frame is kept aside');
  const stream = findBitmapsStream(payload.extraFrames[0]);
  assert.ok(stream, 'the Bitmaps stream is located inside the bmpt wrapper');
  const parsed = parseBitmaps(stream);
  assert.equal(parsed.bitmaps.length, 1);
  assert.equal(parsed.bitmaps[0].width, 2);
  assert.equal(parsed.bitmaps[0].height, 2);
});
