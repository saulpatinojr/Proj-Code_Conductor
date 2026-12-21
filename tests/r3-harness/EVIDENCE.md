# R3 synthetic evidence reference

The independent isolation review used commit
`af401da6096531dac96a6f731defcafdef32f79c`. The expected SHA-256 values for
that revision are:

| File in `tests/r3-harness` | SHA-256 |
|---|---|
| `r3-harness.config.json` | `7e5c66fc0efa5450b390757939456235b590fe2fa0579e632be936a11dad4d74` |
| `r3-sandbox.wsb.template` | `8b23be1476faca9adaad303ec340d7e746df748b6ba3e86a8b72997a9f47d85c` |

These are historical hashes, not pins for future revisions. Compare
`config.sha256` and `sandbox.templateSha256` against the evidence's reviewed
commit. Treat absent Git provenance or a dirty tree as insufficient to
attribute execution to a clean revision. Guest timestamps are from the
guest clock, not a separately verified clock source.

The harness retains the rendered Windows Sandbox configuration as
`state/evidence/<runId>.wsb` beside `<runId>.json`. Its bytes must match
`sandbox.renderedSha256`. Do not launch the retained configuration or
publish it: it contains local mapped-folder paths. This evidence does not
enable R3 or R4 execution.
