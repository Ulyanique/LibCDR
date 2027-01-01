# Contributing

## Ground rules

1. Prefer small, reviewed modules over mega-parsers.
2. Label every new structural claim with a confidence level.
3. Add a sample-driven test when you claim **Likely** or **Verified**.
4. Never commit proprietary CorelDRAW binaries that you are not allowed to redistribute. Local `samples/` may stay untracked if needed.
5. Public API items need rustdoc (`#![deny(missing_docs)]` on library crates).

## Dev setup

```bash
rustup update
cargo test --manifest-path rust/Cargo.toml
cargo run --manifest-path rust/Cargo.toml -p cdr -- info samples/test.cdr
```

## Suggested workflow for format discoveries

1. Capture or craft minimal A/B samples.
2. Use `cdr-lab compare` / `scan`.
3. Document in `docs/FormatNotes.md`.
4. Implement a decoder behind a clearly named module.
5. Keep the old bytes available as `UnknownBytes` until Verified.

## Code style

- Edition 2024
- No `unwrap()` / `expect()` in libraries (tests may use them sparingly)
- `unsafe` forbidden unless justified in writing
- Errors via `cdr_core::Error`
