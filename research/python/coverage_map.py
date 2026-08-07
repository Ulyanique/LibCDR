#!/usr/bin/env python3
"""Build a format-coverage map for the MODERN CorelDRAW layout (CDRT, v26).

Walks content/root.dat of every modern sample, inventories all leaf FourCCs and
LIST form types, and classifies each as DECODED / PARTIAL / UNKNOWN based on the
set of FourCCs the Rust crates currently lower into typed fields.

Output is a per-sample chunk inventory plus a corpus-wide coverage summary, which
drives the "100% coverage of modern CDR" effort: every unknown FourCC / LIST type
is a gap to reverse-engineer.

Usage:
    python3 research/python/coverage_map.py > coverage_report.txt
"""
import glob
import struct
import sys
from collections import defaultdict

import decode_payloads as m

# FourCCs currently lowered into typed fields by cdr-dat / cdr-model.
DECODED = {
    "bbox", "trfd", "loda", "txsm", "stlt", "spnd", "txtj",
    "fild", "outl", "font", "fver", "vrsn",
    "flgs", "spid", "usdn", "obbx", "ftil",
}
# Known but only structurally identified (form/header, no full semantics).
PARTIAL = {"bmp ", "lnkt", "mcfg", "pref", "ptrt"}


def walk(data, base, end, depth, leaves, lists, limit=14):
    i = base
    while i + 8 <= end:
        fourcc = data[i:i+4].decode("latin1")
        (size,) = struct.unpack_from("<I", data, i + 4)
        if i + 8 + size > end:
            break
        if fourcc in ("RIFF", "LIST"):
            form = data[i+8:i+12].decode("latin1")
            lists[form] += 1
            if depth < limit:
                walk(data, i + 12, i + 8 + size, depth + 1, leaves, lists, limit)
            i += 8 + size + (size & 1)
        else:
            leaves[fourcc.strip()] += 1
            i += 8 + size + (size & 1)


def analyze(path):
    try:
        fl, streams, root = m.load(path)
    except Exception:
        return None
    if root is None or root[:4] != b"RIFF":
        return None
    if root[8:12] != b"CDRT":
        # only modern layout for this effort
        return None
    leaves = defaultdict(int)
    lists = defaultdict(int)
    walk(root, 12, len(root), 0, leaves, lists)
    return {
        "name": path.split("/")[-1],
        "core": 2600,
        "form": root[8:12].decode(),
        "leaves": dict(sorted(leaves.items())),
        "lists": dict(sorted(lists.items())),
    }


def classify(fourcc):
    if fourcc in DECODED:
        return "DECODED"
    if fourcc in PARTIAL:
        return "PARTIAL"
    return "UNKNOWN"


def main():
    pat = sys.argv[1] if len(sys.argv) > 1 else "samples/re*.cdr"
    samples = [a for a in (analyze(p) for p in sorted(glob.glob(pat))) if a]

    # Corpus-wide union of leaf FourCCs and LIST types.
    all_leaves = defaultdict(int)
    all_lists = defaultdict(int)
    sample_counts = defaultdict(int)
    for s in samples:
        for k, v in s["leaves"].items():
            all_leaves[k] += v
            sample_counts[k] += 1
        for k, v in s["lists"].items():
            all_lists[k] += v

    print("=" * 78)
    print("MODERN CDR COVERAGE MAP  (CDRT / CoreVersion 2600)")
    print(f"Samples analyzed: {len(samples)}")
    print("=" * 78)

    print("\n## Leaf FourCCs (corpus-wide, modern)")
    print(f"{'FourCC':6} {'count':8} {'samples':8} {'status':9} notes")
    print("-" * 60)
    for k in sorted(all_leaves):
        status = classify(k)
        note = ""
        if status == "UNKNOWN":
            note = "GAP"
        print(f"{k:6} {all_leaves[k]:<8} {sample_counts[k]:<8} {status:9} {note}")

    print("\n## LIST form types (corpus-wide, modern)")
    print(f"{'LIST':6} {'count':8} {'samples':8}")
    print("-" * 40)
    for k in sorted(all_lists):
        print(f"{k:6} {all_lists[k]:<8} {sample_counts.get(k, sample_counts.get(k, 0))}")

    # Coverage summary
    decoded = sum(1 for k in all_leaves if classify(k) == "DECODED")
    partial = sum(1 for k in all_leaves if classify(k) == "PARTIAL")
    unknown = sum(1 for k in all_leaves if classify(k) == "UNKNOWN")
    total = len(all_leaves)
    print("\n## Coverage summary (leaf FourCC kinds)")
    print(f"  DECODED: {decoded}  PARTIAL: {partial}  UNKNOWN: {unknown}  TOTAL: {total}")
    print(f"  % decoded of unique kinds: {100*decoded//max(1,total)}%")
    print(f"  UNKNOWN gap list: {sorted(k for k in all_leaves if classify(k)=='UNKNOWN')}")


if __name__ == "__main__":
    main()
