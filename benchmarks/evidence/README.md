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
to measure a build artifact older than its source tree, and `manifest.json`
records both the commit and a recursive content hash per side, so a run made
from an uncommitted tree is still pinned to exact source bytes. Compare
`source.*.componentSha256` across runs to confirm two measurements exercised the
same code.

## Runs

| Run | Scenario | Recorded commits | Notes |
|-----|----------|------------------|-------|
| `viewer-2026-08-18T02-03-37.062Z` | matched, 501x120 | `32c9e68` / `8d105aa` | Measured before the feature commits existed, so the commit fields name the bases. |
| `viewer-2026-08-18T02-04-27.339Z` | native only, 100001x12 | `8d105aa` | Same. |
| `viewer-2026-08-18T02-11-51.518Z` | matched, 501x120 | `1df714c` / `9a8d771` | Same scenario re-measured after the sources were committed. |
| `viewer-2026-08-18T02-12-38.732Z` | native only, 100001x12 | `9a8d771` | Same. |

All four runs carry identical `componentSha256` values (`564ebcd2…` for the DOM
side, `e4c6ccd0…` for the native side), so every run measured the same source
bytes and the pairs are directly comparable. The earlier pair is kept because it
is the second sample behind the run-to-run band quoted in the parent document.
