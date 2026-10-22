/**
 * Embedded font payloads (`embed/embeddingN`, modern layout).
 *
 * CorelDRAW embeds the fonts a document uses so the file stays editable
 * on machines without them. The payload is a short document header
 * (font-table strings, timestamps) followed by the complete sfnt font
 * **XORed with the single byte `0x50`** — the tell is the long runs of
 * `0x50` where the font has zero padding (Verified on `fruit_poster.cdr`
 * and the sample corpus: the sfnt directory decodes cleanly and the
 * last table ends exactly at the end of the payload).
 *
 * {@link decodeEmbeddedFont} recovers the font's identity (family and
 * full name from its own `name` table, so an embedding names itself —
 * no guessing against `font/fontTable.dat` is needed) and
 * {@link extractEmbeddedFontData} returns the usable font bytes.
 *
 * @module container/embedded-font
 */

/** Obfuscation byte Corel XORs embedded fonts with. */
export const EMBEDDED_FONT_XOR = 0x50;

const SFNT_MAGICS = [
  [0x00, 0x01, 0x00, 0x00], // TrueType
  [0x4f, 0x54, 0x54, 0x4f], // 'OTTO' — OpenType/CFF
  [0x74, 0x72, 0x75, 0x65], // 'true'
  [0x74, 0x79, 0x70, 0x31], // 'typ1'
];

/**
 * Locate the (obfuscated) sfnt inside an embedding payload.
 *
 * @param {Uint8Array} bytes
 * @returns {{offset: number, xor: number}|null} byte offset of the sfnt
 *   and the XOR key the payload uses (0 = stored plain)
 */
export function locateEmbeddedFont(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const limit = Math.min(bytes.length - 4, 65536);
  for (let at = 0; at <= limit; at += 1) {
    for (const xor of [EMBEDDED_FONT_XOR, 0]) {
      for (const magic of SFNT_MAGICS) {
        let match = true;
        for (let i = 0; i < 4; i += 1) {
          if ((bytes[at + i] ^ xor) !== magic[i]) { match = false; break; }
        }
        if (!match) continue;
        if (isPlausibleSfnt(bytes, at, xor)) return { offset: at, xor };
      }
    }
  }
  return null;
}

/**
 * Validate a candidate sfnt in place (still XOR-encoded): the table
 * directory must be printable tags whose spans stay inside the payload.
 * The bare magic matches by chance inside the payload's text header
 * (an encoded `Version` string is full of near-misses), so the whole
 * directory has to check out.
 *
 * @param {Uint8Array} bytes
 * @param {number} at
 * @param {number} xor
 * @returns {boolean}
 */
function isPlausibleSfnt(bytes, at, xor) {
  const u16 = (/** @type {number} */ o) => ((bytes[o] ^ xor) << 8) | (bytes[o + 1] ^ xor);
  const u32 = (/** @type {number} */ o) =>
    ((bytes[o] ^ xor) * 0x1000000 + ((bytes[o + 1] ^ xor) << 16) + ((bytes[o + 2] ^ xor) << 8) + (bytes[o + 3] ^ xor)) >>> 0;
  if (at + 12 > bytes.length) return false;
  const numTables = u16(at + 4);
  if (numTables < 1 || numTables > 64) return false;
  const total = bytes.length - at;
  let readable = 0;
  for (let i = 0; i < numTables; i += 1) {
    const rec = at + 12 + i * 16;
    if (rec + 16 > bytes.length) return false;
    let tagOk = true;
    for (let c = 0; c < 4; c += 1) {
      const ch = bytes[rec + c] ^ xor;
      if (ch < 0x20 || ch > 0x7e) { tagOk = false; break; }
    }
    if (!tagOk) return false;
    const offset = u32(rec + 8);
    const length = u32(rec + 12);
    if (offset + length > total) return false;
    readable += 1;
  }
  return readable === numTables;
}

/**
 * XOR-decode the font portion of an embedding payload.
 *
 * @param {Uint8Array} bytes raw `embed/embeddingN` payload
 * @returns {Uint8Array|null} a fresh buffer holding the sfnt font
 */
export function extractEmbeddedFontData(bytes) {
  const located = locateEmbeddedFont(bytes);
  if (!located) return null;
  const { offset, xor } = located;
  const out = new Uint8Array(bytes.length - offset);
  for (let i = 0; i < out.length; i += 1) out[i] = bytes[offset + i] ^ xor;
  return out;
}

/**
 * Read one string from an sfnt `name` table.
 *
 * @param {Uint8Array} font decoded sfnt bytes
 * @returns {{family: string|null, fullName: string|null}}
 */
function readNameTable(font) {
  const result = { family: null, fullName: null };
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  if (font.length < 12) return result;
  const numTables = view.getUint16(4);
  let nameAt = -1;
  let nameLength = 0;
  for (let i = 0; i < numTables; i += 1) {
    const at = 12 + i * 16;
    if (at + 16 > font.length) break;
    const tag = String.fromCharCode(font[at], font[at + 1], font[at + 2], font[at + 3]);
    if (tag === 'name') {
      nameAt = view.getUint32(at + 8);
      nameLength = view.getUint32(at + 12);
      break;
    }
  }
  if (nameAt < 0 || nameAt + 6 > font.length) return result;
  const count = view.getUint16(nameAt + 2);
  const storage = nameAt + view.getUint16(nameAt + 4);
  /** @type {Map<number, string>} */
  const best = new Map();
  for (let i = 0; i < count; i += 1) {
    const at = nameAt + 6 + i * 12;
    if (at + 12 > font.length) break;
    const platform = view.getUint16(at);
    const nameId = view.getUint16(at + 6);
    const length = view.getUint16(at + 8);
    const offset = storage + view.getUint16(at + 10);
    if (offset + length > font.length || length === 0) continue;
    // Prefer the Windows (UTF-16BE) records over MacRoman ones.
    const score = platform === 3 ? 0 : platform === 1 ? 1 : 2;
    let text = null;
    if (platform === 3 || platform === 0) {
      if (length % 2 !== 0) continue;
      text = '';
      for (let c = 0; c < length; c += 2) text += String.fromCharCode(view.getUint16(offset + c));
    } else if (platform === 1) {
      text = String.fromCharCode(...font.subarray(offset, offset + length));
    }
    if (!text) continue;
    text = text.replace(/\0+$/, '').trim();
    if (!text) continue;
    const previous = best.get(nameId * 10 + score);
    if (!previous) best.set(nameId * 10 + score, text);
  }
  /** @param {number[]} ids */
  const pick = (ids) => {
    for (const id of ids) {
      for (let score = 0; score <= 2; score += 1) {
        const value = best.get(id * 10 + score);
        if (value) return value;
      }
    }
    return null;
  };
  result.family = pick([16, 1]); // typographic family, then family
  result.fullName = pick([4, 16, 1]);
  void nameLength;
  return result;
}

/**
 * Decode one embedded-font payload.
 *
 * @param {Uint8Array} bytes raw `embed/embeddingN` payload
 * @returns {{format: 'truetype'|'opentype', family: string|null, fullName: string|null,
 *   headerLength: number, fontSize: number}|null}
 *   `null` when the payload holds no recoverable sfnt
 */
export function decodeEmbeddedFont(bytes) {
  const font = extractEmbeddedFontData(bytes);
  if (!font || font.length < 12) return null;
  const located = locateEmbeddedFont(bytes);
  const magic = String.fromCharCode(font[0], font[1], font[2], font[3]);
  const { family, fullName } = readNameTable(font);
  return {
    format: magic === 'OTTO' ? 'opentype' : 'truetype',
    family,
    fullName,
    headerLength: located ? located.offset : 0,
    fontSize: font.length,
  };
}
