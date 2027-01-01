/** Bounded, provisional page-size argument inventory. Does not modify the model. */
/**
 * Inspect the CoreVersion >= 600 loda argument table for type 0x4aba, which libcdr treats as
 * page dimensions. Only a complete, unambiguous record is a candidate.
 * @param {Uint8Array} bytes
 */
export function inspectPageLoda(bytes) {
  const unresolved = (reason) => ({ status: 'unresolved', reason });
  if (bytes.length < 20) return unresolved('truncated-header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset) => view.getUint32(offset, true);
  const size = u32(0), count = u32(4), offsetsAt = u32(8), typesAt = u32(12), kind = u32(16);
  if (size !== bytes.length || count > 4096 || offsetsAt < 20 || typesAt < 20 ||
      offsetsAt > size || typesAt > size || count > Math.floor((size - offsetsAt) / 4) ||
      count > Math.floor((size - typesAt) / 4)) return unresolved('invalid-argument-table');
  const offsetsEnd = offsetsAt + count * 4, typesEnd = typesAt + count * 4;
  if (count && offsetsAt < typesEnd && typesAt < offsetsEnd) return unresolved('overlapping-argument-tables');
  /** @type {{type: number, offset: number}[]} */
  const args = [];
  for (let i = 0; i < count; i++) {
    const offset = u32(offsetsAt + i * 4);
    const type = u32(typesAt + (count - 1 - i) * 4);
    if (offset < Math.max(offsetsEnd, typesEnd) || offset > size) return unresolved('invalid-argument-offset');
    args.push({ type, offset });
  }
  const pageArgs = args.filter((entry) => entry.type === 0x4aba);
  if (pageArgs.length === 0) return { status: 'no-page-size-argument', kind, args };
  if (pageArgs.length !== 1) return unresolved('ambiguous-page-size-argument');
  const offset = pageArgs[0].offset;
  if (offset > size - 8 || args.some((entry) => entry !== pageArgs[0] && entry.offset >= offset && entry.offset < offset + 8)) {
    return unresolved('truncated-or-overlapping-page-size');
  }
  const widthRaw = view.getInt32(offset, true), heightRaw = view.getInt32(offset + 4, true);
  if (widthRaw <= 0 || heightRaw <= 0) return unresolved('invalid-page-size');
  return { status: 'candidate', kind, args, widthRaw, heightRaw,
    widthMm: widthRaw / 10000, heightMm: heightRaw / 10000 };
}

