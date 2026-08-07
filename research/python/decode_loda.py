#!/usr/bin/env python3
"""Decode and validate object `loda` geometry across the corpus.

Resolves size-16 `loda` indirections, reads the structural header
(total_size / section_count / type_code), parses geometry (path / ellipse /
rect) and extracts embedded fill / outline / font JSON. Mirrors the Rust
cdr_dat::decode_loda heuristics so the two implementations cross-check.

Usage:
    python3 research/python/decode_loda.py 'samples/re*.cdr'
"""
import glob
import struct
import sys
from pathlib import Path

import decode_payloads as m

UNITS_MM = 10000.0


def type_name(code):
    return {1: "rect", 2: "ellipse", 3: "path", 4: "text"}.get(code, f"unk{code}")


def find_geometry_chunk(blob):
    """Find the last 09 00 00 00 marker in the trailing half (Rust heuristic)."""
    best = None
    for i in range(len(blob) - 3):
        if blob[i:i+4] == bytes([0x09, 0, 0, 0]):
            # prefer markers in the trailing half
            if i >= len(blob) // 2:
                best = i
            elif best is None:
                best = i
    return best


def parse_path(body):
    if len(body) < 4:
        return None
    count = struct.unpack_from("<I", body, 0)[0]
    if not (2 <= count <= 64):
        return None
    pts_end = 4 + count * 8
    if pts_end > len(body):
        return None
    coords = []
    o = 4
    for _ in range(count):
        x, y = struct.unpack_from("<ii", body, o)
        coords.append((x, y))
        o += 8
    flags = list(body[pts_end:pts_end+count]) if pts_end + count <= len(body) else [0]*count
    closed = len(coords) >= 2 and (any(f & 0x08 for f in flags) or coords[0] == coords[-1])
    has_bezier = any((f & 0xC0) in (0x80, 0xC0) for f in flags)
    return {
        "count": count,
        "closed": closed,
        "has_bezier": has_bezier,
        "flags": [hex(f) for f in flags[:6]],
        "coords_mm": [(round(x/UNITS_MM, 2), round(y/UNITS_MM, 2)) for x, y in coords[:6]],
    }


def parse_geometry(body, kind):
    if kind == "path" and len(body) >= 4:
        g = parse_path(body)
        if g:
            return g
    if kind == "ellipse" and len(body) >= 16:
        a, b, a0, a1 = struct.unpack_from("<iiii", body, 0)
        if abs(a0) >= 1_000_000 or abs(a1) >= 1_000_000:
            return {"a_mm": a/UNITS_MM, "b_mm": b/UNITS_MM, "angle0": a0, "angle1": a1}
    if kind == "rect" and len(body) >= 32:
        v0, v1 = struct.unpack_from("<dd", body, 0)
        sx, sy = struct.unpack_from("<dd", body, 16)
        if sx != sx or sy != sy:
            return None
        if abs(sx) < 100.0:
            tags = sum(1 for i in range(len(body)-1) if body[i:i+2] == b"\x02\x02")
            return {"v0": v0, "v1": v1, "scale": (round(sx,3), round(sy,3)),
                    "size_mm": (round(abs(v0*sx)/UNITS_MM, 2), round(abs(v1*sy)/UNITS_MM, 2)),
                    "point_tags": tags}
    return None


def extract_cmyk(blob):
    prefix = b"CMYK100,USER,"
    at = blob.find(prefix)
    if at < 0:
        return None
    tail = blob[at+len(prefix):at+len(prefix)+32].decode("latin1", "replace")
    parts = [p.strip() for p in tail.split(",")]
    if len(parts) >= 4:
        try:
            return tuple(int(x) for x in parts[:4])
        except ValueError:
            return None
    return None


def extract_outline(blob):
    key = b'"outline":'
    at = blob.find(key)
    if at < 0:
        return None
    tail = blob[at:at+220].decode("latin1", "replace")
    return tail[:120].replace("\n", " ")


def extract_font(blob):
    key = b'"font":"'
    at = blob.find(key)
    if at < 0:
        return None
    end = blob.find(b'"', at + len(key))
    if end < 0:
        return None
    return blob[at+len(key):end].decode("latin1", "replace")


def analyze(path):
    print(f"\n===== {Path(path).name} =====")
    try:
        fl, streams, root = m.load(path)
    except Exception as e:
        print("  load error:", e)
        return
    if root is None or root[:4] != b"RIFF":
        return
    chunks = m.walk_riff(root)
    seen = set()
    n = 0
    for cc, off, sz in chunks:
        if cc != "loda" or sz != 16:
            continue
        rec = struct.unpack_from("<IIII", root, off)
        tgt = m.resolve(rec, fl, streams)
        if tgt[0] in (None, "immediate"):
            continue
        blob = tgt[1]
        if len(blob) < 20:
            continue
        first, second = struct.unpack_from("<II", blob, 0)
        if first != len(blob):
            continue
        type_code = struct.unpack_from("<I", blob, 16)[0] if len(blob) >= 20 else None
        if type_code is None or not (1 <= type_code <= 4):
            continue
        kind = type_name(type_code)
        gi = find_geometry_chunk(blob)
        geom = None
        if gi is not None:
            geom = parse_geometry(blob[gi+4:], kind)
        fill = extract_cmyk(blob)
        outline = extract_outline(blob)
        font = extract_font(blob)
        sig = (kind, str(geom), str(fill), font)
        if sig in seen:
            continue
        seen.add(sig)
        n += 1
        print(f"  loda {tgt[0]} kind={kind} size={len(blob)} geom={geom}")
        if fill:
            print(f"      fill={fill}")
        if outline:
            print(f"      outline={outline[:100]}")
        if font:
            print(f"      font={font}")
        if n > 12:
            break


def main():
    pat = sys.argv[1] if len(sys.argv) > 1 else "samples/re*.cdr"
    for p in sorted(glob.glob(pat)):
        analyze(p)


if __name__ == "__main__":
    main()
