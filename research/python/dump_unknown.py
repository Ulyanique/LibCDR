#!/usr/bin/env python3
"""Dump the as-yet-undecoded leaf FourCCs (flgs/spid/obbx/usdn/ftil/bmp/lnkt)
of MODERN CDR samples so their structure can be reverse-engineered.

For each object subtree it prints the size-16 indirection target (stream/size)
and a small hex + raw view. Used to close the modern-format coverage gaps.

Usage:
    python3 research/python/dump_unknown.py 'samples/re*.cdr' [--fourcc flgs]
"""
import glob
import struct
import sys

import decode_payloads as m

TARGETS = {"flgs", "spid", "obbx", "usdn", "ftil", "bmp ", "lnkt"}


def walk(data, base, end, depth, path, out, limit=16):
    i = base
    while i + 8 <= end:
        fourcc = data[i:i+4].decode("latin1")
        (size,) = struct.unpack_from("<I", data, i + 4)
        if i + 8 + size > end:
            break
        if fourcc in ("RIFF", "LIST"):
            form = data[i+8:i+12].decode("latin1")
            if depth < limit:
                walk(data, i + 12, i + 8 + size, depth + 1, path + "/" + form, out, limit)
            i += 8 + size + (size & 1)
        else:
            out.append((path + "/" + fourcc.strip(), i + 8, size))
            i += 8 + size + (size & 1)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    fourcc_filter = None
    if "--fourcc" in sys.argv:
        fourcc_filter = sys.argv[sys.argv.index("--fourcc") + 1]
    pat = args[0] if args else "samples/re*.cdr"

    for p in sorted(glob.glob(pat)):
        try:
            fl, streams, root = m.load(p)
        except Exception:
            continue
        if root is None or root[:4] != b"RIFF":
            continue
        if root[8:12] != b"CDRT":
            continue
        items = []
        walk(root, 12, len(root), 0, "", items)
        # group by (fourcc, path)
        groups = {}
        for path, off, size in items:
            leaf = path.rsplit("/", 1)[-1]
            if fourcc_filter and leaf != fourcc_filter:
                continue
            groups.setdefault(leaf, []).append((path, off, size))
        for leaf in sorted(groups):
            print(f"\n##### {p.split('/')[-1]}  :: {leaf}  (n={len(groups[leaf])})")
            for path, off, size in groups[leaf][:4]:
                # resolve indirection
                rec = None
                if size == 16 and off + 16 <= len(root):
                    rec = struct.unpack_from("<IIII", root, off)
                    tgt = m.resolve(rec, fl, streams)
                    if tgt[0] == "immediate":
                        desc = f"immediate size={tgt[1]} value={tgt[2]}"
                        print(f"  {path:55s} {desc}")
                        continue
                    payload = tgt[1]
                    print(f"  {path:55s} stream={tgt[0]} size={len(payload)}")
                    print(f"      hex={payload[:40].hex()}")
                    if fourcc_filter in ("flgs", "spid", "usdn", "obbx"):
                        print(f"      raw={payload[:32]}")
                else:
                    payload = root[off:off+min(size, 40)]
                    print(f"  {path:55s} size={size} hex={payload.hex()}")


if __name__ == "__main__":
    main()
