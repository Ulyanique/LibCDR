#!/usr/bin/env python3
"""Minimal ctypes demo for libcdr_ffi — works from any language the same way."""

from __future__ import annotations

import ctypes
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def load_lib() -> ctypes.CDLL:
    candidates = [
        ROOT / "target" / "release" / "cdr_ffi.dll",
        ROOT / "target" / "debug" / "cdr_ffi.dll",
        ROOT / "target" / "release" / "libcdr_ffi.so",
        ROOT / "target" / "debug" / "libcdr_ffi.so",
        ROOT / "target" / "release" / "libcdr_ffi.dylib",
        ROOT / "target" / "debug" / "libcdr_ffi.dylib",
    ]
    for path in candidates:
        if path.exists():
            return ctypes.CDLL(str(path))
    raise SystemExit(
        "libcdr_ffi not found. Build with: cargo build --manifest-path rust/Cargo.toml -p cdr-ffi\n"
        f"Looked in: {[str(p) for p in candidates]}"
    )


def main() -> int:
    if len(sys.argv) < 2:
        print(f"usage: {sys.argv[0]} <file.cdr>", file=sys.stderr)
        return 2

    cdr_path = str(Path(sys.argv[1]).resolve())
    lib = load_lib()

    lib.cdr_version.restype = ctypes.c_char_p
    lib.cdr_last_error.restype = ctypes.c_char_p
    lib.cdr_document_open.argtypes = [ctypes.c_char_p]
    lib.cdr_document_open.restype = ctypes.c_void_p
    lib.cdr_document_free.argtypes = [ctypes.c_void_p]
    lib.cdr_document_page_count.argtypes = [ctypes.c_void_p]
    lib.cdr_document_page_count.restype = ctypes.c_int
    lib.cdr_document_object_count.argtypes = [ctypes.c_void_p]
    lib.cdr_document_object_count.restype = ctypes.c_int
    lib.cdr_document_summary.argtypes = [ctypes.c_void_p]
    lib.cdr_document_summary.restype = ctypes.c_void_p
    lib.cdr_string_free.argtypes = [ctypes.c_void_p]

    print("cdr_version:", lib.cdr_version().decode())

    doc = lib.cdr_document_open(cdr_path.encode("utf-8"))
    if not doc:
        err = lib.cdr_last_error()
        print("open failed:", err.decode() if err else "unknown", file=sys.stderr)
        return 1

    try:
        print("pages:", lib.cdr_document_page_count(doc))
        print("objects:", lib.cdr_document_object_count(doc))
        summary_ptr = lib.cdr_document_summary(doc)
        if summary_ptr:
            summary = ctypes.string_at(summary_ptr).decode("utf-8")
            lib.cdr_string_free(summary_ptr)
            print("summary:", summary)
    finally:
        lib.cdr_document_free(doc)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
