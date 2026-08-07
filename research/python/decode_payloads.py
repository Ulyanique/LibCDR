#!/usr/bin/env python3
"""Decode and validate payloads (fill / outline / text / font) across the corpus.

Resolves size-16 indirection records against content/dataFileList.dat, then
decodes the referenced stream slices. Used to cross-check and extend the
knowledge/ YAML notes and docs/FormatNotes.md.

Usage:
    python3 research/python/decode_payloads.py 'samples/re*.cdr'
"""
import glob
import struct
import zipfile
from pathlib import Path

OUTLINE_UP = 254000.0 / 72.0


def load(p):
    with zipfile.ZipFile(p) as z:
        names = z.namelist()
        fl = []
        for n in names:
            if n.endswith("dataFileList.dat"):
                raw = z.read(n).decode("utf-8", "replace")
                fl = [ln.strip() for ln in raw.splitlines() if ln.strip()]
                break
        streams = {}
        for n in names:
            for f in fl:
                if n.endswith("content/data/" + f):
                    streams[f] = z.read(n)
        root = None
        for n in names:
            if n.endswith("root.dat"):
                root = z.read(n)
        return fl, streams, root


def walk_riff(data, base=12, end=None, depth=0, limit=16):
    """Flatten all leaf chunks within [base, end)."""
    if end is None:
        end = len(data)
    out = []
    i = base
    while i + 8 <= end:
        fourcc = data[i:i+4].decode("latin1")
        (size,) = struct.unpack_from("<I", data, i + 4)
        if i + 8 + size > end:
            break
        if fourcc in ("RIFF", "LIST"):
            if depth < limit:
                out.extend(walk_riff(data, i + 12, i + 8 + size, depth + 1, limit))
            i += 8 + size + (size & 1)
            continue
        payload = i + 8
        out.append((fourcc, payload, size))
        i += 8 + size + (size & 1)
    return out


def resolve(rec, fl, streams):
    sid, size, offset, reserved = rec
    if sid == 0xFFFFFFFF:
        return "immediate", size, offset, reserved
    if sid < len(fl):
        f = fl[sid]
        buf = streams.get(f, b"")
        if offset + size <= len(buf):
            return f, buf[offset:offset+size]
        return f, b""
    return None, b""


def decode_color(blob):
    """CMYK after '01 0C 00 00' + '00 11 00 05 00 00 00 00 00' (solid fill)."""
    for i in range(len(blob) - 12):
        if blob[i:i+4] == bytes([0x01, 0x0C, 0x00, 0x00]):
            ca = i + 4 + 9
            if blob[ca+4:ca+6] == bytes([0x07, 0x10]):
                return blob[ca:ca+4]
    return None


def decode_outl(blob):
    """width u32 + scale u32 after '01 00 00 00 82 00 00 00 u32 u16'."""
    res = {}
    for i in range(len(blob) - 22):
        if blob[i:i+8] == bytes([0x01, 0, 0, 0, 0x82, 0, 0, 0]):
            wa = i + 8 + 4 + 2
            width = struct.unpack_from("<I", blob, wa)[0]
            scale = struct.unpack_from("<I", blob, wa + 4)[0]
            if scale == 100 and 100 <= width < 500_000:
                res["width_raw"] = width
                res["width_pt"] = round(width / OUTLINE_UP, 2)
                res["width_scale"] = scale
                break
    # stroke color
    for i in range(len(blob) - 17):
        if blob[i:i+4] == bytes([0x01, 0x0C, 0x00, 0x00]) and blob[i+7] == 0x05:
            ca = i + 4 + 2 + 2 + 5
            c = blob[ca:ca+4]
            if all(x == 0 for x in c) or 255 in c:
                res["color"] = c.hex()
                break
    return res


def decode_fild(blob):
    res = {}
    c = decode_color(blob)
    if c is not None:
        res["color"] = c.hex()
    if len(blob) <= 48:
        res["none"] = True
    return res


def _printable_runs(data, charset):
    runs = []
    cur = bytearray()
    for byte in data:
        if charset(byte):
            cur.append(byte)
        else:
            if len(cur) >= 2:
                runs.append(bytes(cur))
            cur.clear()
    if len(cur) >= 2:
        runs.append(bytes(cur))
    return runs


def decode_txsm(blob):
    """Best-effort story-string extraction: longest printable ASCII or UTF-16LE run.

    The Rust decoder cdr_dat::decode_txsm is authoritative; this is only a
    verification heuristic (the on-disk length prefix encoding is non-trivial,
    so we locate printable runs directly).
    """
    ascii_runs = [r.decode("ascii") for r in _printable_runs(
        blob, lambda b: 32 <= b < 127)]
    utf16 = _printable_runs(
        blob[::2] if blob[0] != 0 or len(blob) < 3 else blob,
        lambda b: 32 <= b < 127)
    utf16_runs = [r.decode("ascii") for r in utf16]

    def score(s):
        words = sum(1 for w in s.split() if len(w) >= 2)
        return (len(s), words, -s.count(" "))

    best = None
    for s in ascii_runs + utf16_runs:
        if len(s) > 1 and score(s) > (score(best) if best else (-1, -1, 1)):
            best = s
    if best and len(best) <= 200:
        return best
    return None


def analyze(path):
    print(f"\n===== {Path(path).name} =====")
    try:
        fl, streams, root = load(path)
    except Exception as e:
        print("  load error:", e)
        return
    if root is None:
        print("  no root.dat")
        return
    if root[:4] != b"RIFF":
        print("  not RIFF")
        return
    chunks = walk_riff(root)
    fills = []
    outls = []
    txsm = []
    for cc, off, sz in chunks:
        if sz != 16:
            continue
        rec = struct.unpack_from("<IIII", root, off)
        tgt = resolve(rec, fl, streams)
        if cc == "fild" and isinstance(tgt, tuple) and tgt[0] not in (None, "immediate"):
            d = decode_fild(tgt[1])
            if d:
                fills.append((tgt[0], d))
        elif cc == "outl" and isinstance(tgt, tuple) and tgt[0] not in (None, "immediate"):
            d = decode_outl(tgt[1])
            if d and ("width_raw" in d or "color" in d):
                outls.append((tgt[0], d))
        elif cc == "txsm" and isinstance(tgt, tuple) and tgt[0] not in (None, "immediate"):
            s = decode_txsm(tgt[1])
            if s:
                txsm.append(s)
    if fills:
        # dedupe
        seen = set()
        print("  fills:")
        for s, d in fills:
            key = repr(d)
            if key in seen:
                continue
            seen.add(key)
            print(f"    {s}: {d}")
    if outls:
        seen = set()
        print("  outlines (dedup):")
        for s, d in outls:
            key = (d.get("width_raw"), d.get("color"))
            if key in seen:
                continue
            seen.add(key)
            w = d.get("width_pt")
            print(f"    {s}: width={w}pt raw={d.get('width_raw')} color={d.get('color')}")
    # Note: story-string extraction is unreliable via byte-run heuristics; the
    # authoritative decoder is cdr_dat::decode_txsm. (Fill/outline above are
    # validated across the corpus; text is intentionally omitted here.)


def main():
    import sys
    pat = sys.argv[1] if len(sys.argv) > 1 else "samples/re*.cdr"
    for p in sorted(glob.glob(pat)):
        analyze(p)


if __name__ == "__main__":
    main()
