# cdr-ffi

C-compatible ABI for the `cdr-rs` ecosystem.

All language bindings (Python, Go, Node, C#, Java, …) should talk to **this**
crate — never re-implement format logic in each language.

```text
Python / Go / Node / C#
        ↓  ctypes / cgo / ffi-napi / P/Invoke
     libcdr_ffi  (C ABI)
        ↓
  cdr-model / cdr-container / …
```

## Build

```bash
cargo build -p cdr-ffi --release
```

Artifacts:

| Platform | Library |
|----------|---------|
| Windows | `target/release/cdr_ffi.dll` (+ `.lib` for linking) |
| Linux | `target/release/libcdr_ffi.so` |
| macOS | `target/release/libcdr_ffi.dylib` |

Header: [`include/cdr.h`](../../include/cdr.h)

## Quick check (Python)

```bash
cargo build -p cdr-ffi
python bindings/python/example_info.py samples/re02_rect.cdr
```

## Stability

The C API aims for **semver stability** independent of Rust crate churn.
Prefer opaque handles + JSON strings for evolving Document Graph fields.
