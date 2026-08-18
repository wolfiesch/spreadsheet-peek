# Benchmark evidence

Committed measurement records for the viewer comparison in
[`../README.md`](../README.md#native-gpu-viewer-vs-dom-viewer). Each
`viewer-<runId>/` directory holds one run:

- `raw.json` - every measured sample, no aggregation.
- `summary.json` - scenario, metric definitions, medians and p95s, claim wording.
- `manifest.json` - source commits and hashes per side, built-artifact hashes,
  fixture hash, iteration counts, per-phase cache state, machine identity.

Generated CSV fixtures are not committed. They live under the ignored
`benchmarks/results/viewer-<runId>/` and are reproducible from the row and column
counts in `summary.json`; `manifest.json` records the fixture hash so a
regenerated file can be verified against the original.

Regenerate a run with `npm run benchmark:viewer` from `mcp-app/`. A run refuses
to measure a build artifact older than its source tree. For the standalone
viewer, it also requires `wolfxl-view --version` to embed the same clean Git
commit recorded in `source.native.commit`. `manifest.json` records source
commits, recursive component hashes, binary hashes, and the native version.
Compare all four fields before treating two runs as the same build.

## Runs

| Run | Scenario | Recorded commits | Notes |
|-----|----------|------------------|-------|
| `viewer-2026-08-18T02-03-37.062Z` | matched, 501x120 | `32c9e68` / `8d105aa` | Commercial-workspace prototype measured before its feature commits existed. |
| `viewer-2026-08-18T02-04-27.339Z` | native only, 100001x12 | `8d105aa` | Commercial-workspace prototype. |
| `viewer-2026-08-18T02-11-51.518Z` | matched, 501x120 | `1df714c` / `9a8d771` | Commercial-workspace prototype re-measured after commit. |
| `viewer-2026-08-18T02-12-38.732Z` | native only, 100001x12 | `9a8d771` | Commercial-workspace prototype re-measured after commit. |
| `viewer-2026-08-18T10-53-35.209Z` | matched, 501x120 | `a513311` / `7586e57` | Standalone OSS viewer; embedded native commit verified. |
| `viewer-2026-08-18T10-54-38.743Z` | matched, 501x120 | `a513311` / `7586e57` | Same source and binary hashes; second run behind the quoted range. |
| `viewer-2026-08-18T10-55-29.724Z` | native only, 100001x12 | `7586e57` | Standalone OSS scale run; embedded native commit verified. |
| `viewer-2026-08-18T11-12-19.934Z` | matched, 501x120 | `32a80ee` / `7f5e2e0` | Published OSS source; complete source hash and embedded native commit verified. |
| `viewer-2026-08-18T11-13-12.145Z` | native only, 100001x12 | `7f5e2e0` | Published OSS scale run; same verified binary. |

The first four records are retained as historical Commercial-workspace
prototype evidence. The three `10-*` records measured the standalone crate
before `build.rs` joined the component hash and are retained only as transition
evidence. Current claims use the final two runs, whose manifests record native
version `0.1.0+7f5e2e03d5dc`, binary SHA-256 `3e354371…`, and complete component
SHA-256 `bb351b30…`.
