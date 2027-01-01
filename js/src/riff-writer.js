/**
 * Structural RIFF writer.
 *
 * The parser in {@link import('./riff.js')} is deliberately tolerant and keeps
 * every observed chunk, including ones whose declared size disagrees with the
 * buffer. This module turns such a tree back into bytes: it measures the
 * children of every `RIFF` / `LIST` container and writes the sizes that the
 * *tree* implies, so chunks can be added, removed or replaced.
 *
 * Two rules keep edited documents honest:
 *
 * 1. Leaf payloads are copied verbatim; nothing is decoded and re-encoded.
 * 2. `serializeRiff` writes zero padding. `serializeRiffFile` attempts to reuse
 *    original padding and rejects the result if it is not byte-identical.
 *
 * Converting a parsed chunk to a `RiffNode` retains only parsed children and
 * leaf payloads, not unparsed container bytes or original padding. Rebuilding
 * such a node tree can therefore discard data; callers must check explicitly.
 *
 * @module riff-writer
 */

import { fourccAt } from './binary/reader.js';
import { EditError } from './errors.js';

/**
 * Writer-friendly copy of a RIFF chunk.
 *
 * @typedef {object} RiffNode
 * @property {string} id raw fourcc, spaces preserved (`'obj '`)
 * @property {string|null} [formType] form/list type, `null` for plain leaves
 * @property {Uint8Array} [payload] leaf payload (containers have `children`)
 * @property {RiffNode[]} [children]
 */

/**
 * Convert a parsed chunk (and its subtree) into a writer node.
 *
 * @param {import('./riff.js').RiffChunk} chunk
 * @param {Uint8Array} bytes buffer the chunk was parsed from
 * @returns {RiffNode}
 */
export function toRiffNode(chunk, bytes) {
  if (chunk.kind === 'leaf') {
    return {
      id: chunk.id,
      payload: bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.dataLength),
    };
  }
  return {
    id: chunk.id,
    formType: chunk.formType ?? null,
    children: chunk.children.map((child) => toRiffNode(child, bytes)),
  };
}

/**
 * @param {RiffNode} node
 * @returns {number} serialized length including the pad byte
 */
function nodeLength(node) {
  const body = node.children ? childrenLength(node.children) : (node.payload?.length ?? 0);
  const header = node.formType ? 12 : 8;
  return header + body + (body % 2);
}

/**
 * @param {RiffNode[]} children
 * @returns {number}
 */
function childrenLength(children) {
  let total = 0;
  for (const child of children) total += nodeLength(child);
  return total;
}

/**
 * Serialize one node.
 *
 * @param {RiffNode} node
 * @returns {Uint8Array}
 */
export function serializeRiffNode(node) {
  const declared = node.children ? childrenLength(node.children) : (node.payload?.length ?? 0);
  // RIFF and LIST sizes include the four-character form type.
  const size = node.formType ? declared + 4 : declared;
  const header = node.formType ? 12 : 8;
  const total = header + declared + (declared % 2);
  const out = new Uint8Array(total);
  for (let i = 0; i < 4; i += 1) out[i] = node.id.charCodeAt(i) & 0xff;
  new DataView(out.buffer).setUint32(4, size, true);
  let at = header;
  if (node.formType) {
    for (let i = 0; i < 4; i += 1) out[8 + i] = node.formType.charCodeAt(i) & 0xff;
  }
  if (node.children) {
    for (const child of node.children) {
      const bytes = serializeRiffNode(child);
      out.set(bytes, at);
      at += bytes.length;
    }
  } else if (node.payload) {
    out.set(node.payload, at);
  }
  // Trailing pad byte stays zero.
  return out;
}

/**
 * Serialize a whole tree.
 *
 * @param {RiffNode} root
 * @returns {Uint8Array}
 */
export function serializeRiff(root) {
  return serializeRiffNode(root);
}

/**
 * Re-serialize a parsed RIFF stream, preserving its original padding when
 * possible. Reject a byte-different result rather than dropping unparsed data.
 * This does not support indexed/headerless bodies; use the original bytes.
 *
 * @param {import('./riff.js').RiffFile} file
 * @returns {Uint8Array}
 */
export function serializeRiffFile(file) {
  const tree = toRiffNode(file.root, file.bytes);
  const out = serializeRiff(tree);
  // Copy the original pad bytes where the layout still matches.
  if (out.length === file.bytes.length) {
    for (let i = 0; i + 8 <= out.length; ) {
      const size = readU32(file.bytes, i + 4);
      const id = fourccAt(file.bytes, i);
      const isForm = id === 'RIFF' || id === 'LIST';
      const body = isForm ? size - 4 : size;
      const padAt = i + (isForm ? 12 : 8) + body;
      if (size === 0xffffffff) break;
      if (body % 2 === 1 && padAt < out.length) out[padAt] = file.bytes[padAt];
      if (isForm) {
        // Walk into the container; its children follow the form type.
        const childStart = i + 12;
        i = childStart;
        continue;
      }
      i += 8 + body + (body % 2);
    }
  }
  if (out.length !== file.bytes.length || out.some((byte, index) => byte !== file.bytes[index])) {
    throw new EditError('cannot serialize RIFF file without changing source bytes; parsed tree may be incomplete or indexed');
  }
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
function readU32(bytes, offset) {
  return (
    bytes[offset] |
    (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)
  ) >>> 0;
}

/**
 * Build a leaf node from a fourcc and payload.
 *
 * @param {string} id exactly four characters, padded with spaces if needed
 * @param {Uint8Array} payload
 * @returns {RiffNode}
 */
export function leafNode(id, payload) {
  return { id: padFourcc(id), payload };
}

/**
 * Build a container node.
 *
 * @param {string} id
 * @param {RiffNode[]} children
 * @param {string|null} [formType]
 * @returns {RiffNode}
 */
export function listNode(id, children, formType = null) {
  return { id: padFourcc(id), formType: formType ? padFourcc(formType) : null, children };
}

/**
 * @param {string} id
 * @returns {string}
 */
function padFourcc(id) {
  return id.length >= 4 ? id.slice(0, 4) : id.padEnd(4, ' ');
}
