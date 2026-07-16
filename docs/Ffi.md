# Foreign Function Interface (C ABI)

`cdr-ffi` exposes a **stable C ABI** so any language can use LibCDR without
re-implementing the format.

```text
Your language  →  libcdr_ffi (C)  →  Rust crates
```

## Why C ABI

- One binding surface for Python, Go, Node, C#, Java, Swift, …
- Semver can stabilize independently of internal Rust APIs
- Evolving Document Graph fields travel as **JSON** (tolerant to additive changes)

## Build

```bash
cargo build -p cdr-ffi --release
```

| OS | Artifact |
|----|----------|
| Windows | `target/release/cdr_ffi.dll` |
| Linux | `target/release/libcdr_ffi.so` |
| macOS | `target/release/libcdr_ffi.dylib` |

Header: [`include/cdr.h`](../include/cdr.h)

## API sketch

| Function | Role |
|----------|------|
| `cdr_document_open` / `free` | Document Graph handle |
| `cdr_document_page_count` / `object_count` | Cheap metrics |
| `cdr_document_export_json` | Full graph for host languages |
| `cdr_document_export_svg` | Preview (`page=0` → all) |
| `cdr_archive_info_json` | Container-only inspect |
| `cdr_archive_rewrite` | ZIP payload round-trip |
| `cdr_document_write` | Graph write API (lossless container today) |
| `cdr_last_error` / `cdr_string_free` | Errors & memory |

## Examples

Python (ctypes): `bindings/python/example_info.py`

```bash
cargo build -p cdr-ffi
python bindings/python/example_info.py samples/re02_rect.cdr
```

Planned first-class wrappers (not required for use):

- `bindings/python` → packaged `pycdr` / `cdr_rs`
- `bindings/go` → `cgo`
- `bindings/node` → `napi` / `ffi-napi`
- `bindings/csharp` → P/Invoke

## Rules for bindings

1. Never parse CDR in the host language — call FFI.
2. Copy `cdr_last_error()` immediately; it is overwritten on the next call.
3. Free every non-null `char*` from export helpers with `cdr_string_free`.
4. Prefer JSON export for rich data; add typed getters only for hot paths.
