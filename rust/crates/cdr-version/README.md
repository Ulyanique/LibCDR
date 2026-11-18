# cdr-version

Per-generation CorelDRAW format adapters and version dispatch.

A CorelDRAW file's on-disk layout depends on its file-format generation,
identified by the `cdr:CoreVersion` metadata value. This crate provides a small
dispatch layer so parsers, the container layer and future writers branch on the
generation through one stable API.

```rust
use cdr_version::adapter_for_core_version;

let a = adapter_for_core_version(1500); // CorelDRAW X7
assert_eq!(a.riff_entry_path(), "content/riffData.cdr"); // legacy layout
assert!(!a.has_stream_indirections());

let a = adapter_for_core_version(2600); // CorelDRAW 2026
assert_eq!(a.riff_entry_path(), "content/root.dat");     // modern layout
assert!(a.has_stream_indirections());
```

See `docs/FormatNotes.md`, `knowledge/CH00025`, and `cdr_dat::format_version`
for the underlying verified mapping.
