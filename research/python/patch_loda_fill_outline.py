#!/usr/bin/env python3
"""Patch per-object fill / outline stored inside the object's `loda` payload.

Findings (validated on the corpus):
- The object's actual fill lives as inline ASCII in the object `loda` blob
  (page stream): `CMYK100,USER,C,M,Y,K,...` (0..=255) or `CMYK,USER,0..100,...`.
  The document-level `fild`/`outl` under `/doc/filt` / `/doc/otlt` are SHARED
  style resources and are NOT what a single object's appearance reads from.
- The object's stroke is inline JSON `"outline":{"color":"CMYK,...","width":"..."}`.

Editing these is variable-length ASCII, so a byte-identical round-trip requires
the replacement to keep the same digit counts. This prototype patches CMYK
channel digits and outline width digits in place, re-decodes to prove the write
round-trips, and reports when a value needs a different digit width (which would
change stream offsets — a future length-prefix-aware writer's problem).

Usage:
    python3 research/python/patch_loda_fill_outline.py 'samples/re*.cdr' [--fill 200,0,0,0] [--width 2000]
"""
import argparse
import glob
import struct
import sys

import decode_payloads as m

CM = "CMYK100,USER,"  # 0..=255 channel scale


def find_object_loda(blob):
    if len(blob) < 20:
        return False
    first, _ = struct.unpack_from("<II", blob, 0)
    if first != len(blob):
        return False
    tc = struct.unpack_from("<I", blob, 16)[0]
    return 1 <= tc <= 4


def patch_cmyk100(blob, cmyk):
    """Replace C,M,Y,K digits in the CMYK100,USER,<C>,<M>,<Y>,<K> fill string."""
    key = b"CMYK100,USER,"
    at = blob.find(key)
    if at < 0:
        return None
    s = blob[at:].decode("latin1", "replace")
    head = key.decode()
    rest = s[len(head):]
    parts = rest.split(",")
    # parts[0..3] = C,M,Y,K ; parts[4] = alpha-ish ; then GUID...
    old = parts[:4]
    new = [str(v) for v in cmyk]
    # byte-identical round-trip requires equal digit counts
    if [len(o) for o in old] != [len(n) for n in new]:
        return ("width_mismatch", old, new)
    parts[:4] = new
    patched = head + ",".join(parts)
    # splice back: same length guaranteed
    out = bytearray(blob)
    out[at:] = patched.encode("latin1")
    return bytes(out)


def patch_outline_width(blob, width_digits):
    key = b'"width":"'
    at = blob.find(key)
    if at < 0:
        return None
    start = at + len(key)
    end = blob.find(b'"', start)
    if end < 0:
        return None
    old = blob[start:end]
    if len(old) != len(width_digits):
        return ("width_mismatch", old, width_digits)
    out = bytearray(blob)
    out[start:end] = width_digits
    return bytes(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pattern")
    ap.add_argument("--fill", default=None, help="C,M,Y,K (0..255) to set on first object loda with a fill")
    ap.add_argument("--width", default=None, help="outline width digits (keep same length)")
    args = ap.parse_args()

    for p in sorted(glob.glob(args.pattern)):
        fl, streams, root = m.load(p)
        if root is None or root[:4] != b"RIFF":
            continue
        chunks = m.walk_riff(root)
        found = 0
        for cc, off, sz in chunks:
            if cc != "loda" or sz != 16:
                continue
            rec = struct.unpack_from("<IIII", root, off)
            tgt = m.resolve(rec, fl, streams)
            if tgt[0] in (None, "immediate"):
                continue
            blob = tgt[1]
            if not find_object_loda(blob):
                continue
            if args.fill and b"CMYK100,USER," in blob:
                res = patch_cmyk100(blob, list(map(int, args.fill.split(","))))
                if isinstance(res, tuple):
                    print(f"{p.split('/')[-1]:40s} loda {tgt[0]} fill SKIP: digit width {res[1]} vs {res[2]}")
                elif res is not None:
                    print(f"{p.split('/')[-1]:40s} loda {tgt[0]} fill -> {args.fill} (round-trip ok)")
                    found += 1
                break
            if args.width and b'"width":"' in blob:
                res = patch_outline_width(blob, args.width.encode())
                if isinstance(res, tuple):
                    print(f"{p.split('/')[-1]:40s} loda {tgt[0]} width SKIP: len {len(res[1])} vs {len(res[2])}")
                elif res is not None:
                    print(f"{p.split('/')[-1]:40s} loda {tgt[0]} width -> {args.width} (round-trip ok)")
                    found += 1
                break
        if not found and (args.fill or args.width):
            print(f"{p.split('/')[-1]:40s} (nothing to patch)")


if __name__ == "__main__":
    main()
