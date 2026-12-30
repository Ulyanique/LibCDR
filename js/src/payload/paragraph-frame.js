/** Conservative local dimensions for the 32-bit-coordinate paragraph loda subset. */
import { inspectPageLoda } from './page-loda.js';

/**
 * @typedef {{status: 'decoded', argumentOffset: number, prefixRaw: number,
 *   widthRaw: number, heightRaw: number, widthMm: number, heightMm: number} |
 *   {status: 'unresolved', reason: string}} ParagraphFrame
 */

/**
 * Decode the size fields only, not a frame's outline, position or text layout.
 * Unknown and unvalidated coordinate versions are deliberately not guessed.
 * @param {Uint8Array} bytes
 * @param {number|null} [coreVersion]
 * @returns {ParagraphFrame}
 */
export function decodeParagraphFrame(bytes, coreVersion = null) {
  const unresolved = reason => ({ status: /** @type {const} */ ('unresolved'), reason });
  if (!Number.isInteger(coreVersion) || coreVersion < 600 || coreVersion > 2600) return unresolved('unsupported-coordinate-version');
  const record = inspectPageLoda(bytes);
  if (record.status === 'unresolved') return unresolved(`argument-table:${record.reason}`);
  if (record.kind !== 6) return unresolved('not-paragraph-type');
  const matches = record.args.filter(arg => arg.type === 0x1e);
  if (matches.length !== 1) return unresolved('missing-or-ambiguous-coordinate-argument');
  const target = matches[0], at = target.offset;
  if (at > bytes.length - 12 || record.args.some(arg => arg !== target && arg.offset >= at && arg.offset < at + 12)) {
    return unresolved('truncated-or-overlapping-coordinate-argument');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const prefixRaw = view.getInt32(at, true), widthRaw = view.getInt32(at + 4, true), heightRaw = view.getInt32(at + 8, true);
  if (widthRaw <= 0 || heightRaw <= 0) return unresolved('nonpositive-frame-dimensions');
  return { status: 'decoded', argumentOffset: at, prefixRaw, widthRaw, heightRaw,
    widthMm: widthRaw / 10000, heightMm: heightRaw / 10000 };
}
