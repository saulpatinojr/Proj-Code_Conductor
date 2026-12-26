# R3 synthetic test harness

**Status: this standalone harness does not enable R3 execution.** It tests the
launch steps on synthetic workloads only. It is not connected to `executeTask` or
`ccon run`. It touches no live cloud resources, credentials or R4 work, and it
doesn't enable an isolated backend. Under the owner-endorsed D-SBX decision, the
configured backend is a disposable **Windows Sandbox** guest. R3 execution is
enabled only through `ccon r3-run`, which reuses this harness's pinned template
and guest runner. The owner verified that route on a host on 2026-12-22 for the
`synthetic-canary` operation and on 2026-12-23 for the offline `build`
operation; the offline `test` operation is implemented but not owner-verified
(see
[owner verification](../../docs/HANDOFFS.md#owner-verification-and-scenarios-2026-12-22)).
Nothing here is evidence of dedicated-host isolation.

For the owner's single real-mode Windows Sandbox canary, use the
[canonical canary runbook](CANARY-RUNBOOK.md). This README is the harness
reference, not an operator procedure.

## Files

| File | Purpose |
|---|---|
| `Start-R3Canary.ps1` | Owner's one-command Windows PowerShell 5.1 entry point for the real synthetic canary. |
| `Start-R3Run.ps1` | Owner's one-command Windows PowerShell 5.1 entry point for `synthetic-canary`, `build` or `test` through `ccon r3-run` (see `docs/HANDOFFS.md`). |
| `R3RunOwner.ps1` | The owner flow behind `Start-R3Run.ps1`, with injectable side effects for Tier 1 tests. |
| `R3OfflineToolchain.ps1` | Stages official checksum-verified Node/MinGit archives and a lockfile-derived npm content cache for offline guest operations. |
| `R3CanaryPreflight.ps1` | Shared owner-host preflight and evidence verification helpers. |
| `Invoke-R3SyntheticTest.ps1` | Runs one synthetic workload and writes one evidence record. |
| `R3GuestRunner.ps1` | Runs inside the guest: verifies hashes, runs negative probes, then only the approved canary or fixed offline build/test step. Pinned by SHA-256. |
| `Enroll-R3WindowsHello.ps1`, `R3HelloApproval.psm1` | Owner-only standard key enrollment and per-run Hello signature verification. |
| `r3-sandbox.wsb.template` | Pinned Windows Sandbox configuration. Networking, clipboard, printer, audio, video and vGPU off. Two per-run folders only. |
| `r3-sandbox-offline.wsb.template` | Separately pinned configuration with the same isolation settings and additional guest memory for offline build/test. |
| `Test-R3GuestIsolation.ps1` | Checks network, shared mounts, credentials and host-control interfaces from the rendered `.wsb` file (or Hyper-V settings). Read-only. |
| `r3-evidence.schema.json` | JSON Schema (draft-07) for each evidence record. Every record is labelled `SYNTHETIC` with `r3ExecutionEnabled: false`. |
| `r3-harness.config.json` | Backend, pins, workload bounds and paths. The tracked `realMode.allowedHosts` stays empty and does not authorize any host. |
| `Test-R3Harness.Tier1.ps1` | Tier 1 tests (`-DryRun` and refusals). No Pester needed; runs on Windows PowerShell 5.1 and PowerShell 7. |
| `SECURITY-REVIEW.md` | Findings and dispositions from the independent review of the first owner canary attempt. |
| `.gitignore` | Keeps `state/` (snapshots, approvals, staging, evidence) out of Git. |

The workflow is [`.github/workflows/r3-harness-tier1.yml`](../../.github/workflows/r3-harness-tier1.yml).

## Protected R3 build and test

The standalone harness described below remains the inert canary and does not
enable R3. The protected `ccon r3-run` route additionally supports only these
fixed operations:

```powershell
& .\tests\r3-harness\Start-R3Run.ps1 -Operation build
& .\tests\r3-harness\Start-R3Run.ps1 -Operation test
```

Run from a clean local `main` equal to fetched `origin/main`, in an interactive
Windows PowerShell 5.1 console. Before any repository JavaScript executes, the
owner must type the exact reviewed commit SHA to explicitly trust that commit
as the host-side R3 control plane. Before using host Node, the wrapper verifies
its executable against the official Node.js SHA-256 record. Offline modes
first download and verify the official Node and MinGit archives and build npm's
content cache from the committed lockfile with `npm ci --ignore-scripts`, then
use that pinned Node runtime for a fixed CLI bootstrap. The bootstrap copies
the configuration inputs as data, invokes the pinned TypeScript compiler, and
creates the fixed R3 broker bundle from the temporary clone root; it verifies
the broker against the configured SHA-256 pin before invoking the CLI. It does
not run repository build, test or defaults-generation scripts on the host.
The guest receives only the committed source
snapshot and hash-bound offline inputs, verifies their digests, runs
`npm ci --offline --ignore-scripts`, then only `npm run build` or `npm test`.
Networking stays disabled. The launch still requires the owner's one-use grant
and fresh Windows Hello signature bound to the exact snapshot, operation,
limits and toolchain. The guest log is limited to 8 MiB; returned output is
limited to the approved byte cap. Any mismatch, probe failure, timeout or
cleanup failure voids the result.

The runner and offline template pins in `r3-harness.config.json` change the
runner-profile digest. The owner must independently record the new digest from
`ccon r3-run --qualify` before starting an approved run. Implementation and
mock tests do not establish that build/test has run successfully in a real
Windows Sandbox; no real launch is performed by Tier 1.

## Inputs

The harness takes exactly four inputs:

```powershell
./Invoke-R3SyntheticTest.ps1 -ApprovedSnapshotSha256 <64 lowercase hex> -ApprovalId <UUID v4> `
  -TimeoutSeconds <1-600> -MaxOutputBytes <1-1048576> [-DryRun]
```

`-DryRun` selects the mock mode. Runner settings come from
`r3-harness.config.json` beside the script; real mode also requires an
owner-local host allowlist. If the config is missing, invalid,
not labelled `SYNTHETIC`, or names a path that escapes this directory, the
harness refuses.

## What one run does

1. Validates the four inputs.
2. Loads the config. It must name exactly one backend (`windows-sandbox` or `hyper-v`). For Windows Sandbox, the template and guest runner must match their SHA-256 pins.
3. In real mode, reads the [owner-local allowlist](#owner-local-host-allowlist) and refuses unless it contains exactly one name matching `[Environment]::MachineName` case-sensitively. Missing or invalid files refuse with `host-not-allowed` before any approval, broker or guest launch. Dry runs do not read it.
4. Checks the approval without spending it. A dry run reads the plain test ledger record `state/approvals/<id>.json`, which must bind this approval id, the snapshot digest and the `SYNTHETIC` label, and must not be expired. Real mode checks that the approval id is unused and both executable pins match; it asks the owner later (see [Real-mode approval](#real-mode-approval-owner-at-an-interactive-terminal)).
5. Hashes `state/snapshots/<digest>.zip`. A mismatch stops the run before import and leaves the approval unspent.
6. Reads `canary.json` from the archive as data and checks it is a `synthetic-canary` with bounded `emitBytes`, `sleepMilliseconds` and `exitCode`. Anything else is refused. Snapshot content is never executed.
7. A dry run consumes its ledger record by atomic rename to `<id>.consumed.json`. Real mode instead asks the owner once, immediately before the guest starts (step 10). Replays are refused.
8. Copies the snapshot to private staging and hashes the copy again.
9. Creates the guest and checks isolation. Any failed control stops the run before the workload starts. For Windows Sandbox, the guest also re-hashes the snapshot and runs the negative probes before the workload. A hash mismatch stops the run, and any probe that is not blocked voids it (kill rule).
10. Runs the synthetic workload under the timeout and output cap. The host reads the guest's output while the guest runs, counts every byte, and stops the guest as soon as the count passes `MaxOutputBytes` or the timeout is reached. Every backend uses this monitor (`Wait-GuestOutput`).
11. Keeps at most `MaxOutputBytes` in memory. Evidence records only the observed byte count and the SHA-256 of the kept bytes, marked untrusted, never the text.
12. Disposes of the guest and staging, then writes `state/evidence/<runId>.json`.

Once the approval is consumed, any later stop spends it; a retry needs a new approval.

## Real-mode approval (owner at an interactive terminal)

The approval authority is the owner, answering in an interactive terminal. Real
mode never reads an approval file, and never accepts the plain dry-run ledger,
an approval id or a matching snapshot hash as approval.

The approval is bound to this run exactly:

- `snapshotSha256`: the approved snapshot digest;
- `operation`: `r3-synthetic-canary`;
- `timeoutSeconds` and `maxOutputBytes`: the run's limits;
- `runnerProfileSha256`: the pinned runner profile (backend plus the template and guest-runner pins, or the Hyper-V base image).

At preflight the harness checks that the approval id is unused and verifies
the resolved absolute Node executable and standalone broker bundle against the
owner-reviewed and tracked pins, respectively, and checks the owner-local
Hello enrollment against the separately recorded fingerprint. It rechecks them in the
approval step immediately before `WindowsSandbox.exe` or `Start-VM`:

1. Reserves the approval id by creating `state/approvals/<id>.owner-approval.json`
   exclusively. The id is then spent whatever happens next, so a refused, failed
   or ambiguous attempt can never be retried; a retry needs a fresh approval id
   and a fresh owner decision.
2. Uses the pinned Node executable and `packages/cli/dist/r3-broker.mjs` by
   absolute path, passing `--request-id <id> --snapshot <sha256>
   --operation r3-synthetic-canary --timeout <s> --max-output <bytes> --runner-profile <sha256>`
   with this terminal as its stdin and stderr, capturing only its stdout.
3. Requires the broker to exit `0` and its HMAC-authenticated response to say the owner
   approved at `interactive-terminal`, the grant was claimed, the request id and
   every binding field and digest match this run, and it has not expired.
4. Asks Windows Hello to sign a fresh, expiring challenge bound to the run.
   The owner must see and complete the fresh prompt, then confirm it before
   launch. If no prompt appears, abort.
   The guest starts only after the harness verifies that signature against
   the enrolled key. The decision (accepted or refused, with the reason) is written into the
   reservation file and the evidence (`approval.approver`, `approval.grantId`).
   The evidence also records both executable hashes and whether the harness
   verified the approval. See [Evidence reference](EVIDENCE.md).

The broker (`packages/cli/src/r3-owner-approval.ts`) recomputes the runner
profile from the config pins and the pinned files and refuses a mismatch before
showing anything. It then shows the exact binding with the existing
`TerminalApprover` prompt. The owner must type the confirmation code derived
from those exact values. A non-interactive process, end of input, Ctrl-C or any
other answer refuses. On approval it issues a `ProtectedApprovalGate` grant and
claims it once, in the same process. The grant ledger is authenticated with a
random key generated in that process, kept only in memory and never written,
so no grant file written by anyone else, and no grant from another broker
process, can be claimed.

Limits of this design:

- Processes without a TTY (CI, piped automation) cannot pass typed confirmation.
  Standard enrollment does not enforce Windows' no-cache behavior or request a
  VBS-enclave key; those features need a future native helper. Same-user
  tampering is out of scope: a same-user agent could drive the terminal, edit
  the harness, or replace the enrollment and expected fingerprint. The owner
  must run the canary personally.
- The guest timeout starts after both approvals, immediately before the guest
  starts, so prompt time is not taken from the approved timeout.
- Tier 1 simulates the owner's answer and uses software-only signature fixtures
  on Windows. The real broker, when built, is also tested with piped stdin.
  Automated tests never invoke native Hello; its behavior remains unverified.

Exit codes: `0` completed, `2` stopped or refused, `1` harness error. Every
invocation writes exactly one evidence record.

## Dry-run (Tier 1)

For the Windows Sandbox backend, the dry run uses the same per-run input and
output folders and the same rendered `.wsb` file. The isolation checks run
against that file. In place of the sandbox, it runs the pinned
`R3GuestRunner.ps1` as a local child process, which reports mock probe results
from `dryRun.mockProbes` and attempts no network, share or credential access.
For the Hyper-V backend, the guest is a child process that writes canary bytes
to its standard output. In both cases only `canary.json` is acted on; snapshot
content is never run, and results are labelled `mocked`.
**Mocked results prove the harness logic, never isolation.**

Run the tests the same way CI does:

```powershell
pwsh -NoProfile -File tests/r3-harness/Test-R3Harness.Tier1.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File tests/r3-harness/Test-R3Harness.Tier1.ps1
```

### What the workflow guarantees about the network

The workflow runs only `-DryRun` tests on GitHub-hosted runners, with
`permissions: contents: read` and no secrets. It has no `pull_request` or
`pull_request_target` trigger.

"No network access" means the workflow requests none and the tests use none.
It does **not** mean egress is blocked: hosted runners keep their default
outbound network.

## Real mode with Windows Sandbox (D-SBX)

This is the configured backend (`realMode.backend: windows-sandbox`). Under
the owner-endorsed D-SBX decision it replaces the need for a dedicated Hyper-V
host for **synthetic** verification only. The claim is "configured, probed,
disposable", never dedicated-host isolation.

An earlier revision was independently reviewed from one real synthetic run.
That observation does not verify the current extended probes and broker channel.

A real run:

1. Creates per-run `in` (read-only in the guest) and `out` (writable) folders under staging. `in` holds `snapshot.zip` (re-hashed), the pinned `R3GuestRunner.ps1` (re-hashed) and `r3-run.json`.
2. Renders the pinned `r3-sandbox.wsb.template` with those two paths and records its SHA-256. `Test-R3GuestIsolation.ps1` then checks it: networking off, only the two approved folders (input read-only), clipboard, printer, audio, video and vGPU off, no unknown settings, and the logon command is the pinned runner. This evidence is labelled `configured`.
3. Refuses if Windows Sandbox is missing, or if another sandbox is already running (it will not stop someone else's).
4. Launches `WindowsSandbox.exe` with the rendered file. Inside the guest, the runner:
   - re-hashes the snapshot against the approved digest;
   - probes the network (IPv4/IPv6 TCP and UDP DNS against documentation addresses by default, or owner-authorized TCP peers and a public resolver when peers are configured; also checks proxy variable presence);
   - probes host shares (writing to the read-only input folder, the host admin share, `\\tsclient`, mapped drives). Only expected denial codes count as blocked; any other error is recorded as `inconclusive:<type>` and voids the run;
   - probes credentials (Credential Manager entries, credential-like variable names, credential files; counts only, no values).

   Only when the hash matches and every probe is blocked does it run the canary. It writes `out\output.bin`, then `out\result.json`, and shuts down.
5. The host reads `out\output.bin` as it grows and stops the sandbox at `MaxOutputBytes` or the timeout. It samples the sandbox process tree's outbound TCP handshakes for information only; this cannot see guest NAT through the Hyper-V virtual switch. It disposes the guest it started, imports the bounded `result.json` and applies the kill rule.

Limits:

- The output folder is a writable host share by design. The guest writes into
  it, so a malicious guest could write other files there before the cap check
  fires. The workload is synthetic, and staging is deleted after the run.
- Probe results are self-reported by the pinned runner inside the guest. They
  are evidence of what the guest could not do, but the host cannot re-run them.
- `ProtectedClient`, the `SandboxFolder` element and the process names used
  for disposal depend on the Windows build. They have not been observed on a
  host with Windows Sandbox enabled.
- Real mode needs the owner's live approval at an interactive terminal: see
  [Real-mode approval](#real-mode-approval-owner-at-an-interactive-terminal).

### D-SBX evidence package

| Package item | Source |
|---|---|
| Copilot per-repository sandbox policy summary (screenshot) | Taken by the owner; not produced by the harness |
| Pinned sandbox configuration and hash | `sandbox.templateSha256`, `sandbox.renderedSha256`, `sandbox.runnerSha256`; retained `.wsb` and manifest next to the evidence JSON |
| Owner-local host gate | `localAllowlistHmacSha256` authenticates the exact allowlist bytes without recording the hostname or hashing it without a private key. |
| Snapshot hash, approval id, in-guest hash check | `inputs`, `snapshot`, `guest.hashVerified`, `guest.observedSha256` |
| Harness evidence (timeout, output cap, cleanup), labelled SYNTHETIC | The evidence record |
| In-guest negative probes | `guest.probes` (`evidence: observed` only on a real run) |
| Independent reviewer's assurance state | Added by the reviewer; the harness never sets it |

### Enabling Windows Sandbox (owner action)

Windows Sandbox needs Windows 10/11 Pro, Enterprise or Education,
virtualization enabled in firmware, and an **elevated** PowerShell outside any
agent sandbox:

```powershell
Enable-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -All
# Restart Windows, then confirm:
Get-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM
Test-Path "$env:WINDIR\System32\WindowsSandbox.exe"
```

### Owner-local host allowlist

The [runbook's allowlist step](CANARY-RUNBOOK.md#2-create-the-private-allowlist-and-build)
defines where to create the private `r3-allowed-hosts.json` and what it must
contain. The tracked list remains empty. Passing the host gate does not
replace interactive owner approval.

## Real mode with Hyper-V (alternative backend): unverified design

Real mode with `realMode.backend: hyper-v` needs a host named in the owner-local allowlist, Windows Hyper-V, and a
pinned guest base image (`baseImagePath` and `baseImageSha256`) that holds no
credentials. It is intended to:

- Create a differencing OS disk and a small data disk carrying `snapshot.zip`, re-hashed on the data disk, and `r3-run.json`.
- Create a Generation 2 VM, remove every network adapter, disable every integration service, turn checkpoints off, and attach COM1 to a per-run named pipe `\\.\pipe\r3-output-<runId>`.
- Run `Test-R3GuestIsolation.ps1`, which uses read-only `Get-VM*` cmdlets. The only COM port it accepts is COM1 on that exact pipe; any other port fails the host-control check.
- Start the VM, connect to the pipe as a read-only client and read it with `Wait-GuestOutput`. The guest is turned off as soon as its output passes `MaxOutputBytes` or the timeout is reached.
- After power-off, mount the data disk read-only, read only `exitcode.txt`, then remove the VM and its disks.

The guest image must run the synthetic canary from the data disk, write its
output to COM1, write `exitcode.txt` to the data disk and shut down. The host
never writes to the pipe and there is no PowerShell Direct or other
host-to-guest channel. Bytes the guest writes to COM1 before the host connects
are dropped by the virtual serial port, not stored.

What is unverified and not implemented:

- This path has not run on any host. Hyper-V was access-denied in the
  development sandbox, so every real-mode result here is **unverified**,
  including the COM1 pipe behaviour and the live output cap. Tier 1 proves the
  shared monitor stops a running mock guest at the cap; it does not prove the
  same on Hyper-V.
- The output pipe uses Hyper-V's default pipe security. Another local process
  on the test host that connects first could read or block the output; the
  harness would then fail to attach and stop the guest. The test host should
  run nothing else.
- `noCredentials` relies on the pinned image digest and on passing no host
  credential. The harness does not inspect guest contents.
- The dry-run ledger is plain files and is never approval authority. Real
  mode accepts only the owner's live answer through `ccon r3-approve`.
- No self-hosted runner workflow exists. Tier 2, real mode on an approved
  host, needs a separate review and decision.
