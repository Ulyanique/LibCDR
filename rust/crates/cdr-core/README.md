# cdr-core

Shared types, errors, identifiers and traits for the `cdr-rs` ecosystem.

This crate intentionally knows nothing about ZIP, RIFF or Corel-specific layouts.
Higher layers depend on these abstractions; they never leak sample-specific assumptions upward.
