# Knowledge base

Declarative, reviewable notes about discovered binary structures.

Each chunk / structure lives in a small YAML file. The library may **read** these
notes for research reports; it must never treat them as verified decoders until
`status: Verified`.

## Schema

```yaml
id: CH00001
name: RIFF CDR form
fourcc: CDRT          # optional
status: Verified      # Unknown | Hypothesis | Likely | Verified
introduced: ZCF       # human label / Corel era
removed: null
confidence: 100
observed_in: 15
fields: []
notes: |
  Root form type family CDRH..CDRT.
```

## Workflow

1. Discover a pattern with `cdr-lab scan` / `compare` / `learn`.
2. Add or update a YAML note here.
3. Promote `status` only with evidence (see `docs/ReverseEngineering.md`).
4. Later: generate typed helpers from Verified notes (codegen — not yet).
