#!/usr/bin/env python3
"""Typed DAT writer prototype: patch fild / outl payloads in place.

Mirrors the surgical-edit model used by the Rust decoders (cdr_dat::decode_fild /
decode_outl and the existing encode_bbox / patch_trfd_matrix): decode a
referenced stream slice, modify the known field, encode back by patching only
the known bytes and preserving the header/tail.

The on-disk byte layout of the record is NOT changed — only the targeted field
bytes, so the resulting stream remains byte-identical apart from the edited
field. This is the foundation a future Rust `encode_fild` / `encode_outl` should
follow (see docs/FormatNotes.md, knowledge/CH00006/CH00007/CH00026).

Usage:
    python3 research/python/payload_roundtrip.py 'samples/re*.cdr' [--fill 12,34,56,78] [--outl-width 3000]
"""
import argparse
import glob
import struct
import zipfile

import decode_payloads as m

OUTLINE_UP = 254000.0 / 72.0


def find_fild_cmyk_offset(blob):
    """Return the byte offset of the 4 CMYK channel bytes in a solid fild blob."""
    for i in range(len(blob) - 12):
        if blob[i:i+4] == bytes([0x01, 0x0C, 0x00, 0x00]):
            ca = i + 4 + 9
            if blob[ca+4:ca+6] == bytes([0x07, 0x10]):
                return ca
    return None


def find_outl_width_offset(blob):
    for i in range(len(blob) - 22):
        if blob[i:i+8] == bytes([0x01, 0, 0, 0, 0x82, 0, 0, 0]):
            wa = i + 8 + 4 + 2
            return wa
    return None


def find_outl_color_offset(blob):
    for i in range(len(blob) - 17):
        if blob[i:i+4] == bytes([0x01, 0x0C, 0x00, 0x00]) and blob[i+7] == 0x05:
            return i + 4 + 2 + 2 + 5
    return None


def patch_fild(blob, cmyk):
    off = find_fild_cmyk_offset(blob)
    if off is None:
        return None
    out = bytearray(blob)
    out[off:off+4] = bytes(cmyk)
    return bytes(out)


def patch_outl_width(blob, width_raw):
    off = find_outl_width_offset(blob)
    if off is None:
        return None
    out = bytearray(blob)
    out[off:off+4] = struct.pack("<I", width_raw)
    return bytes(out)


def patch_outl_color(blob, cmyk):
    off = find_outl_color_offset(blob)
    if off is None:
        return None
    out = bytearray(blob)
    out[off:off+4] = bytes(cmyk)
    return bytes(out)


def first_fild(outls, fills):
    return fills


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pattern")
    ap.add_argument("--fill", default=None, help="C,M,Y,K to set on first solid fild")
    ap.add_argument("--outl-width", type=int, default=None, help="outline width raw to set")
    ap.add_argument("--outl-color", default=None, help="C,M,Y,K to set on first stroked outl")
    args = ap.parse_args()

    for p in sorted(glob.glob(args.pattern)):
        fl, streams, root = m.load(p)
        if root is None or root[:4] != b"RIFF":
            continue
        chunks = m.walk_riff(root)
        fild_slices, outl_slices = [], []
        for cc, off, sz in chunks:
            if sz != 16:
                continue
            rec = struct.unpack_from("<IIII", root, off)
            tgt = m.resolve(rec, fl, streams)
            if tgt[0] in (None, "immediate"):
                continue
            if cc == "fild":
                fild_slices.append((tgt[0], tgt[1]))
            elif cc == "outl":
                outl_slices.append((tgt[0], tgt[1]))

        edited = 0
        if args.fill and fild_slices:
            # pick the first record that actually carries a solid CMYK offset
            solid = next(((s, b) for s, b in fild_slices
                          if find_fild_cmyk_offset(b) is not None), None)
            if solid is None:
                print(f"{p.split('/')[-1]:38s} (no solid fild to patch)")
                continue
            src, blob = solid
            new = patch_fild(blob, list(map(int, args.fill.split(","))))
            if new is not None:
                before = m.decode_fild(blob)
                after = m.decode_fild(new)
                # `new` is exactly the bytes that would replace `blob` in its
                # stream slice, so decoding it proves the write round-trips.
                print(f"{p.split('/')[-1]:38s} fild {src}: "
                      f"{before.get('color')} -> {after.get('color')}")
                edited += 1
        if args.outl_width is not None and outl_slices:
            src, blob = outl_slices[0]
            new = patch_outl_width(blob, args.outl_width)
            if new is not None:
                before = m.decode_outl(blob)
                after = m.decode_outl(new)
                print(f"{p.split('/')[-1]:38s} outl {src}: "
                      f"width {before.get('width_pt')}pt -> {after.get('width_pt')}pt "
                      f"(raw {before.get('width_raw')}->{after.get('width_raw')})")
                edited += 1
        if args.outl_color and outl_slices:
            for src, blob in outl_slices:
                new = patch_outl_color(blob, list(map(int, args.outl_color.split(","))))
                if new is not None and new != blob:
                    before = m.decode_outl(blob)
                    after = m.decode_outl(new)
                    print(f"{p.split('/')[-1]:38s} outl {src}: "
                          f"color {before.get('color')} -> {after.get('color')}")
                    edited += 1
                    break
        if not edited:
            print(f"{p.split('/')[-1]:38s} (no edit applied)")


if __name__ == "__main__":
    main()
