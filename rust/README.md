# Rust implementation (secondary)

The Rust workspace, CLI applications, C ABI header, Python example and Windows
launcher are kept here, but Rust development is paused indefinitely. The proposed workflow in `.github/workflows-updates/ci.yml` runs Rust CI only
when manually triggered, but is not active until installed. The existing CI
still expects the old root workspace and will fail after this move.
The main development focus is the JavaScript library in
[`../js/`](../js/) and its browser application in [`../web/`](../web/).
Rust remains in the repository; it is not a runtime dependency of the JS code.

Run Cargo from the repository root with the workspace manifest explicitly:

```sh
cargo test --manifest-path rust/Cargo.toml --workspace
cargo run --manifest-path rust/Cargo.toml -p cdr -- info samples/test.cdr
cargo build --manifest-path rust/Cargo.toml -p cdr-ffi --release
python rust/bindings/python/example_info.py samples/re02_rect.cdr
```

Cargo outputs go to `rust/target/`. The C header is `rust/include/cdr.h`.
On Windows, `rust/start.ps1` runs the Rust viewer; it uses the shared sample
corpus in the repository root. The Rust workspace still depends on the shared
`knowledge/schema/` files for generated decoders and `samples/` for tests.
