/**
 * `fild` — document-level **fill style** descriptor (shared resource).
 *
 * X5 and later (`CoreVersion >= 1300`) write a *structured* record, which is
 * what `CDRParser::readFild` walks:
 *
 * ```text
 * 0x00 u32 fill_id
 * 0x04 u32 version     // 1300 on every sample and real file checked
 * 0x08 u32 length      // payload bytes after this field
 * 0x0C u16 fill_type   // 0 none, 1 solid, 2 fountain, 7 pattern
 * 0x0E [13] reserved   // 1300 tag, a counter and a colour header
 * 0x1B colour block    // 12 bytes: model, palette, 4 reserved, u32 value
 * ```
 *
 * The colour block is *model-tagged*, and the tag decides what the four value
 * bytes mean — see {@link import('./common.js').COLOR_MODEL}. That detail is
 * what makes colour bars read as cyan/40 % cyan instead of one muddy brown:
 * the same bytes are 0..100 in one record and 0..255 in the next.
 *
 * A fountain fill (type 2) carries its stops inline, each one a colour block
 * followed by its position:
 *
 * ```text
 * 0x16 u8  gradient type   then 17 reserved bytes and i16 edge offset
 *        i32 angle (π/180000000), i32 centre x, i32 centre y
 *        u8 mode, u8 mid point %, u8 reserved, u16 stops, [3] reserved
 *        per stop: [12] colour block, [5] reserved, u16 offset % (×100), [3]
 * ```
 *
 * Pre-X5 (`CDRB`) files use the compact positional record instead: `u32 id`,
 * `u16 fill_type`, `u16 0`, then — for a solid fill — the colour block. An
 * 8-byte record is simply `id + type 0` (no fill), which `targetMark.cdr`
 * writes for all four marks.
 *
 * @module payload/fild
 */

import { BinaryError } from '../errors.js';
import { i32, u16, u32 } from '../binary/reader.js';
import { COLOR_BLOCK_SIZE, COLOR_MODEL, cmyk, colorModelName, decodeColorBlock } from './common.js';

/**
 * @typedef {import('./common.js').CmykColor|{space: 'rgb', r: number, g: number, b: number}} Color
 */

/**
 * @typedef {object} FildStop
 * @property {number} offset 0..1
 * @property {Color|null} color
 */

/**
 * @typedef {object} FildGradient
 * @property {number} type raw gradient type byte
 * @property {number} angle degrees
 * @property {number|null} edgeOffset
 * @property {FildStop[]} stops
 */

/**
 * @typedef {object} FildPattern
 * @property {number} id pattern / bitmap identifier the tile data is stored under
 * @property {'two-color'|'bitmap'|'vector'|'texture'} kind
 *   `7` two-colour (a 1-bit tile recoloured by `color1`/`color2`),
 *   `9` bitmap, `10` full-colour vector pattern, `11` texture
 * @property {number} widthMm tile width
 * @property {number} heightMm tile height
 * @property {number} rowOffsetPct row offset between tile rows, percent of the tile height
 * @property {number} flags raw flag byte (`0x04` = tile is relative to the object)
 * @property {Color|null} color1 foreground ink (two-colour patterns)
 * @property {Color|null} color2 background ink (two-colour patterns)
 */

/**
 * @typedef {object} FildPayload
 * @property {number} fillId
 * @property {number} typeTag version word (1300 on X5+), `0` for short records
 * @property {Uint8Array|null} guid
 * @property {Color|null} color `null` = no fill, or a model we cannot resolve
 * @property {boolean} isEmpty short record or explicit "no fill"
 * @property {number} [fillType] raw fill type (`0` none, `1` solid, `2` fountain, `7` pattern)
 * @property {FildGradient|null} [gradient]
 * @property {FildPattern|null} [pattern]
 * @property {string|null} [model] colour model name of `color`
 * @property {number|null} [spotIndex] palette index for a spot colour
 * @property {number|null} [spotTint] tint percentage for a spot colour
 */

/** First byte offset of the colour block in an X5 solid record. */
const SOLID_COLOR_OFFSET = 0x1b;

/**
 * Marker in front of every colour block: five bytes, `01 0C 00 00 00`.
 *
 * It once was the only way to find a colour; now it marks where a gradient
 * stop begins, which is what makes the stop stride measurable instead of
 * guessed.
 */
const COLOR_PREFIX = [0x01, 0x0c, 0x00, 0x00, 0x00];

/**
 * Gradient stop stride measured on every fountain fill in the corpus and in
 * the real files (`colorBarR5`, `leftMark`, `tetris`…): the next stop starts
 * 45 bytes after this one.
 */
const GRADIENT_STOP_SIZE = 45;

/**
 * Offsets of every {@link COLOR_PREFIX} at or after `from`.
 *
 * @param {Uint8Array} bytes
 * @param {number} from
 * @returns {number[]}
 */
function findColorPrefixes(bytes, from) {
  /** @type {number[]} */
  const out = [];
  for (let i = from; i + COLOR_PREFIX.length <= bytes.length; i += 1) {
    let match = true;
    for (let j = 0; j < COLOR_PREFIX.length; j += 1) {
      if (bytes[i + j] !== COLOR_PREFIX[j]) {
        match = false;
        break;
      }
    }
    if (match) out.push(i);
  }
  return out;
}

/**
 * Structured fountain fill (type 2) of the X5+ layout.
 *
 * The header is walked the way `CDRParser::readFild` walks it, but the stops
 * themselves are found by their colour prefix: Corel's own stop record is 45
 * bytes long here, while libcdr assumes 22 for the whole 1300 family, so a
 * fixed stride would read every second stop out of the middle of its
 * predecessor. The stop position is the `u16` immediately before the next
 * stop's prefix (0..100 %), which keeps the ramp correct either way.
 *
 * @param {Uint8Array} bytes payload
 * @param {number} at offset of the gradient type byte
 * @returns {FildGradient|null}
 */
function decodeGradient(bytes, at) {
  if (at + 24 > bytes.length) return null;
  const type = bytes[at];
  let pos = at + 1;
  pos += 17;
  const edgeOffset = (u16(bytes, pos) << 16) >> 16;
  pos += 2;
  const angle = i32(bytes, pos) / 1_000_000;
  pos += 4;
  pos += 8; // centre offsets: not used by the preview renderer
  pos += 2;
  pos += 4; // mode
  pos += 1; // mid point
  pos += 1;
  const stopCount = u16(bytes, pos);
  pos += 2;
  pos += 1;

  const prefixes = findColorPrefixes(bytes, at);
  /** @type {number[]} */
  const starts = [];
  if (prefixes.length >= 2) {
    const stride = prefixes[1] - prefixes[0];
    const regular = prefixes.every((value, index) => index === 0 || value - prefixes[index - 1] === stride);
    if (regular && stride >= 12 && stride <= 128) {
      for (const prefix of prefixes) starts.push(prefix + COLOR_PREFIX.length);
    }
  }
  if (starts.length === 0) {
    // Fall back to the stride libcdr assumes for this version family.
    const stride = 22;
    const strideStarts = [];
    for (let i = 0; i < stopCount; i += 1) strideStarts.push(pos + i * stride);
    for (const start of strideStarts) {
      if (start + 12 > bytes.length) break;
      starts.push(start);
    }
  }
  if (starts.length === 0) return null;
  const stride = starts.length >= 2 ? starts[1] - starts[0] : GRADIENT_STOP_SIZE;

  /** @type {FildStop[]} */
  const stops = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i];
    const decoded = decodeColorBlock(bytes, start);
    if (!decoded) continue;
    const percent = readStopPercent(bytes, start, stride);
    stops.push({ offset: Math.max(0, Math.min(1, percent / 100)), color: decoded.color });
  }
  if (stops.length === 0) return null;
  return { type, angle, edgeOffset, stops };
}

/**
 * Position of a gradient stop, in percent.
 *
 * Corel writes it in the tail of the stop record; the two candidate offsets
 * are the measured one (`stride - 7`) and the one libcdr reads (`+17`). The
 * first candidate that lands on a plausible percentage wins.
 *
 * @param {Uint8Array} bytes
 * @param {number} start offset of the stop's colour block
 * @param {number} stride distance to the next stop
 * @returns {number}
 */
function readStopPercent(bytes, start, stride) {
  for (const delta of [stride - 7, 17]) {
    const at = start + delta;
    if (at < 0 || at + 2 > bytes.length) continue;
    const percent = u16(bytes, at);
    if (percent <= 100) return percent;
  }
  return 0;
}

/**
 * Positional solid fill of the pre-X5 layout.
 *
 * @param {Uint8Array} bytes
 * @returns {{fillType: number, color: Color|null}|null}
 */
function decodeLegacySolid(bytes) {
  if (bytes.length < 20) return null;
  const fillType = u16(bytes, 4);
  if (fillType !== 1) return null;
  if (u16(bytes, 6) !== 0) return null;
  if (u32(bytes, 12) !== 0) return null;
  const decoded = decodeColorBlock(bytes, 16);
  if (!decoded) return null;
  // Legacy records only ever carry flat ink; refuse a model that would need a
  // lookup table so the modern path stays the one that reads spot colours.
  if (!decoded.color) return null;
  return { fillType, color: decoded.color };
}

/**
 * Solid fill of the raw-RIFF generations (Corel 12 and earlier, `CDRC`).
 *
 * Those records carry no 1300 header and no `01 0C` colour block; the colour
 * sits positionally behind the id:
 *
 * ```text
 * 0x00 u32 fill_id
 * 0x04 u32 fill_type   // 1 = solid
 * 0x08 u16 colour model (see COLOR_MODEL)
 * 0x0A u16 reserved
 * 0x0C 4×u16 channels, in the model's own scale (CMYK100: 0..100)
 * ```
 *
 * Verified on `lion.CDR` (v12): the record every mane shape points at reads
 * model 2, channels (0, 0, 0, 100) — the K100 black Corel's preview shows.
 * Channel order follows the colour-block convention (RGB stores blue
 * first). A channel outside its model's scale means this is not the layout
 * we think it is, so the record is refused rather than misread.
 *
 * @param {Uint8Array} bytes
 * @returns {{fillType: number, color: Color|null}|null}
 */
function decodeRawRiffSolid(bytes) {
  if (bytes.length < 20) return null;
  const fillType = u32(bytes, 4);
  if (fillType !== 1) return null;
  const model = u16(bytes, 8);
  const channels = [u16(bytes, 12), u16(bytes, 14), u16(bytes, 16), u16(bytes, 18)];
  switch (model) {
    case COLOR_MODEL.CMYK100:
    case COLOR_MODEL.CMYK100_X2:
    case COLOR_MODEL.CMYK100_X15: {
      // Percent channels, plain (0..100) or fixed-point (0..25600 = %×256);
      // `lion.CDR`'s black is stored as K = 25600. One channel above 100
      // marks the whole record fixed-point.
      const scale = channels.some((value) => value > 100) ? 25600 : 100;
      if (channels.some((value) => value > scale)) return null;
      const [c, m, y, k] = channels.map((value) => (value * 255) / scale);
      return { fillType, color: cmyk(c, m, y, k) };
    }
    case COLOR_MODEL.CMYK255:
    case COLOR_MODEL.CMYK255_X11: {
      if (channels.some((value) => value > 255)) return null;
      return { fillType, color: cmyk(channels[0], channels[1], channels[2], channels[3]) };
    }
    case COLOR_MODEL.CMY: {
      if (channels.some((value) => value > 255)) return null;
      return { fillType, color: cmyk(channels[0], channels[1], channels[2], 0) };
    }
    case COLOR_MODEL.RGB: {
      if (channels.some((value) => value > 255)) return null;
      return { fillType, color: { space: 'rgb', r: channels[2], g: channels[1], b: channels[0] } };
    }
    case COLOR_MODEL.GRAY: {
      if (channels[0] > 255) return null;
      const grey = channels[0];
      return { fillType, color: { space: 'rgb', r: grey, g: grey, b: grey } };
    }
    default:
      return null;
  }
}

/**
 * Offset of the colour block inside an X5+ solid record.
 *
 * The block sits behind its `01 0C 00 00 00` marker, and the marker is not
 * always at the same distance: records written with a style id in front of the
 * ink (`leftMark.cdr`'s registration fill) carry five extra bytes, which is why
 * the fixed `0x1B` libcdr uses lands on a model of `356` there.
 *
 * @param {Uint8Array} bytes
 * @returns {number} offset of the `u16` model
 */
function solidColorOffset(bytes) {
  const prefixes = findColorPrefixes(bytes, 14);
  if (prefixes.length > 0) return prefixes[0] + COLOR_PREFIX.length;
  return SOLID_COLOR_OFFSET;
}

/**
 * Locate the X5+ header: `u32 version (1300), u32 length, u16 fill_type`.
 *
 * The header does not always start at offset 4. Records written by the X6/X7
 * style table put a `2400` type tag, a 16-byte GUID and only then the version
 * word in front of it (`Лист А4 … версия файла 15.cdr` has both spellings in
 * one file), so the header is searched for and accepted only when the length
 * and fill type behind it make sense.
 *
 * @param {Uint8Array} bytes
 * @returns {{version: number, fillType: number, body: number}|null}
 */
function findModernHeader(bytes) {
  for (let at = 4; at + 10 <= bytes.length; at += 1) {
    const version = u32(bytes, at);
    if (version < 1300 || version > 2400) continue;
    const length = u32(bytes, at + 4);
    if (length > bytes.length - (at + 8)) continue;
    const fillType = u16(bytes, at + 8);
    if (fillType > 11) continue;
    return { version, fillType, body: at + 10 };
  }
  return null;
}

/**
 * Pattern fills (types 7, 9, 10, 11) of the X5+ layout. The walk follows the
 * offsets `CDRParser::readFild` uses; the facts that matter here:
 *
 * - types 7/8 (two-colour; 7 on the old writers, 8 from Corel 15 on — the
 *   layout is the same, with the first eight bytes after the type word
 *   being a `0x514` sub-record header on the modern spelling) store the
 *   tile geometry first and the two inks as ordinary colour blocks
 *   behind it;
 * - types 9/10/11 sit behind the same optional sub-records (`0x640` with a
 *   length, `0x514` with four bytes) the X7 writer puts in front of a solid
 *   colour, and name the tile twice — the second id wins;
 * - tile sizes are the document's raw units (1/10000 mm), so the stored
 *   integer is already the size in 1/10000 mm.
 *
 * The two-colour inks are found by their `01 0C` colour prefix rather than by
 * fixed offset, for the same reason solids are: X7 records interleave extra
 * sub-records with the inks, and a landed prefix is a landed colour.
 *
 * @param {Uint8Array} bytes payload
 * @param {number} body offset just after the fill-type word
 * @param {number} fillType
 * @param {number} version the 1300-family version word
 * @returns {FildPattern|null}
 */
function decodeModernPattern(bytes, body, fillType, version) {
  if (fillType === 7 || fillType === 8) {
    if (body + 27 > bytes.length) return null;
    const prefixes = findColorPrefixes(bytes, body + 20);
    /** @type {(Color|null)[]} */
    const inks = [];
    for (const prefix of prefixes.slice(0, 2)) {
      const decoded = decodeColorBlock(bytes, prefix + COLOR_PREFIX.length);
      inks.push(decoded ? decoded.color : null);
    }
    if (inks.length === 0) {
      // No prefixes: the inks sit at the fixed offsets of the plain layout
      // (colour block, then 10 reserved bytes — 31 from Corel 16 on).
      const first = decodeColorBlock(bytes, body + 33);
      if (first) {
        inks.push(first.color);
        const second = decodeColorBlock(bytes, body + 33 + COLOR_BLOCK_SIZE + (version >= 1600 ? 31 : 10));
        inks.push(second ? second.color : null);
      }
    }
    return {
      id: u32(bytes, body + 8),
      kind: 'two-color',
      widthMm: i32(bytes, body + 12) / 10000,
      heightMm: i32(bytes, body + 16) / 10000,
      rowOffsetPct: u16(bytes, body + 24) / 100,
      flags: bytes[body + 26],
      color1: inks[0] ?? null,
      color2: inks[1] ?? null,
    };
  }
  // Types 9 (bitmap), 10 (full-colour vector), 11 (texture): skip the
  // optional sub-records, then the geometry, then the tile is named again.
  let pos = body;
  for (;;) {
    if (pos + 4 > bytes.length) return null;
    const tag = u32(bytes, pos);
    if (tag === 0x640) pos += 8 + u32(bytes, pos + 4);
    else if (tag === 0x514) pos += 8;
    else break;
  }
  if (pos + 37 > bytes.length) return null;
  return {
    id: u32(bytes, pos + 36),
    kind: fillType === 10 ? 'vector' : fillType === 11 ? 'texture' : 'bitmap',
    widthMm: u32(bytes, pos + 4) / 10000,
    heightMm: u32(bytes, pos + 8) / 10000,
    rowOffsetPct: u16(bytes, pos + 16) / 100,
    flags: bytes[pos + 18],
    color1: null,
    color2: null,
  };
}

/**
 * Structured record of the X5+ layout.
 *
 * @param {Uint8Array} bytes
 * @returns {FildPayload|null} `null` when the record does not follow the layout
 */
function decodeModern(bytes) {
  const header = findModernHeader(bytes);
  if (!header) return null;
  const fillId = u32(bytes, 0);
  const { version, fillType, body } = header;
  if (fillType === 0) {
    return { fillId, typeTag: version, guid: null, color: null, isEmpty: true, fillType, gradient: null };
  }
  if (fillType === 1) {
    const prefixes = findColorPrefixes(bytes, body);
    if (prefixes.length === 0) return null;
    const decoded = decodeColorBlock(bytes, prefixes[0] + COLOR_PREFIX.length);
    if (!decoded) return null;
    return {
      fillId,
      typeTag: version,
      guid: null,
      color: decoded.color,
      isEmpty: false,
      fillType,
      gradient: null,
      model: colorModelName(decoded.model),
      spotIndex: decoded.spot ? decoded.spot.index : null,
      spotTint: decoded.spot ? decoded.spot.tint : null,
    };
  }
  if (fillType === 2) {
    const gradient = decodeGradient(bytes, body + 8);
    if (!gradient) return null;
    return {
      fillId,
      typeTag: version,
      guid: null,
      color: gradient.stops[0]?.color ?? null,
      isEmpty: false,
      fillType,
      gradient,
      model: null,
    };
  }
  if (fillType === 7 || fillType === 8 || fillType === 9 || fillType === 10 || fillType === 11) {
    const pattern = decodeModernPattern(bytes, body, fillType, version);
    if (pattern) {
      return {
        fillId,
        typeTag: version,
        guid: null,
        // The background ink doubles as the flat colour for consumers that
        // cannot tile; it is what the shape shows where the tile is empty.
        color: pattern.color2 ?? null,
        isEmpty: false,
        fillType,
        gradient: null,
        pattern,
      };
    }
  }
  // The remaining types keep their type so the caller can report them, but
  // carry nothing this decoder understands.
  return { fillId, typeTag: version, guid: null, color: null, isEmpty: true, fillType, gradient: null };
}

/**
 * Two-colour pattern of the pre-X5 positional layout (`u32 id`, `u16 type`
 * at offset 4): the tile id and geometry lead, the two inks follow as plain
 * colour blocks with no marker in front of them.
 *
 * @param {Uint8Array} bytes
 * @returns {{fillType: number, pattern: FildPattern}|null}
 */
function decodeLegacyPattern(bytes) {
  if (bytes.length < 52) return null;
  const fillType = u16(bytes, 4);
  if (fillType !== 7) return null;
  const first = decodeColorBlock(bytes, 28);
  const second = decodeColorBlock(bytes, 28 + COLOR_BLOCK_SIZE);
  return {
    fillType,
    pattern: {
      id: u32(bytes, 8),
      kind: 'two-color',
      widthMm: i32(bytes, 12) / 10000,
      heightMm: i32(bytes, 16) / 10000,
      rowOffsetPct: u16(bytes, 24) / 100,
      flags: bytes[26],
      color1: first ? first.color : null,
      color2: second ? second.color : null,
    },
  };
}

/**
 * A `bmpf` chunk: the 1-bit tile a two-colour pattern fill recolours.
 *
 * ```text
 * 0x00 u32 pattern_id
 * 0x04 BITMAPINFOHEADER (40 bytes): width, height, planes, bpp = 1,
 *      compression, image size — then the rows, 1 bit per pixel,
 *      most-significant bit first, each row padded to a whole byte.
 * ```
 *
 * The pixel rows are the last `image size` bytes of the chunk. Rows are
 * returned top-down (BMP stores them bottom-up), ready to paint.
 *
 * @param {Uint8Array} bytes chunk payload
 * @returns {{id: number, width: number, height: number, bits: Uint8Array}|null}
 *   `bits` holds one byte per row of the packed 1-bit data, top row first
 */
export function decodeBmpf(bytes) {
  if (!bytes || bytes.length < 28) return null;
  if (u32(bytes, 4) !== 40) return null;
  const width = u32(bytes, 8);
  const height = u32(bytes, 12);
  const bpp = u16(bytes, 18);
  const dataSize = u32(bytes, 24);
  if (bpp !== 1 || width === 0 || height === 0 || width > 4096 || height > 4096) return null;
  if (dataSize === 0 || dataSize > bytes.length) return null;
  const rowBytes = Math.ceil(width / 8);
  if (dataSize < rowBytes * height) return null;
  const stored = bytes.subarray(bytes.length - dataSize);
  const bits = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    bits.set(stored.subarray((height - 1 - y) * rowBytes, (height - y) * rowBytes), y * rowBytes);
  }
  return { id: u32(bytes, 0), width, height, bits };
}

/**
 * Decode a `fild` payload.
 *
 * @param {Uint8Array} bytes
 * @returns {FildPayload}
 */
export function decodeFild(bytes) {
  if (bytes.length < 8) throw new BinaryError(`fild payload too small: ${bytes.length} bytes`);
  const fillId = u32(bytes, 0);
  if (bytes.length < 12) {
    // `id + u16 type + u16 pad`: an explicit "no fill" style.
    return { fillId, typeTag: 0, guid: null, color: null, isEmpty: true };
  }
  const modern = decodeModern(bytes);
  if (modern) return modern;

  const typeTag = u32(bytes, 4);
  const guidSize = u32(bytes, 8);
  const guid = guidSize === 16 && bytes.length >= 28 ? bytes.slice(12, 28) : null;

  const legacy = decodeLegacySolid(bytes);
  if (legacy) {
    return { fillId, typeTag: legacy.fillType, guid: null, color: legacy.color, isEmpty: false };
  }
  const legacyPattern = decodeLegacyPattern(bytes);
  if (legacyPattern) {
    return {
      fillId,
      typeTag,
      guid: null,
      color: legacyPattern.pattern.color2 ?? null,
      isEmpty: false,
      fillType: legacyPattern.fillType,
      pattern: legacyPattern.pattern,
    };
  }
  const rawRiff = decodeRawRiffSolid(bytes);
  if (rawRiff) {
    return {
      fillId,
      typeTag,
      guid: null,
      color: rawRiff.color,
      isEmpty: false,
      fillType: rawRiff.fillType,
      model: colorModelName(u16(bytes, 8)),
    };
  }
  if (bytes.length <= 48) {
    return { fillId, typeTag, guid, color: null, isEmpty: true };
  }
  // Last resort for records whose header sits elsewhere: the oldest layout
  // puts the colour block right after a `01 0C 00 00` marker.
  const at = findSolidColorOffset(bytes);
  const decoded = at >= 0 ? decodeColorBlock(bytes, at) : null;
  return {
    fillId,
    typeTag,
    guid,
    color: decoded ? decoded.color : null,
    isEmpty: false,
    model: decoded ? colorModelName(decoded.model) : null,
  };
}

/**
 * Locate a colour block by its `01 0C 00 00` marker.
 *
 * Only a fallback: the structured walk above knows where the block is. This
 * survives for records written by Corel versions whose header the structured
 * walk rejects (old `fild` variants keep the marker in front of the colour).
 *
 * @param {Uint8Array} bytes
 * @returns {number} offset of the `u16` model, or -1
 */
function findSolidColorOffset(bytes) {
  const NEEDLE = [0x01, 0x0c, 0x00, 0x00];
  for (let i = 0; i + NEEDLE.length + 1 + COLOR_BLOCK_SIZE <= bytes.length; i += 1) {
    if (
      bytes[i] === NEEDLE[0] &&
      bytes[i + 1] === NEEDLE[1] &&
      bytes[i + 2] === NEEDLE[2] &&
      bytes[i + 3] === NEEDLE[3]
    ) {
      const decoded = decodeColorBlock(bytes, i + 5);
      if (decoded && colorModelName(decoded.model) !== `model-${decoded.model}`) return i + 5;
    }
  }
  return -1;
}

/**
 * Patch the colour of a `fild` blob in place.
 *
 * Only the four value bytes change; the model, GUID, header and any gradient
 * stops are preserved, so the record round-trips byte-identically apart from
 * the colour. `channels` are 0..255 and are written back in whatever scale the
 * record already uses: a `CMYK100` record keeps 0..100, a `CMYK255` record
 * keeps 0..255.
 *
 * @param {Uint8Array} bytes
 * @param {[number, number, number, number]} channels
 */
export function patchFildCmyk(bytes, channels) {
  const at = solidColorOffsetForPatch(bytes);
  if (at < 0) throw new BinaryError('no solid colour block found in fild payload');
  const decoded = decodeColorBlock(bytes, at);
  const model = decoded ? decoded.model : 3;
  const scale = model === 1 || model === 2 || model === 0x15 ? 100 / 255 : 1;
  const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packed =
    Math.round(channels[0] * scale) |
    (Math.round(channels[1] * scale) << 8) |
    (Math.round(channels[2] * scale) << 16) |
    (Math.round(channels[3] * scale) << 24);
  value.setUint32(at + 8, packed >>> 0, true);
}

/**
 * @param {Uint8Array} bytes
 * @returns {number} offset of the colour block that {@link patchFildCmyk} may rewrite
 */
function solidColorOffsetForPatch(bytes) {
  if (bytes.length >= 0x0e && u32(bytes, 4) >= 1300 && u16(bytes, 12) === 1) {
    const at = solidColorOffset(bytes);
    if (at + COLOR_BLOCK_SIZE <= bytes.length) return at;
  }
  if (bytes.length >= 28 && u16(bytes, 4) === 1 && u16(bytes, 6) === 0) return 16;
  return findSolidColorOffset(bytes);
}
