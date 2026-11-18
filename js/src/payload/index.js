/**
 * Payload decoder dispatch.
 *
 * Every decoder returns a value plus a {@link import('../errors.js').Confidence}
 * label, mirroring the Rust `cdr-dat` crate. Unknown chunks are returned as a
 * `raw` record with a hex preview and any UTF-16LE strings found — they are
 * never silently dropped, and the writer preserves their bytes verbatim.
 *
 * @module payload
 */

import { CONFIDENCE } from '../errors.js';
import { decodeBbox, decodeObbx } from './bbox.js';
import { decodeTrfd } from './trfd.js';
import { decodeFild, decodeBmpf } from './fild.js';
import { decodeOutl } from './outl.js';
import { decodeFont, embeddedFontNames } from './font.js';
import { decodeStlt, decodeStltTextStyles, decodeObjectStyleTable } from './stlt.js';
import { decodeTxsm } from './txsm.js';
import { decodeLoda } from './loda.js';
import {
  decodeConfigBlock,
  decodeFillTransform,
  decodeFlags,
  decodeLinkRecord,
  decodeSpnd,
  decodeSpriteId,
  decodeTxtj,
  decodeUsdn,
  decodeVersion,
} from './misc.js';
import { extractUtf16Strings, hexPreview } from './common.js';

/**
 * @typedef {object} DecodedPayload
 * @property {string} kind decoder name
 * @property {any} value decoded value
 * @property {import('../errors.js').Confidence} confidence
 */

/**
 * Decode a payload by chunk fourcc.
 *
 * @param {string} chunkId trimmed fourcc (`'obj '` → `'obj'`)
 * @param {Uint8Array} bytes
 * @param {{record?: import('../indirection.js').IndirectionRecord|null}} [context]
 * @returns {DecodedPayload}
 */
export function decodePayload(chunkId, bytes, context = {}) {
  const id = chunkId.trim();
  const record = context.record ?? null;

  /** @param {() => any} fn @param {string} kind @param {import('../errors.js').Confidence} confidence */
  const attempt = (fn, kind, confidence) => {
    try {
      const value = fn();
      if (value === null || value === undefined) return raw(id, bytes);
      return { kind, value, confidence };
    } catch {
      return raw(id, bytes);
    }
  };

  switch (id) {
    case 'font':
      return attempt(() => decodeFont(bytes), 'font', CONFIDENCE.LIKELY);
    case 'bbox':
      return attempt(() => decodeBbox(bytes), 'bbox', CONFIDENCE.LIKELY);
    case 'obbx':
      return attempt(() => decodeObbx(bytes), 'obbx', CONFIDENCE.LIKELY);
    case 'fild':
      return attempt(
        () => decodeFild(bytes),
        'fild',
        CONFIDENCE.VERIFIED,
      );
    case 'outl':
      return attempt(() => decodeOutl(bytes), 'outl', CONFIDENCE.VERIFIED);
    case 'loda':
      return attempt(() => decodeLoda(bytes), 'loda', CONFIDENCE.LIKELY);
    case 'trfd':
      return attempt(() => decodeTrfd(bytes), 'trfd', CONFIDENCE.VERIFIED);
    case 'stlt':
      return attempt(() => decodeStlt(bytes), 'stlt', CONFIDENCE.LIKELY);
    case 'txsm':
      return attempt(() => decodeTxsm(bytes), 'txsm', CONFIDENCE.LIKELY);
    case 'txtj':
      return attempt(() => decodeTxtj(bytes), 'txtj', CONFIDENCE.HYPOTHESIS);
    case 'flgs':
      return record?.isImmediate
        ? { kind: 'flgs', value: decodeFlags(record.offset), confidence: CONFIDENCE.LIKELY }
        : raw(id, bytes);
    case 'usdn':
      return record?.isImmediate
        ? { kind: 'usdn', value: decodeUsdn(record.offset), confidence: CONFIDENCE.LIKELY }
        : raw(id, bytes);
    case 'spnd':
      return record?.isImmediate
        ? { kind: 'spnd', value: decodeSpnd(record), confidence: CONFIDENCE.HYPOTHESIS }
        : raw(id, bytes);
    case 'vrsn':
      return attempt(() => decodeVersion(bytes, record), 'vrsn', CONFIDENCE.VERIFIED);
    case 'spid':
      return attempt(() => decodeSpriteId(bytes), 'spid', CONFIDENCE.LIKELY);
    case 'ftil':
      return attempt(() => decodeFillTransform(bytes), 'ftil', CONFIDENCE.LIKELY);
    case 'lnkt':
      return attempt(() => decodeLinkRecord(bytes), 'lnkt', CONFIDENCE.LIKELY);
    case 'mcfg':
    case 'pref':
    case 'ptrt':
      return attempt(() => decodeConfigBlock(bytes), 'config', CONFIDENCE.HYPOTHESIS);
    default:
      return raw(id, bytes);
  }
}

/**
 * Raw fallback: hex preview + UTF-16LE strings.
 *
 * @param {string} chunkId
 * @param {Uint8Array} bytes
 * @returns {DecodedPayload}
 */
export function raw(chunkId, bytes) {
  return {
    kind: 'raw',
    value: {
      chunkId,
      size: bytes.length,
      hexPreview: hexPreview(bytes, 32),
      strings: extractUtf16Strings(bytes, 2),
    },
    confidence: CONFIDENCE.UNKNOWN,
  };
}

export {
  decodeBbox,
  decodeObbx,
  decodeTrfd,
  decodeFild,
  decodeBmpf,
  decodeOutl,
  decodeFont,
  embeddedFontNames,
  decodeStlt,
  decodeStltTextStyles,
  decodeObjectStyleTable,
  decodeTxsm,
  decodeLoda,
  decodeTxtj,
  decodeSpriteId,
  decodeFlags,
  decodeUsdn,
  decodeFillTransform,
  decodeLinkRecord,
  decodeVersion,
  decodeSpnd,
};
