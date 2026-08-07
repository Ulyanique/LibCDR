#!/usr/bin/env python3
"""CDR/ZCF RIFF analyzer for the cdr-rs reverse-engineering effort.

Opens ZCF ZIP containers, walks the RIFF tree of content/root.dat,
resolves size-16 indirection records against content/dataFileList.dat,
and decodes a handful of payloads per the knowledge base.

This is a standalone research tool (Python) used to cross-check the
knowledge/ YAML notes and docs/FormatNotes.md against the sample corpus.
"""
import argparse
import glob
import json
import struct
import zipfile
from pathlib import Path


def list_entries(z: zipfile.ZipFile):
    return z.namelist()


def read(z: zipfile.ZipFile, name: str) -> bytes:
    return z.read(name)


def parse_data_file_list(z: zipfile.ZipFile) -> list[str]:
    names = [n for n in z.namelist() if n.endswith("dataFileList.dat")]
    if not names:
        return []
    raw = z.read(names[0]).decode("utf-8", "replace")
    return [ln.strip() for ln in raw.splitlines() if ln.strip()]


def resolve_stream(fs: list[str], stream_id: int) -> str | None:
    if stream_id == 0xFFFFFFFF or stream_id < 0:
        return None
    if stream_id >= len(fs):
        return None
    return fs[stream_id]


def walk_riff(data: bytes, base: int = 0, depth: int = 0, limit: int = 8):
    """Yield (path, fourcc, payload_offset, size) tuples for each chunk."""
    out = []
    i = base
    end = len(data)
    while i + 8 <= end:
        fourcc = data[i:i+4].decode("latin1")
        (size,) = struct.unpack_from("<I", data, i + 4)
        if fourcc == "RIFF" or fourcc == "LIST":
            form = data[i+8:i+12].decode("latin1")
            path = f"{fourcc}/{form}"
            if depth < limit:
                out.extend(walk_riff(data, i + 12, depth + 1, limit))
            i += 8 + size + (size & 1)
        else:
            payload = i + 8
            out.append((fourcc, payload, size))
            i += 8 + size + (size & 1)
    return out


def analyze_root(z: zipfile.ZipFile, fs: list[str], detailed: bool = False):
    roots = [n for n in z.namelist() if n.endswith("root.dat")]
    if not roots:
        return None
    data = z.read(roots[0])
    print(f"  root.dat: {len(data)} bytes")
    magic = data[:4]
    print(f"  magic: {magic!r}")
    if magic in (b"RIFF", b"RIFX"):
        (decl_size,) = struct.unpack_from("<I", data, 4)
        form = data[8:12].decode("latin1")
        print(f"  decl_size: {decl_size}, form_type: {form}")
        chunks = walk_riff(data, 12, 0, 8)
        # unique fourcc at top levels
        from collections import Counter
        top = Counter()
        sizes16 = Counter()
        indir = 0
        immediate = 0
        for cc, off, sz in chunks:
            top[cc] += 1
            if sz == 16:
                sizes16[cc] += 1
                if off + 16 <= len(data):
                    sid, ssz, soff, res = struct.unpack_from("<IIII", data, off)
                    if sid == 0xFFFFFFFF:
                        immediate += 1
                    else:
                        indir += 1
        print(f"  top-level leaf fourcc counts: {dict(top)}")
        print(f"  size-16 leaves: {dict(sizes16)}")
        print(f"  size-16 indirection={indir} immediate={immediate}")
        if detailed:
            print("  ---- full chunk list ----")
            for cc, off, sz in chunks:
                print(f"    {cc:4s} @{off:7d} size={sz}")
    else:
        print(f"  NOT RIFF; first 32 bytes: {data[:32].hex()}")
    return data


def analyze_streams(z: zipfile.ZipFile, fs: list[str], detailed: bool = False):
    for s in fs:
        names = [n for n in z.namelist() if n.endswith(s)]
        for n in names:
            d = z.read(n)
            head = d[:16]
            is_riff = d[:4] in (b"RIFF", b"RIFX")
            print(f"  stream {n!r}: {len(d)} bytes riff={is_riff} head={head.hex()}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("path")
    ap.add_argument("--detailed", action="store_true")
    args = ap.parse_args()

    for p in sorted(glob.glob(args.path)):
        print(f"\n===== {Path(p).name} =====")
        with zipfile.ZipFile(p) as z:
            fs = parse_data_file_list(z)
            print(f"  dataFileList: {fs}")
            print(f"  entries: {len(z.namelist())}")
            analyze_root(z, fs, args.detailed)
            analyze_streams(z, fs, args.detailed)


if __name__ == "__main__":
    main()
