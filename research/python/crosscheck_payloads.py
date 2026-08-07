#!/usr/bin/env python3
"""Cross-check remaining payload decoders (stlt/spnd/txsm/trfd) against the corpus.

Mirrors the Rust decoders in cdr-dat so the two implementations cross-check:
- stlt: u32 font size @124 -> pt = raw*72/254000 (re19=12pt, re20=36pt)
- spnd: immediate size-16 descriptor (value from offset field)
- txsm: story string (authoritative decoder is Rust; this heuristic finds the
  longest printable ASCII/UTF-16 run in the blob tail)
- trfd: 6xf64 affine matrix @0x28 -> rotation_deg / scale
"""
import glob
import re
import struct
import sys

import decode_payloads as m

OUTLINE_UP = 254000.0 / 72.0


def decode_stlt(blob):
    if len(blob) < 128:
        return None
    v = struct.unpack_from("<I", blob, 124)[0]
    if 3000 <= v <= 1_200_000:
        return {"raw": v, "pt": round(v / OUTLINE_UP, 2)}
    return None


def decode_trfd(blob):
    if len(blob) < 0x28 + 48:
        return None
    vals = struct.unpack_from("<6d", blob, 0x28)
    xx, xy, tx, yx, yy, ty = vals
    if not all(v == v for v in vals):  # NaN check
        return None
    import math
    rot = math.degrees(math.atan2(yx, xx))
    sx = math.hypot(xx, yx)
    sy = math.hypot(xy, yy)
    return {
        "tx_mm": round(tx / 10000, 2),
        "ty_mm": round(ty / 10000, 2),
        "rot_deg": round(rot, 2),
        "sx": round(sx, 3),
        "sy": round(sy, 3),
    }


def decode_txsm(blob):
    # story string: find a printable ASCII run in the tail
    runs = re.findall(rb"[\x20-\x7e]{2,}", blob)
    if not runs:
        return None
    best = max(runs, key=len)
    s = best.decode("ascii")
    if len(s) < 2:
        return None
    # skip obvious JSON-ish long runs
    if any(k in s for k in ("color", "outline", "width", "font", "USER", "0000")):
        return None
    return s[:60]


def main():
    pat = sys.argv[1] if len(sys.argv) > 1 else "samples/re*.cdr"
    for p in sorted(glob.glob(pat)):
        try:
            fl, streams, root = m.load(p)
        except Exception:
            continue
        if root is None or root[:4] != b"RIFF":
            continue
        chunks = m.walk_riff(root)
        stlt, trfd, txsm, spnd = [], [], [], []
        for cc, off, sz in chunks:
            if sz != 16:
                continue
            rec = struct.unpack_from("<IIII", root, off)
            if cc == "stlt":
                tgt = m.resolve(rec, fl, streams)
                if tgt[0] not in (None, "immediate"):
                    d = decode_stlt(tgt[1])
                    if d:
                        stlt.append(d)
            elif cc == "trfd":
                tgt = m.resolve(rec, fl, streams)
                if tgt[0] not in (None, "immediate"):
                    d = decode_trfd(tgt[1])
                    if d:
                        trfd.append(d)
            elif cc == "txsm":
                tgt = m.resolve(rec, fl, streams)
                if tgt[0] not in (None, "immediate"):
                    s = decode_txsm(tgt[1])
                    if s:
                        txsm.append(s)
            elif cc == "spnd":
                if rec[0] == 0xFFFFFFFF:
                    spnd.append(rec[2])
        rows = []
        if stlt:
            seen = set()
            for d in stlt:
                if d["raw"] in seen:
                    continue
                seen.add(d["raw"])
                rows.append(f"stlt fontsize={d['raw']} ({d['pt']}pt)")
        if spnd:
            rows.append(f"spnd values={sorted(set(spnd))[:3]}")
        if txsm:
            seen = set()
            for s in txsm:
                if s in seen:
                    continue
                seen.add(s)
                rows.append(f"txsm text={s!r}")
        if trfd:
            seen = set()
            for d in trfd:
                key = (d["tx_mm"], d["ty_mm"], d["rot_deg"])
                if key in seen:
                    continue
                seen.add(key)
                rows.append(f"trfd tx={d['tx_mm']}mm ty={d['ty_mm']}mm rot={d['rot_deg']}deg sx={d['sx']} sy={d['sy']}")
            rows = rows[:4]
        if rows:
            print(f"\n===== {p.split('/')[-1]} =====")
            for r in rows:
                print(f"  {r}")


if __name__ == "__main__":
    main()
