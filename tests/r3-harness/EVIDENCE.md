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

`<runId>.manifest.json` lists SHA-256 digests of the evidence JSON and, when
present, the retained `.wsb`. Verify each listed file before review. The
manifest is not signed and cannot protect against someone who replaces it
alongside the files. It does not include itself or the owner-local allowlist.

The host gate records `localAllowlistHmacSha256`, keyed with the owner's
random 32-byte `r3-allowed-hosts.hmac-key` beside the private allowlist. Keep
the key out of Git and out of evidence bundles. Only a reviewer with the key
and exact allowlist bytes can recompute that value.

The owner supplies `R3_CANARY_EGRESS_IPV4` and `R3_CANARY_EGRESS_IPV6` as
literal addresses of TCP test endpoints they are authorized to probe on
ports 80, 443, 22, 445 and 3389 (IPv4) and 443 (IPv6). Never use arbitrary
third-party TCP targets. The guest also sends one UDP DNS query to the public
resolver `1.1.1.1` and checks whether HTTP proxy variables are present,
without recording their values. Lack of a response is not proof of isolation
if the corresponding test endpoint was unavailable.

Host-side polling records `host-observed` only when it obtained a TCP
sample of the sandbox process tree; `not-run` means no successful samples.
The observation is limited to outbound TCP handshakes visible in `SynSent`
under the current user. It can miss short-lived connections, UDP, or traffic
not attributed to that process tree. A negative observation is not proof that
the host saw no egress, and it does not replace the guest's kill rule.
