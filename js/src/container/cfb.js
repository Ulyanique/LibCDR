/**
 * Minimal OLE2 Compound File (CFB, [MS-CFB]) reader — just enough to open
 * the `ole2` storages CorelDRAW keeps for embedded OLE objects and pull
 * their streams out. The header/DIFAT/FAT/directory walk follows the spec;
 * the red-black tree sibling pointers are ignored because callers look
 * streams up by name, not by tree order.
 *
 * What lives in a CDR `ole2` chunk (verified on two CorelDRAW X4 business
 * cards): a storage `Embedding N` whose `CONTENTS` stream is the native
 * object (a Photoshop PSD, magic `8BPS`) and whose `\x02OlePres000`
 * stream is the presentation Corel itself draws — a metafile carrying a
 * plain DIB of the artwork (900 × 500 @ 24 bpp for a 90 × 50 mm card).
 *
 * @module container/cfb
 */

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const END_OF_CHAIN = 0xfffffffe;
const FREE_SECTOR = 0xffffffff;

/** @param {Uint8Array} bytes @param {number} at */
function u16(bytes, at) {
  return bytes[at] | (bytes[at + 1] << 8);
}
/** @param {Uint8Array} bytes @param {number} at */
function u32(bytes, at) {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

/**
 * Parse a compound file into its streams.
 *
 * @param {Uint8Array} bytes
 * @returns {Map<string, Uint8Array>|null} stream contents by full path
 *   (`Embedding 7/CONTENTS`), or `null` when the bytes are not a CFB or
 *   the chains are broken. Directory-only entries are omitted.
 */
export function parseCompoundFile(bytes) {
  if (!bytes || bytes.length < 512) return null;
  for (let i = 0; i < 8; i += 1) if (bytes[i] !== CFB_MAGIC[i]) return null;

  const major = u16(bytes, 26);
  const sectorSize = 1 << u16(bytes, 30);
  const miniSectorSize = 1 << u16(bytes, 32);
  if (sectorSize < 128 || sectorSize > 65536 || (major === 3 && sectorSize !== 512)) return null;
  const miniCutoff = u32(bytes, 56);
  const firstMiniFatSector = u32(bytes, 60);
  const numMiniFatSectors = u32(bytes, 64);
  const firstDifatSector = u32(bytes, 68);
  const numDifatSectors = u32(bytes, 72);
  const firstDirSector = u32(bytes, 48);

  /** @param {number} sector */
  const sectorAt = (sector) => {
    const at = (sector + 1) * sectorSize;
    return at + sectorSize <= bytes.length ? bytes.subarray(at, at + sectorSize) : null;
  };

  // DIFAT: 109 entries in the header, then a chain of extension sectors.
  /** @type {number[]} */
  const fatSectors = [];
  for (let i = 0; i < 109; i += 1) {
    const sector = u32(bytes, 76 + i * 4);
    if (sector !== FREE_SECTOR) fatSectors.push(sector);
  }
  let difatNext = firstDifatSector;
  for (let n = 0; n < numDifatSectors && difatNext < END_OF_CHAIN; n += 1) {
    const sector = sectorAt(difatNext);
    if (!sector) break;
    const per = sectorSize / 4 - 1;
    for (let i = 0; i < per; i += 1) {
      const entry = u32(sector, i * 4);
      if (entry !== FREE_SECTOR) fatSectors.push(entry);
    }
    difatNext = u32(sector, per * 4);
  }

  // FAT.
  /** @type {number[]} */
  const fat = [];
  for (const sector of fatSectors) {
    const data = sectorAt(sector);
    if (!data) continue;
    for (let i = 0; i + 4 <= data.length; i += 4) fat.push(u32(data, i));
  }
  if (fat.length === 0) return null;

  /**
   * @param {number} start
   * @param {number} [size]
   * @returns {Uint8Array}
   */
  const readChain = (start, size) => {
    /** @type {Uint8Array[]} */
    const parts = [];
    let sector = start;
    const seen = new Set();
    while (sector < END_OF_CHAIN && !seen.has(sector)) {
      seen.add(sector);
      const data = sectorAt(sector);
      if (!data) break;
      parts.push(data);
      sector = fat[sector] ?? END_OF_CHAIN;
    }
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return size === undefined ? out : out.subarray(0, size);
  };

  // Directory: a stream of 128-byte entries; names are UTF-16LE.
  const dirBytes = readChain(firstDirSector);
  /**
   * @typedef {object} DirEntry
   * @property {string} name
   * @property {number} type 1 storage, 2 stream, 5 root
   * @property {number} left
   * @property {number} right
   * @property {number} child
   * @property {number} start
   * @property {number} size
   */
  /** @type {DirEntry[]} */
  const entries = [];
  for (let at = 0; at + 128 <= dirBytes.length; at += 128) {
    const nameLength = u16(dirBytes, at + 64);
    if (nameLength < 2 || nameLength > 64) {
      entries.push({ name: '', type: 0, left: 0, right: 0, child: 0, start: 0, size: 0 });
      continue;
    }
    let name = '';
    for (let k = 0; k < nameLength - 2; k += 2) {
      name += String.fromCharCode(dirBytes[at + k] | (dirBytes[at + k + 1] << 8));
    }
    entries.push({
      name,
      type: dirBytes[at + 66],
      left: u32(dirBytes, at + 68),
      right: u32(dirBytes, at + 72),
      child: u32(dirBytes, at + 76),
      start: u32(dirBytes, at + 116),
      size: u32(dirBytes, at + 120) | (major === 4 ? u32(dirBytes, at + 124) * 2 ** 32 : 0),
    });
  }
  const root = entries.find((entry) => entry.type === 5);

  // Mini stream: the root entry's chain holds every small stream's bytes.
  /** @type {number[]} */
  const miniFat = [];
  if (root && numMiniFatSectors > 0 && firstMiniFatSector < END_OF_CHAIN) {
    const chain = readChain(firstMiniFatSector, numMiniFatSectors * sectorSize);
    for (let i = 0; i + 4 <= chain.length; i += 4) miniFat.push(u32(chain, i));
  }
  const miniStream = root ? readChain(root.start, root.size) : new Uint8Array(0);
  /**
   * @param {DirEntry} entry
   * @returns {Uint8Array}
   */
  const readStream = (entry) => {
    if (entry.size >= miniCutoff || miniFat.length === 0) return readChain(entry.start, entry.size);
    /** @type {Uint8Array[]} */
    const parts = [];
    let sector = entry.start;
    const seen = new Set();
    while (sector < END_OF_CHAIN && !seen.has(sector)) {
      seen.add(sector);
      const at = sector * miniSectorSize;
      if (at >= miniStream.length) break;
      parts.push(miniStream.subarray(at, Math.min(miniStream.length, at + miniSectorSize)));
      sector = miniFat[sector] ?? END_OF_CHAIN;
    }
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out.subarray(0, entry.size);
  };

  // Full paths by walking the storage tree (child/sibling links).
  /** @type {Map<string, Uint8Array>} */
  const streams = new Map();
  /**
   * @param {number} entryId
   * @param {string} prefix
   * @param {Set<number>} seen
   */
  const visit = (entryId, prefix, seen) => {
    if (entryId >= entries.length || seen.has(entryId)) return;
    seen.add(entryId);
    const entry = entries[entryId];
    visit(entry.left, prefix, seen);
    visit(entry.right, prefix, seen);
    if (!entry.name) return;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.type === 2) streams.set(path, readStream(entry));
    if (entry.type === 1 || entry.type === 5) visit(entry.child, path === 'Root Entry' ? '' : path, new Set());
  };
  if (root) {
    const rootId = entries.indexOf(root);
    streams.clear();
    // Root's own subtree hangs off its child pointer; siblings of the root
    // do not exist, so seed from the child under an empty prefix.
    visit(root.child, '', new Set([rootId]));
  }
  return streams;
}

/**
 * Carve the first plausible embedded DIB (a `BITMAPINFOHEADER` pixel array)
 * out of an OLE presentation stream. Presentations are metafiles, and the
 * artwork a viewer shows is the `StretchDIBits` payload inside them, so the
 * scan validates the header hard: 40-byte header, one plane, an uncompressed
 * 24/32-bpp image whose rows fit in what remains of the stream.
 *
 * @param {Uint8Array} bytes presentation stream (`\x02OlePres000`)
 * @returns {{width: number, height: number, bitsPerPixel: number, stride: number, pixelBytes: number, pixels: Uint8Array, topDown: boolean}|null}
 */
export function extractOlePresentationBitmap(bytes) {
  if (!bytes || bytes.length < 54) return null;
  for (let at = 0; at + 52 <= bytes.length; at += 1) {
    if (u32(bytes, at) !== 40) continue;
    const width = u32(bytes, at + 4);
    const rawHeight = /** @type {number} */ (
      (bytes[at + 8] | (bytes[at + 9] << 8) | (bytes[at + 10] << 16) | (bytes[at + 11] << 24)) | 0
    );
    const planes = u16(bytes, at + 12);
    const bitsPerPixel = u16(bytes, at + 14);
    const compression = u32(bytes, at + 16);
    const height = Math.abs(rawHeight);
    if (planes !== 1 || compression !== 0) continue;
    if (bitsPerPixel !== 24 && bitsPerPixel !== 32) continue;
    if (width < 1 || width > 32768 || height < 1 || height > 32768) continue;
    const stride = Math.ceil((width * bitsPerPixel) / 32) * 4;
    const pixelBytes = stride * height;
    const pixelsAt = at + 40;
    if (pixelsAt + pixelBytes > bytes.length) continue;
    return {
      width,
      height,
      bitsPerPixel,
      stride,
      pixelBytes,
      pixels: bytes.subarray(pixelsAt, pixelsAt + pixelBytes),
      topDown: rawHeight < 0,
    };
  }
  return null;
}
