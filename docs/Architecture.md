# Architecture

## Vision

`cdr-rs` is a modular Rust ecosystem for CorelDRAW documents and, longer term, a
format-agnostic **Document Graph** platform for vector artwork.

Slogan: *Modern Rust toolkit for reading, analyzing, editing and understanding CorelDRAW documents.*

## Layering

```text
Python / Go / Node / C# / …     apps/cdr, cdr-lab, cdr-view
        ↓  C ABI                          ↓
     cdr-ffi ──────────────────→ cdr-model / export-* / research / …
                                        ↓
                              cdr-container   cdr-xml   cdr-dat
                                        ↓
                                     cdr-core
```

### Rules

1. **One responsibility per crate / parser.**
2. **Traits over god objects.** Replaceable readers.
3. **No speculative decoding presented as fact.**
4. **Unknown bytes are first-class data.**
5. **Document Graph is the interchange core** — exporters never talk to ZIP/RIFF directly when avoidable.

## Write path (staged)

```text
1. Container rewrite / pack     ← cdr-container (done: payload round-trip)
2. Document::write entry point  ← open → enrich → lossless ZIP rewrite (done)
3. DAT / unknown passthrough    ← ArchiveWriteContext + replace_entry_payload (done)
4. Surgical typed patch         ← `trfd`+`bbox` translate via PayloadRef (done)
5. Full Document Graph → CDR    ← emit/rebuild RIFF from typed fields
6. Importers (SVG/PDF/…) → Graph → CDR
```

CLI today:

- `cdr rewrite in.cdr -o out.cdr` — container only
- `cdr write in.cdr -o out.cdr` — via Document Graph (`Document::write`)
- `cdr translate in.cdr --dx 10 -o out.cdr` — patch object `trfd` (+ write)
- `cdr pack <dir> -o out.cdr` — pack unpacked tree

Open retains ZIP entry payloads (`retain_archive`, default on).
`Object.trfd_ref` locates the blob in `page*.dat`.
`Document::translate_object_mm` patches the matrix in-place and updates the graph.

## Document Graph

```text
Document
├── Metadata
├── Pages[]
│   ├── size / preview
│   └── Layers[]
│       └── Objects[]   (Shape | Curve | Text | Bitmap | Group | Unknown)
├── Resources[]         (Bitmap | Font | Style | Embedded | …)
└── RiffSummaries[]     (research aid; not part of logical drawing)
```

Phase 1 fills metadata, pages, layers placeholders and resources from the
container. Object trees remain empty until chunk semantics are verified.

## Container model

Modern CDR (ZCF) = ZIP with:

| Path | Role |
|------|------|
| `mimetype` | `application/x-vnd.corel.zcf.draw.document+zip` |
| `META-INF/container.xml` | rootfile table |
| `META-INF/metadata.xml` | XMP + Corel metadata |
| `content/root.dat` | RIFF `CDRT` root |
| `content/data/pageN.dat` | page RIFF streams |
| `previews/*.png` | thumbnails |
| `color/*.xml` | color context |
| `styles/document.cdss` | styles |
| `embed/*` | embedded binaries |

## Binary model

`.dat` payloads are RIFF:

```text
RIFF <u32 size> CDRT
  fver / vrsn / LIST ...
```

`cdr-dat` walks chunks generically. Semantic decoders will plug in per FourCC
once confidence reaches **Likely** / **Verified**.

## Extension points (future)

- Version adapters (`cdr-version-x6`, `cdr-version-2026`, …)
- Format plugins (`cdr-plugin-ai`, `cdr-plugin-psd`, …) lowering into the same graph
- Declarative chunk IDL → codegen (planned, not started)

## Error handling

All public fallible APIs return `cdr_core::Result<T>`.
CLIs use `anyhow` at the edge. No `unwrap()` in library crates.
