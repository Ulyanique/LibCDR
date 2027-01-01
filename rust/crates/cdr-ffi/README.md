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

From the repository root:

```bash
cargo build --manifest-path rust/Cargo.toml -p cdr-ffi --release
```

Artifacts:

| Platform | Library |
|----------|---------|
| Windows | `rust/target/release/cdr_ffi.dll` (+ `.lib` for linking) |
| Linux | `rust/target/release/libcdr_ffi.so` |
| macOS | `rust/target/release/libcdr_ffi.dylib` |

Header: [`include/cdr.h`](../../include/cdr.h)

## Quick check (Python)

```bash
cargo build --manifest-path rust/Cargo.toml -p cdr-ffi
python rust/bindings/python/example_info.py samples/re02_rect.cdr
```

## Stability

The C API aims for **semver stability** independent of Rust crate churn.
Prefer opaque handles + JSON strings for evolving Document Graph fields.
