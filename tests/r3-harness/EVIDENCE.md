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

To narrow that gap without a signing key, `Start-R3Canary.ps1` prints
`Manifest SHA-256` as soon as the evidence exists. The owner records that
value, with the run ID and reviewed commit, in a separately controlled review
record (for example a private issue, ticket or reviewer's notes outside the
evidence folder and outside this repository) before handing the bundle over.
The reviewer recomputes the manifest digest and compares it with that record,
then checks each file against the manifest. A match shows the bundle is
byte-identical to what the owner recorded at that time, so later replacement
of the bundle without also changing the separate record is detectable. It does
not prove who produced the files, that the harness ran unmodified, or that the
recorded digest was itself captured honestly: anyone who controls both the
bundle and the record, including an agent running as the owner, can still
produce a matching set. It is custody evidence, not a signature or attestation.
A missing or mismatched record leaves the manifest unverified.

The host gate records `localAllowlistHmacSha256`, keyed with the owner's
random 32-byte `r3-allowed-hosts.hmac-key` beside the private allowlist. Keep
the key out of Git and out of evidence bundles. Only a reviewer with the key
and exact allowlist bytes can recompute that value.

Schema v7 adds `guest.probes.networkClaim`. It is `null` unless the host
imports a matching live Windows Sandbox probe result. The claim labels the
test mode, not whether it passed; inspect `network.blocked` and the individual
codes in `network.detail`. The pinned and validated Sandbox config explicitly
disables networking.

- `no-network-path-from-guest` (default): TCP targets the documentation
  addresses `192.0.2.1` (80, 443, 22, 445, 3389) and `2001:db8::1` (443).
  The UDP DNS probe also uses `192.0.2.1`. Each socket probe must explicitly
  report `NetworkUnreachable` or `HostUnreachable`. Neither adapter absence
  nor an unsupported address family substitutes for a socket result. A pass
  supports no path to the attempted destinations from this guest, not
  reachability of any reference endpoint or proof against every egress route.
- `known-reachable-peer-test`: the owner supplies both
  `R3_CANARY_EGRESS_IPV4` and `R3_CANARY_EGRESS_IPV6` with independently
  established, authorized TCP peers on the same ports. The UDP DNS probe
  uses `1.1.1.1`. This mode also accepts no active non-loopback adapter or
  `AddressFamilyNotSupported` as blocked. Do not use arbitrary third-party
  TCP targets.

Both modes check for proxy variables without recording their values,
and record codes rather than endpoints. A completed connection, TCP refusal
or UDP reset indicates reachability; a timeout or unexpected error is
inconclusive and voids the run. Proxy absence passes only the proxy check.

`guest.probes.hostShare.detail` records one code per attempt
(`input-write`, `admin-share` when the host name is valid, `tsclient`,
`mapped-drives`), never paths or contents. The write to the read-only input
folder is `blocked` only on access denied or write-protected. The UNC
listings are `blocked` only on access denied, bad network path, bad network
name, no network, or network unreachable. Any other exception, including
path-not-found, security and other I/O errors, is `inconclusive:<reason>`,
and success is `reached:*`; either sets `hostShare.blocked` to false and
voids the run. Earlier runner revisions treated any exception as blocked.

Host-side polling records `host-observed` only when it obtained a TCP
sample of the sandbox process tree; `not-run` means no successful samples.
This observer cannot see guest traffic: guest NAT goes through the Hyper-V
virtual switch, not the sampled sandbox process sockets. It is informational
only, regardless of the result, and is never evidence of isolation.

Schema v5 records `approval.nodeSha256` and `approval.brokerSha256`. Before
calling the broker, the harness checks the resolved absolute Node executable
against the owner-reviewed `R3_CANARY_NODE_SHA256` and the absolute
`packages/cli/dist/r3-broker.mjs` bundle against `realMode.brokerBundleSha256`
in the tracked config. A mismatch refuses with `stopReason: approval`.
The standard build uses the locked esbuild version to bundle the approval
command and all its JavaScript dependencies into one file. It rejects outputs
that split code or retain imports other than Node builtins. The harness does
not invoke `dist/index.js`, load workspace package code at runtime, or bind
the whole dependency tree just to verify the broker. When the broker changes,
rebuild with `npm run build:r3-broker` and independently review the replacement
bundle digest before updating the tracked pin. The
owner must obtain the Node digest independently; hashing the same executable
and accepting that value as the pin does not establish provenance.

The broker authenticates the exact response JSON (including the binding
digest and grant claims) with HMAC-SHA-256 and a fresh per-attempt key and
nonce. The harness verifies the MAC before trusting the response, and sets
`approval.authenticated: true` only after both pins, the broker approval checks,
Windows Hello verification and owner confirmation of a fresh prompt. The HMAC key is passed in the process
environment and is not recorded.
This rejects unsigned, modified and replayed responses; it is not a
third-party signature or attestation of human presence.

After typed confirmation, Windows PowerShell 5.1 uses built-in WinRT
`KeyCredentialManager` and the one-argument `RequestSignAsync`. No external
signer is needed. Enrollment deliberately uses the standard two-argument
`RequestCreateAsync(name, FailIfExists)`, not a fallback from the extended
overload. It does not enforce no-cache behavior or request a VBS-enclave key;
those features need a future native helper. The verifier checks the RSA PKCS#1 v1.5/SHA-256 signature
over the ASCII string
`r3-windows-hello-approval-v1|<nonce>|<bindingSha256>|<expiryUnixSeconds>`.
The deadline is the earlier of grant expiry and 120 seconds after typed
approval. Evidence records `approval.helloKeyMode: standard`,
`approval.userPresence: windows-hello`, and `approval.helloPublicKeySha256`
only after signature verification and the owner's prompt confirmation, not the
public key, signature, challenge, or type of gesture. Windows manages the private key
and can protect it with hardware when available; the harness does not attest
the key's backing or prove which gesture Windows accepted.

If expiry parsing, challenge construction, signing, verification, or prompt
confirmation throws, the harness refuses without a fallback. The approval
ledger reason and evidence outcome message identify the failed step, exception
type, and HRESULT. Only recognized safe message text is retained; unknown text
and trailing details are redacted.

The signature alone does not prove Windows showed a fresh prompt. The owner must
see and complete one for each approval, or abort. Same-user tampering is out of
scope: an agent running as the owner can drive the terminal, edit the harness,
replace the public-key file and expected fingerprint, or mislead the owner into
approving a prompt. Use a clean, reviewed checkout and an independently recorded owner
fingerprint. The verified software fixtures do not establish native Hello
support or prompt behavior on any specific Windows build. The synthetic
harness does not enable R3 or R4 execution.
