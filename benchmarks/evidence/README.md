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
to measure a build artifact older than its source tree, so numbers here always
correspond to the recorded commits.
