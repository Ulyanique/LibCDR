/**
 * `txsm` — text story blob (the actual string of a text object).
 *
 * Near the end of the blob:
 *
 * ```text
 * u32 length
 * bytes[length]   // ASCII when length == character count ("Hello" → 5)
 *                 // UTF-16LE when length == byte count ("Привет" → 12)
 * ```
 *
 * Confidence: **Likely** (`re19`, `re09`).
 *
 * @module payload/txsm
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { decodeLatin1, decodeUtf16le } from '../binary/reader.js';

/**
 * @typedef {object} TxsmString
 * @property {number} offset byte offset of the length field
 * @property {number} length declared length
 * @property {string} text
 * @property {'ascii'|'utf16le'|'mixed'} encoding
 */

/**
 * Decode a `txsm` payload.
 *
 * @param {Uint8Array} bytes
 * @returns {{strings: TxsmString[], text: string|null}}
 */
export function decodeTxsm(bytes) {
  if (bytes.length < 8) throw new BinaryError(`txsm payload too small: ${bytes.length} bytes`);
  const strings = extractStrings(bytes);
  return { strings, text: strings[0]?.text ?? null };
}

/**
 * @param {Uint8Array} bytes
 * @returns {TxsmString[]}
 */
function extractStrings(bytes) {
  /** @type {TxsmString[]} */
  const out = [];
  const start = Math.max(0, bytes.length - 1024);
  let i = start;
  while (i + 4 < bytes.length) {
    const length = u32(bytes, i);
    if (length === 0 || i + 4 + length > bytes.length || length > 4096) {
      i += 1;
      continue;
    }
    const payload = bytes.subarray(i + 4, i + 4 + length);
    const decoded = decodeRun(payload, length);
    if (decoded) {
      const text = decoded.text.trim();
      if (
        [...text].length >= 2 &&
        /\p{L}/u.test(text) &&
        !text.startsWith('{') &&
        !text.startsWith('[')
      ) {
        out.push({ offset: i, length, text, encoding: decoded.encoding });
        i += 4 + length;
        continue;
      }
    }
    i += 1;
  }
  // Prefer trailing hits (the primary story string sits at the end).
  out.sort((a, b) => b.offset - a.offset);
  const seen = new Set();
  return out.filter((s) => (seen.has(s.text) ? false : (seen.add(s.text), true)));
}

/**
 * @param {Uint8Array} payload
 * @param {number} length
 * @returns {{text: string, encoding: 'ascii'|'utf16le'|'mixed'}|null}
 */
function decodeRun(payload, length) {
  const ascii = payload.every((b) => (b >= 0x20 && b <= 0x7e) || b === 9 || b === 10 || b === 13);
  if (ascii) {
    return { text: decodeLatin1(payload), encoding: 'ascii' };
  }
  const mixed = splitMixed(payload);
  if (mixed) {
    const text = mixed.head + mixed.tail;
    if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
      return { text, encoding: 'mixed' };
    }
  }
  if (length % 2 === 0 && payload.length >= 2) {
    const text = decodeUtf16le(payload, false);
    if (text.length && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
      return { text, encoding: 'utf16le' };
    }
  }
  return null;
}

/**
 * Split a story string into its UTF-16LE part and a trailing 8-bit ASCII run.
 *
 * Corel writes the ASCII characters of a mixed string one byte each while the
 * rest stays UTF-16LE, so `samples/test.cdr` holds
 * `1c 04 30 04 3a 04 35 04 42 04 | 20 43 4d 59 4b 20 41 34` — "Макет" plus
 * " CMYK A4". Reading all of it as UTF-16LE turns the tail into CJK codepoints
 * (`䌠奍⁋㑁`). The split happens at an even byte where a run of at least four
 * printable bytes follows and contains a space: a real ASCII tail does, a CJK
 * pair does not.
 *
 * @param {Uint8Array} payload
 * @returns {{head: string, tail: string}|null}
 */
function splitMixed(payload) {
  for (let i = 0; i + 3 < payload.length; i += 2) {
    if (payload[i] < 0x20 || payload[i] > 0x7e) continue;
    if (payload[i + 1] < 0x20 || payload[i + 1] > 0x7e) continue;
    const tail = payload.subarray(i);
    if (tail.length < 4) continue;
    let printable = true;
    for (const byte of tail) {
      if (byte < 0x20 || byte > 0x7e) {
        printable = false;
        break;
      }
    }
    if (!printable) continue;
    const asciiTail = decodeLatin1(tail);
    if (!asciiTail.includes(' ')) continue;
    return { head: decodeUtf16le(payload.subarray(0, i), false), tail: asciiTail };
  }
  return null;
}

/**
 * Replace the story string, keeping the trailing `u32` length frame.
 *
 * The blob is variable-length, so this rewrites the whole payload; the caller
 * must re-emit the containing stream (see `edit/` helpers).
 *
 * @param {Uint8Array} bytes
 * @param {string} text
 * @param {TxsmString} [existing]
 * @returns {Uint8Array}
 */
export function encodeTxsm(bytes, text, existing) {
  const target = existing ?? decodeTxsm(bytes).strings[0];
  if (!target) throw new BinaryError('no story string frame found in txsm payload');
  const isAscii = /^[\x20-\x7e\t\r\n]*$/.test(text);
  const payload = isAscii
    ? Uint8Array.from(text, (c) => c.charCodeAt(0))
    : encodeUtf16le(text);
  const length = isAscii ? text.length : payload.length;

  const head = bytes.subarray(0, target.offset);
  const tail = bytes.subarray(target.offset + 4 + target.length);
  const out = new Uint8Array(head.length + 4 + payload.length + tail.length);
  out.set(head, 0);
  new DataView(out.buffer).setUint32(head.length, length, true);
  out.set(payload, head.length + 4);
  out.set(tail, head.length + 4 + payload.length);
  return out;
}

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
function encodeUtf16le(text) {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >> 8;
  }
  return out;
}
