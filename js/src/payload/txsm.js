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
 * X5–X7 blobs spell that frame out in full:
 *
 * ```text
 * … paragraph style table …
 * u32 numChars ; charDescriptions[numChars] (8 bytes each)
 * u32 numBytes ; bytes text ; u8 0
 * ```
 *
 * so the trailing story is read structurally first (`tests.cdr`, `tetris.cdr`,
 * `colorbar test2.cdr`) and only then by scanning (`re19`, `re09`).
 *
 * Confidence: **Likely** (`re19`, `re09`); structured tail **Verified**
 * (`X7: tests.cdr` — 40 stories "1"…"40").
 *
 * @module payload/txsm
 */

import { BinaryError } from '../errors.js';
import { u32 } from '../binary/reader.js';
import { decodeLatin1, decodeUtf16le } from '../binary/reader.js';
import { unitsToPt } from './common.js';
import { readModernStory } from './modern-story.js';

/**
 * @typedef {object} TxsmString
 * @property {number} offset byte offset of the length field
 * @property {number} length declared length
 * @property {string} text
 * @property {'ascii'|'utf16le'|'mixed'} encoding
 */

/**
 * @typedef {object} TxsmCharacterStyle
 * @property {string|null} fontFamily
 * @property {number|null} fontSizePt
 * @property {boolean} bold
 * @property {boolean} italic
 */

/**
 * Decode a `txsm` payload.
 *
 * @param {Uint8Array} bytes
 * @param {number|null} [coreVersion] CoreVersion for structured modern decoding
 * @returns {{strings: TxsmString[], text: string|null, character: TxsmCharacterStyle|null, sizeRuns: {text: string, fontSizePt: number}[]|null, styleRuns: {text: string, fontSizePt: number, bold: boolean, italic: boolean}[]|null, familyRuns: {text: string, fontFamily: string}[]|null, colorRuns: {text: string, color: import('./modern-story.js').TextRunColor}[]|null, strokeRuns: {text: string, stroke: import('./modern-story.js').TextRunStroke}[]|null, underlineRuns: {text: string, underline: boolean}[]|null, sourceFrame: import('./modern-story.js').SourceTextFrame|null, sourceParagraphAlignment: 'left'|'center'|'right'|'justify'|'force-justify'|null, artisticAlignment: 'center'|'right'|null, artisticLineSpacingMm: number|null}}
 */
export function decodeTxsm(bytes, coreVersion = null) {
  if (bytes.length < 8) throw new BinaryError(`txsm payload too small: ${bytes.length} bytes`);
  const modern = readModernStory(bytes, coreVersion);
  const trailing = modern ? { offset: modern.offset, length: modern.length, text: modern.text, encoding: modern.encoding } : extractTrailingStory(bytes);
  const scanned = extractStrings(bytes).filter((string) => string.text !== trailing?.text);
  const strings = trailing ? [trailing, ...scanned] : scanned;
  return { strings, text: strings[0]?.text ?? null, character: extractCharacterStyle(bytes),
    sizeRuns: modern?.sizeRuns ?? null, styleRuns: modern?.styleRuns ?? null,
    familyRuns: modern?.familyRuns ?? null, colorRuns: modern?.colorRuns ?? null, strokeRuns: modern?.strokeRuns ?? null,
    underlineRuns: modern?.underlineRuns ?? null, sourceFrame: modern?.sourceFrame ?? null, sourceParagraphAlignment: modern?.sourceParagraphAlignment ?? null, artisticAlignment: modern?.artisticAlignment ?? null,
    artisticLineSpacingMm: modern?.artisticLineSpacingMm ?? null };
}

/**
 * The paragraph-style table inside `txsm` carries a JSON character style
 * per style (`{"character":{"latin":{"font":"Arial","size":"84667",…}}}`).
 * This is the only place the *actual* point size of a modern text object
 * survives: the document `stlt` table's first record is a 12 pt default
 * that every object used to inherit (the req06 ladder — 12/24 bold/
 * 48 italic/18 pt — read 12 pt across the board before this). `size` is
 * in raw page units (see `unitsToPt`); `weight` is the same scale the
 * `stlt` records use (64 regular, 4096 bold on the calibrated corpus);
 * `italic` is a separate flag in the same block. The `latin` script block
 * is authoritative — `farEast` names a fallback font (MS Gothic) and
 * `RTL` mirrors `latin` on the corpus.
 *
 * @param {Uint8Array} bytes
 * @returns {TxsmCharacterStyle|null}
 */
function extractCharacterStyle(bytes) {
  // Corel X6-era writers (req06 v16) store the same JSON as UTF-16LE;
  // newer ones use Latin-1. The UTF-16 run can start on either byte
  // alignment, so try both.
  return (
    extractCharacterStyleFromText(decodeLatin1(bytes)) ??
    extractCharacterStyleFromText(decodeUtf16le(bytes, false)) ??
    extractCharacterStyleFromText(decodeUtf16le(bytes.subarray(1), false))
  );
}

/**
 * @param {string} text
 * @returns {TxsmCharacterStyle|null}
 */
function extractCharacterStyleFromText(text) {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let parsed = null;
    for (let end = start; end < text.length; end += 1) {
      if (text[end] === '{') depth += 1;
      else if (text[end] === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            parsed = JSON.parse(text.slice(start, end + 1));
          } catch {
            parsed = null;
          }
          break;
        }
      }
    }
    const character = parsed?.character;
    if (!character || typeof character !== 'object') continue;
    const block = character.latin ?? character.RTL ?? character.farEast;
    if (!block || typeof block !== 'object') continue;
    const sizeRaw = Number.parseInt(block.size, 10);
    const weight = Number.parseInt(block.weight, 10);
    return {
      fontFamily: typeof block.font === 'string' && block.font ? block.font : null,
      fontSizePt: Number.isFinite(sizeRaw) && sizeRaw > 0 ? unitsToPt(sizeRaw) : null,
      bold: Number.isFinite(weight) && weight >= 1024,
      italic: block.italic === '1' || block.italic === 1,
    };
  }
  return null;
}

/**
 * Read the story frame at the very end of an X5–X7 payload.
 *
 * Walking backwards from the terminator is deliberate: the paragraph style
 * table in front of it is variable-length (flags, an encoding run, per-style
 * JSON) and mis-parsing one byte of it loses the text entirely, while the
 * trailing frame is self-describing — `numBytes` must land exactly on the
 * trailing `0`, and the character-description table length must confirm the
 * `numChars` in front of it. Descriptions are 8 bytes per character from X5
 * on (`m_version >= 1200` in libcdr) and 4 bytes before that.
 *
 * @param {Uint8Array} bytes
 * @returns {TxsmString|null}
 */
function extractTrailingStory(bytes) {
  // The story is followed by a NUL terminator and, in modern writers, zero
  // padding behind it (a 2026 poster pads with four extra zero bytes) — the
  // frame must land on the last non-zero byte, not on the first pad byte.
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  for (let offset = Math.max(0, end - 4096); offset + 4 <= end; offset += 1) {
    const length = u32(bytes, offset);
    if (!length || length > 4096 || offset + 4 + length !== end) continue;
    const raw = bytes.subarray(offset + 4, end);
    const decoded = decodeRun(raw, length);
    if (!decoded) continue;
    const text = decoded.text.replace(/\u0000+$/u, '');
    if (!text) continue;
    for (const stride of [8, 4]) {
      let count = 0;
      for (let at = offset - 4 - stride; at >= 0; at -= stride, count += 1) {
        if (u32(bytes, at) === count + 1) {
          return { offset, length, text, encoding: decoded.encoding };
        }
        if (count > 4096) break;
      }
    }
  }
  return null;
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
  // Last resort: ASCII bytes interleaved between UTF-16LE characters
  // (req06's “Привет, мир!” — odd byte count, so the plain UTF-16 read
  // above cannot take it).
  const interleaved = decodeInterleaved(payload);
  if (interleaved && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(interleaved)) {
    return { text: interleaved, encoding: 'mixed' };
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
 * Decode a story whose ASCII characters are single bytes interleaved
 * between UTF-16LE characters. Modern writers do this anywhere in the
 * string, not only in a trailing run: req06 stores “Привет, мир!” as
 * `1f 04 40 04 … 2c 20 3c 04 … 21` (21 bytes for 12 characters), which
 * neither the pure-UTF16 read (odd byte count) nor the head/tail split
 * can read. The greedy rule — a printable ASCII byte followed by another
 * printable ASCII byte (or by the end) is a one-byte character, anything
 * else is a UTF-16LE unit — is ambiguous for exotic codepoints such as
 * U+2C20, so the result is only trusted when it contains a letter and
 * consumes the payload exactly.
 *
 * @param {Uint8Array} payload
 * @returns {string|null}
 */
function decodeInterleaved(payload) {
  const isAscii = (/** @type {number} */ b) => (b >= 0x20 && b <= 0x7e) || b === 9 || b === 10 || b === 13;
  let text = '';
  let i = 0;
  while (i < payload.length) {
    const byte = payload[i];
    if (isAscii(byte) && (i + 1 >= payload.length || isAscii(payload[i + 1]))) {
      text += String.fromCharCode(byte);
      i += 1;
      continue;
    }
    if (i + 1 >= payload.length) return null;
    const code = byte | (payload[i + 1] << 8);
    if (code < 0x20) return null;
    text += String.fromCharCode(code);
    i += 2;
  }
  return text.length >= 2 && /\p{L}/u.test(text) ? text : null;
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
