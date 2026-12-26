# Handoff packets and local evidence

Implements I05 from #32/#37. Decision: D-063. Contract: `HandoffPacket` in
`packages/schemas`.

## Handoff packets

Every assignment prompt includes the task's constraints, including the first assignment
and retries. These are instructions to the recipient, not a sandbox or proof that
external operations are technically blocked.

## Review a new R3 assignment

`ccon prepare-assignment <assignment.json>` inspects a **new**, separate R3
assignment and prints its exact contents, configured R3 roles, source snapshot
and review SHA-256.
The historical manifest is read only as provenance; its objective, results and
approvals do not authorize the new work. The command starts no provider and
creates no worktree. It does not import uncommitted changes or patch files.

The JSON input must have exactly these fields (use actual local paths and full
lowercase Git commit IDs). Relative manifest and repository paths are resolved
from the assignment JSON file. Leading and trailing whitespace in text values is
normalized before review and hashing.

```json
{
  "objective": "New assignment objective",
  "acceptanceCriteria": ["Explicit acceptance criterion"],
  "constraints": ["No cloud changes"],
  "risk": "R3",
  "provenance": { "manifest": "C:\\path\\to\\original-manifest.json" },
  "source": {
    "repository": "C:\\path\\to\\repository",
    "base": "FULL_BASE_COMMIT_ID",
    "commit": "FULL_SOURCE_COMMIT_ID"
  }
}
```

Both commits must exist in the specified repository, and the base must be an
ancestor of the source commit. The source must already include every intended
change: uncommitted and ignored files are not included. Intake checks every path in the committed source tree and the changed history
for sensitive paths, scans every regular file in the source tree for
credential-looking strings, refuses source symlinks and gitlinks, and binds Git
control state and packaged/user/workspace policy source hashes. These checks
are bounded and do not guarantee that all secrets or unsafe content are found.
They inspect Git objects, not the bytes a future checkout would produce through
filters or platform transformations.

Review the printed assignment, source paths and digest. After review,
`ccon prepare-assignment <assignment.json> --verify <review-sha256>` rereads
and rechecks the inputs. A match is **not approval**. This command is
review-only: there is no execution or patch-import path from it. Existing
provider adapters do not enforce a local-only, no-cloud boundary, so an R3
assignment cannot currently be executed through `ccon run`. The runtime blocks
every R3 assignment before it can start a provider, gate command, worktree or
approval request; manual handoff remains available.
Worktree isolation, an enforceable provider boundary, binding this digest to
fresh action-specific human approvals, and revalidation immediately before a
provider starts remain required before execution can be supported.

## Protected-runner approval handoff

The provider-independent `ProtectedApprovalGate` in `packages/policy` is a
separate, one-use authority ledger. Ordinary `ApprovalRecord` values remain
evidence only and cannot be replayed. The protected runner must supply all of:

- a private ledger directory owned by the runner;
- a ledger integrity implementation authenticated by an OS-managed protected
  principal (`authenticate`/`verify`); a caller-writable digest, file or
  plaintext test key is not a production trust source;
- an independently verified effective runner profile `{id, sha256,
  identitySha256}` and a `isRunnerProfileTrusted` callback that reads that
  verification's authority;
- the exact protected action, run/task/assignment, repository, base commit and
  tree, source commit and tree, and reviewed assignment SHA-256;
- a fresh `approvalId` returned by `issue`; and
- the same exact context to `consume`, immediately before its protected action.

Issuance requires a new interactive decision through the existing
`ApprovalGate`; the reviewed descriptor is not approval. Consumption renames
the private ledger entry atomically, so one exact approval succeeds and every
replay fails. A mismatch, expiry or untrusted profile does not consume the
entry. `now === expiresAt` is expired. Trust-authority or integrity failures
default to denial, and unauthenticated or tampered entries are refused.
Missing profiles or ledger authentication default to denial. The gate does not start a provider,
materialize a worktree, establish OS/network/filesystem isolation, or connect
to `executeTask`. That integration belongs only after a separate runner proves
its boundary and accepts these bindings.

The local offline fixture does not establish a production runner boundary. A
protected OS-managed launcher and approval principal and delegated resource
limits were not available on the evaluated host. A future remote or managed
runner must provide these controls, a protected ledger, independently verified
effective profile and identity, filesystem, network and credential isolation,
and immediate pre-action revalidation. Remote model access requires network
egress and is incompatible with a fully offline network boundary; it needs a
separately designed and verified egress policy. Until those controls are
verified together, production trust remains unavailable and R3 provider
execution (`executeTask`, `ccon run`) stays blocked. The only enabled R3 scope
is the fixed `synthetic-canary` operation through `ccon r3-run`, below.

## Protected launch boundary (fail closed)

`launchProtectedRun` in `packages/runtime/src/protected-launch.ts` is the only
place a protected R3 launch can start. Its only caller is the R3 protected path
below (`ccon r3-run`); `executeTask` and `ccon run` still block every R3
provider assignment before any provider, gate, worktree or approval request.
R4 never reaches this launcher; it has its own path (`ccon r4-run`, below).

- **Exact staged bytes.** `stageCommittedSnapshot` writes the raw committed blob
  bytes of the reviewed source tree (read with `git cat-file`, never a checkout,
  so no clean/smudge filter, attribute or line-ending conversion applies) into a
  new private directory and hashes every file back to its Git object id. Links,
  gitlinks, unsafe paths and oversize trees are refused.
- **One binding.** `ProtectedLaunchBinding` names the run, task and assignment,
  repository, base and source commits and trees, reviewed-assignment SHA-256,
  staged-snapshot SHA-256, a fixed operation and its fixed arguments
  (`PROTECTED_OPERATIONS`: `synthetic-canary`, `build`, or `test`), policy,
  guest image and toolchain digests, runtime and output limits, and the effective runner
  profile. Its SHA-256 is carried in the `ProtectedApprovalGate` request as
  `launchBinding`, so the human decision and one-use grant cover all of it.
- **Effective runner profile.** The profile digest is the SHA-256 of the
  backend's qualification record, which also carries the launcher identity
  digest. A backend qualifies only with `observed` host evidence for every control: no guest network, no shared mounts, no
  credentials, no host control interfaces, a disposable guest, bounded runtime,
  bounded output and descendant termination. `mocked` and `unavailable`
  evidence never qualify, and the independent trust authority must still vouch
  for the exact profile at issue and at consumption.
- **Launch order.** Validate the binding; qualify the backend; re-derive the
  reviewed assignment, policy and trees from their sources and re-hash the
  staged directory against the repository (files, executable bits on
  non-Windows hosts, directories and a non-link root); atomically consume the
  grant outside the guest; requalify the backend and recheck everything again;
  then start exactly one bounded launch. The backend receives the frozen bytes
  read during that final recheck, never the staging path, and must report the
  digest of the snapshot it imported. Missing, denied, expired, forged or
  replayed grants, trust or ledger errors and any drift before consumption
  block without launching or spending the grant. Drift or a changed backend
  after consumption, a backend error, a timeout, an unconfirmed import or
  unconfirmed guest disposal/descendant termination spend the grant and end
  the attempt as `blocked` or `ambiguous`; a retry needs a fresh grant.
- **Residual trust.** Qualification and the launcher identity digest are
  reported by the backend itself; only the independent runner-profile trust
  authority makes them trustworthy. A real backend must produce them from
  host-observed, attested evidence.
- **Untrusted results.** Guest output is bounded, redacted and labelled
  untrusted in a redacted audit record.

### Windows Sandbox backend

`windowsSandboxBackend` in `packages/runtime/src/windows-sandbox-backend.ts` is
the first real `IsolatedBackend`. It is reached only through the R3 protected
path below, not through `executeTask` or `ccon run`, adds no operation beyond
`synthetic-canary`, and no R4 action reaches it. Its tests use a mocked host
and guest, plus one Windows-only read-only qualification test that never starts
a sandbox and is skipped elsewhere. The owner's run through `ccon r3-run` on
2026-12-22 is its first real launch (see
[owner verification](#owner-verification-and-scenarios-2026-12-22)).

It reuses the reviewed harness mechanics unchanged: the pinned
`r3-sandbox.wsb.template` and `R3GuestRunner.ps1` (pins read from
`r3-harness.config.json`), the guest's hash check, live no-peer probes and
kill rule, a host-side timeout and output cap, and disposal of every
`WindowsSandbox` process.

- **Qualification (observed host evidence only).** `qualify()` never starts a
  guest. It requires a Windows host, reads and hashes `WindowsSandbox.exe`,
  re-hashes the template and runner against their pins, renders the template
  and checks it element by element (networking off; only the per-run
  read-only input and writable output folders; clipboard, printer, audio,
  video and vGPU off; protected client on; no unknown or repeated setting; the
  pinned logon command), refuses when another sandbox is running, and observes
  the launcher's Windows SID. It also reads the owner's enrolled Windows Hello
  public key (`r3-hello-public-key.blob` in the Code Conductor home, as
  enrolled by `Enroll-R3WindowsHello.ps1`) and requires its SHA-256 to equal
  the fingerprint the caller passes as `ownerHelloPublicKeySha256` (the value
  the owner recorded for the canary). Any missing observation, missing
  enrollment or fingerprint mismatch reports `unavailable`.
  The record is deterministic: `identitySha256` is the SID digest,
  `imageSha256` covers the Windows Sandbox executable, OS release and
  architecture, and `toolchainSha256` covers the two pins, the logon command
  and the owner Hello key fingerprint. Its digest is the effective runner
  profile, which the independent trust authority must still vouch for at
  issue and consumption, so vouching for the profile also vouches for the
  owner key.
- **Launch.** Only after `launchProtectedRun` has consumed the one-use grant
  and rechecked everything, the backend refuses anything but the fixed
  `synthetic-canary` arguments or a snapshot without `canary.json`, re-checks
  the host and pins, and then requires owner presence (below) before it writes
  anything. It then writes the sealed bytes as a deterministic stored ZIP, the
  pinned runner and a live no-peer `r3-run.json` into a new private run
  folder, re-hashes them, renders and checks the configuration again, and
  starts exactly one sandbox. Its own guest budget is the runtime limit minus
  the disposal timeout and a five-second margin (a smaller limit is refused),
  so a timed-out guest is stopped and its disposal confirmed before
  `launchProtectedRun`'s own timer fires. It stops the guest at the output
  cap, that budget, cancellation or five seconds after the guest writes its
  result, terminates only process ids currently named `WindowsSandbox`, and
  confirms disposal only when no such process remains.
- **Attribution.** The backend reports the approved snapshot digest as
  imported only when the guest's archive hash matches the staged archive, the
  result belongs to this launch, every probe is blocked, every no-peer socket
  code is `NetworkUnreachable` or `HostUnreachable` with no proxy, the workload
  ran and disposal is confirmed. Otherwise it reports no import, so
  `launchProtectedRun` returns `ambiguous` and the spent grant is never
  reused. Unconfirmed disposal leaves the output unread.
- **Owner presence (Windows Hello).** Before staging or starting anything,
  every launch needs a fresh Windows Hello signature from the owner. The
  backend computes a binding over the launch id, approved snapshot digest,
  staged archive digest, operation, runtime and output limits, template and
  runner pins and the owner key fingerprint; builds the harness challenge
  `r3-windows-hello-approval-v1|nonce|binding|expiry` with a new random nonce
  and an expiry of at most 120 seconds (taken from the runtime limit); and
  verifies the RSA PKCS#1 SHA-256 signature against the fingerprinted
  enrolled key. The default signer shows the launch details on the terminal
  and calls `Invoke-R3HelloSignature` from the harness's
  `R3HelloApproval.psm1` in Windows PowerShell 5.1, which raises the Windows
  Hello prompt. The signer is not trusted: a cancelled, failed, late,
  replayed or wrongly bound signature, or one from another key, starts
  nothing. The grant is already spent at that point, so `launchProtectedRun`
  returns `ambiguous` and a retry needs a fresh grant.
- **Approval.** The backend cannot approve; it can only verify a Hello
  signature, and producing one needs the owner's Hello gesture (PIN or
  biometric) on this host, which an agent cannot supply. Grant issuance stays
  with `ProtectedApprovalGate`, its interactive approver and the caller's
  trust authority, unchanged. Neither layer alone is enough: a grant from any
  approver still cannot start a guest without the owner's Hello signature for
  that exact launch, and a Hello signature cannot start one without a
  matching unspent grant and a vouched runner profile.

Limits: the guest's probe results are self-reported by the pinned runner; the
output folder is a writable host share by design; the SID digest identifies
the launching account, not a separate protected principal. In the owner's
2026-12-22 run, the Windows Hello prompt appeared for the Windows PowerShell
child of Node, the signature verified and disposal was confirmed. That is one
owner-run launch on one host, not broad host coverage. Unlike the canary there
is no typed confirmation after the prompt. Anyone who knows the owner's Windows
Hello PIN can still answer the prompt, so the PIN must never be shared with an
agent session. Same-user tampering remains out of scope.

### R3 protected path (`ccon r3-run`)

`runProtectedR3Assignment` in `packages/runtime/src/protected-r3.ts`, exposed as
`ccon r3-run`, is the only way R3 work executes. It runs one of three fixed
operations on a reviewed assignment's exact committed snapshot in Windows
Sandbox; the orchestrator and every agent stay on the host, outside the guest.
Windows Sandbox is the only backend it can dispatch to.

- **What it can run.** `synthetic-canary` runs the pinned runner's inert
  workload, which needs a committed `canary.json`. The fixed `build` and `test`
  operations each map to one repository script (`npm run build` and `npm test`)
  and run only after the guest verifies the committed lockfile and staged
  offline toolchain. Any other operation, including gate commands, arbitrary
  command strings, cloud or R4 actions, is refused before qualification,
  approval or staging.
- **Offline toolchain.** For `build` and `test`, the owner wrapper obtains
  official Node and MinGit archives and verifies their official SHA-256
  records, then creates the npm content cache from the exact committed
  `package-lock.json` with `npm ci --ignore-scripts`. Only those archives, the
  cache, the lockfile digest and the source snapshot enter the guest through
  the read-only input mapping. The guest verifies the manifest, archive and
  lockfile hashes, runs `npm ci --offline --ignore-scripts`, and invokes only
  the selected fixed script. Guest networking remains disabled. The launch
  approval and Hello signature bind the toolchain and cache digests. The guest
  bounds its log file to 8 MiB, enforces the approved deadline and returns
  only capped output; logs and results are untrusted data.
- **Runner profile pin.** The offline guest runner and `.wsb` template are
  separately SHA-256 pinned in `r3-harness.config.json`; these pin changes
  alter the computed runner profile digest. The owner must independently
  re-record the digest from `ccon r3-run --qualify` before approving a run.
- **Owner setup (read-only).** `ccon r3-run --qualify --owner-hello-sha256
  <sha256>` observes the host and prints the qualification and runner profile
  digest without starting a guest or asking for approval. The owner records
  that `runnerProfile.sha256` and their enrolled Hello key fingerprint
  independently; those recorded values are the trust authority.
- **Run.** `ccon r3-run <assignment.json> --verify <review-sha256> --operation
  <synthetic-canary|build|test> --timeout <s> --max-output <bytes> --runner-profile <sha256>
  --owner-hello-sha256 <sha256>`, in order: refuse an unknown operation or
  invalid limits; re-verify the assignment against its review digest
  (`prepare-assignment`); qualify Windows Sandbox and refuse anything but
  observed evidence whose profile equals the recorded one (a
  network-enabled template, an extra mapped folder or a changed pin fails
  here); stage the exact committed bytes; ask the owner in this terminal to
  approve a one-use grant whose prompt shows the launch binding, snapshot,
  operation, limits and runner profile (a non-interactive terminal cannot
  approve); then `launchProtectedRun` rechecks and consumes the grant, and the
  backend requires a fresh owner Windows Hello signature over that exact
  launch before it stages or starts the guest. Exit code 0 only for an
  attributed, completed launch.
- **Fail closed.** A changed assignment, policy or tree before consumption
  blocks without spending the grant. A cancelled, failed, late or foreign Hello
  signature, a timeout, a host error, a probe that was not blocked, a hash
  mismatch or unconfirmed disposal spends the grant and ends `ambiguous`; a
  retry needs a new approval and a new Hello signature. The staged snapshot,
  ledger and per-run folders are removed and the removal is reported.
- **Evidence.** The tests (`tests/runtime/protected-r3.test.ts`) use a mocked
  host, guest and Hello key. The owner ran this route on a host on 2026-12-22
  from main at `12ddc9c`, and it completed (see
  [owner verification](#owner-verification-and-scenarios-2026-12-22)). On
  2026-12-23 the owner ran the offline `build` operation at reviewed commit
  `3f0c5dd`, and it completed; offline `test` is not owner-verified (see the
  same section).
- **Owner one-command run.** From a clean local main that equals the fetched
  origin/main, in an interactive Windows PowerShell 5.1 console:

  ```powershell
  & .\tests\r3-harness\Start-R3Run.ps1
  ```

  It refuses a dirty checkout, a checkout that is not origin/main, a missing
  Windows Sandbox or one already running. It then asks for the Hello enrollment
  fingerprint you recorded (masked `Read-Host`, checked against the
  enrollment); asks you to type the full reviewed commit SHA to explicitly
  trust that commit as the host-side R3 control plane; bootstraps the local
  `ccon` CLI; runs `ccon r3-run --qualify`
  and prints the runner profile digest for you to
  record; and asks you to type the profile digest you recorded (a different
  value refuses). In a temporary clone (never your checkout), it commits a
  exact reviewed commit snapshot for `build` or `test` (or a `canary.json`-only
  snapshot for the default canary) and writes the assignment beside it. Offline
  modes stage official runtimes and the lockfile cache before the fixed local
  CLI bootstrap. The bootstrap uses the verified Node executable, copies
  configuration inputs as data, invokes the pinned TypeScript compiler and
  creates the fixed R3 broker bundle from the temporary clone root, verifying
  it against the configured SHA-256 pin before invoking the CLI. It does not
  run repository build, test or defaults-generation scripts on the host. It
  then computes the review digest with
  `ccon prepare-assignment` and runs
  `ccon r3-run --operation <selected operation> --timeout <fixed seconds>
  --max-output 65536`: the reviewed wrapper fixes the timeout at 300 seconds
  for `synthetic-canary` and 1800 seconds for offline `build` and `test`.
  You answer the grant
  prompt and Windows Hello yourself; the wrapper never answers either. It
  prints only the private evidence path (under `tests/r3-harness/state/r3-run`)
  and the result. The selected offline operation executes in the
  network-disabled guest. The wrapper still reads trusted host configuration
  and runs fixed compiler/bundler tooling from the locked dependency tree on
  the host; repository-defined `build`, `test`, defaults-generation or other
  npm scripts are not executed there. The owner must independently review and
  trust the exact commit before any of its JavaScript runs on the host.
  Anything other than an attributed `completed` result is
  VOID; a retry needs a new approval and Hello signature. The temporary clone is
  removed. The canary snapshot holds only `canary.json`; offline snapshots are
  the full reviewed commit and include no host profile or credentials. Tier 1
  (`Test-R3Harness.Tier1.ps1`) tests the owner flow with mocked build, prompts,
  clone, staging and `ccon`; the runtime/CLI tests mock host, guest and Hello.

### R4 protected path (`ccon r4-run`)

`runProtectedR4Action` in `packages/runtime/src/protected-r4.ts`, exposed as
`ccon r4-run`, is the only way R4 work executes. `executeTask` and `ccon run`
still block R4 before any provider, gate or approval. It implements the R4
sequence in [AUTHENTICATION.md](AUTHENTICATION.md#what-r4-can-do-today-ccon-r4-run)
for one pre-declared action against one explicit target, through a narrow
`R4Adapter` (read-only identity check and plan; `execute`, `verify`, `recover`).

- **What it can run.** Only the `local-marker` adapter: create one
  `ccon-r4-canary-*.txt` file in an existing owner-chosen directory outside the
  checkout and Code Conductor home (never overwriting), verify it, and remove it
  only if it still has the planned content. `azure`, `aws` and `google-cloud`
  are refused placeholders; no cloud credential, network call or live cloud
  change is reachable.
- **Plan.** `ccon r4-run <action.json> --plan` checks the declaration and
  identity and records the plan and its SHA-256 with no side effect.
- **Run.** `ccon r4-run <action.json> --plan-sha256 <sha256>
  --owner-hello-sha256 <sha256>` re-plans and refuses a different plan; shows the
  target, acting identity, operation, blast radius, recovery, plan and binding
  digest in this terminal for a typed confirmation code (a non-interactive
  terminal cannot approve); issues a one-use in-process grant; and requires a
  fresh owner Windows Hello signature over that binding (the R3 Hello key and
  module, with an R4-specific binding digest), verified against the recorded
  fingerprint.
- **Fail closed.** A changed declaration, identity or target state, or an
  expired approval, refuses after Hello without spending the grant. Once
  execution starts the grant is spent: a failed, ambiguous or unverified result
  runs recovery and is reported with the recovery outcome, and any retry needs a
  new plan and approval. Every run writes `r4-run.json` (and the plan) under
  `<conductor home>/r4-runs/<run id>/`.
- **Owner canary (one command).** From a clean local `main` equal to
  `origin/main`, in an interactive Windows PowerShell 5.1 console:
  `powershell -NoProfile -ExecutionPolicy Bypass -File tests\r4-harness\Start-R4Canary.ps1`.
  It asks only for the recorded Hello fingerprint and a scratch directory,
  builds the CLI, plans, then hands the approval and Hello prompts to the owner;
  it never answers them.
- **Evidence.** `tests/runtime/protected-r4.test.ts` and `tests/cli/r4-run.test.ts`
  use a mocked adapter, approver and Hello key, plus the real marker adapter in a
  temporary directory. The owner ran the canary on a host on 2026-12-22 from main
  at `12ddc9c`, and it completed, including the Windows Hello step (see
  [owner verification](#owner-verification-and-scenarios-2026-12-22)).

### Owner verification and scenarios (2026-12-22)

The owner ran both owner canaries on the owner's host from main at `12ddc9c`
(after #305). These are sanitized facts from the owner's private records; the
private paths, account names, scratch directory, Hello key fingerprint and
manifest hashes are not in this repository.

- **R3** (`Start-R3Run.ps1` → `ccon r3-run`, 2026-12-22 01:02 UTC): `completed`,
  `ccon` exit 0. The operation was `synthetic-canary` and the backend
  `windows-sandbox-dsbx`. A fresh owner Windows Hello signature verified. The
  guest verified the archive hash, the workload exited 0, every probe was
  blocked and the guest was disposed. The snapshot, ledger and work root were
  removed.
- **R3 offline `build`** (`Start-R3Run.ps1 -Operation build` → `ccon r3-run`,
  2026-12-23): owner-verified at reviewed commit
  `3f0c5dde2a76b00e5d338b65a4b3c597c3f71eff` (snapshot
  `8ec00854fa66e90ff9e7cb943d99f7d7a7107b760535902f8634b4195b5389ad`, runner
  profile `0f5b3817ce06ce117a7a14416de37b75af5decc036801397bc14f1af9eb062a7`).
  Offline `npm ci` and `npm run build` exited 0 in the network-disabled guest;
  all network, host-share and credential probes were blocked; the guest was
  disposed and cleanup completed. The private evidence file has SHA-256
  `0e5a1989628c5782141d953485b4a8df9f18799a06198b3a3708387512b96199`.
- **R3 offline `test`**: implemented and available through the same protected
  route, but **not owner-verified**. Two owner launches were voided: one guest
  timeout at the old 300-second limit (fixed by #314's 1800-second build/test
  limit), and one ambiguous refusal because the guest's admin-share isolation
  probe returned inconclusive, so no steps ran. The owner chose to treat R3
  offline as owner-verified on the basis of the `build` proof and not to pursue
  a further `test` run now. Any future `test` launch still needs its own
  one-use approval and Windows Hello signature.
- **R4** (`Start-R4Canary.ps1` → `ccon r4-run`, 2026-12-22 01:09 UTC):
  `completed`. The adapter was `local-marker`, and the acting identity verified
  as the current OS account, with no credential. The plan digest was bound into
  the one-use approval, the owner approved interactively, and a fresh owner
  Windows Hello signature verified. Execution succeeded and verification
  confirmed the planned content. Recovery removed the marker and confirmed it
  was gone.

R3 and R4 are therefore owner-verified and enabled for exactly these scopes:

| Scenario | Command | Approval for each run | Status and evidence |
|---|---|---|---|
| R3 `synthetic-canary` in Windows Sandbox | `ccon r3-run` (owner wrapper: `& .\tests\r3-harness\Start-R3Run.ps1`) | One-use grant from the owner at an interactive terminal, plus a fresh owner Windows Hello signature over the exact launch | **Enabled.** Owner-verified 2026-12-22 at `12ddc9c` |
| R3 offline `build` operation in Windows Sandbox | `& .\tests\r3-harness\Start-R3Run.ps1 -Operation build` | One-use owner grant plus fresh Windows Hello signature bound to snapshot, operation, limits, toolchain and runner profile | **Enabled; owner-verified** 2026-12-23 at `3f0c5dd`. Offline `npm ci` and `npm run build` exited 0; every probe was blocked; the guest was disposed and cleanup completed |
| R3 offline `test` operation in Windows Sandbox | `& .\tests\r3-harness\Start-R3Run.ps1 -Operation test` | One-use owner grant plus fresh Windows Hello signature bound to snapshot, operation, limits, toolchain and runner profile | **Implemented; not owner-verified.** Two owner launches were voided; the owner accepted the `build` proof for R3 offline. Tests use mocked host, guest and Hello key |
| R4 `local-marker` action (owner-local, reversible) | `ccon r4-run` (owner wrapper: `powershell -NoProfile -ExecutionPolicy Bypass -File tests\r4-harness\Start-R4Canary.ps1`) | Owner-reviewed plan digest, a one-use grant from the owner at an interactive terminal, plus a fresh owner Windows Hello signature over the binding | **Enabled.** Owner-verified 2026-12-22 at `12ddc9c` |
| R4 cloud or other external adapters | `ccon r4-run` refuses the `azure`, `aws` and `google-cloud` placeholders before any call | Before any adapter is added: separate owner authorization of a specific target, identity, operation and recovery for each action, plus its own review. After that, every run still needs the owner-reviewed plan digest, a one-use grant from the owner at an interactive terminal, and a fresh owner Windows Hello signature over the binding | **Refused.** No credential, network call or live cloud change is reachable |

Residual limits: same-user tampering is out of scope. Run manifests are not
signed, so the owner records each manifest's hash in a separately controlled
review record, and that record is the reference. Windows Sandbox is a disposable
guest on the owner's workstation, not dedicated-host isolation. These runs do
not establish production or cloud readiness.

### Backend evaluation (2026-12-19)

Only one backend type is acceptable: a disposable, offline VM per launch with
no shared folders, network adapter, credentials or host-control channel. A Git
worktree, a provider smoke result or a mocked backend does not prove
isolation. Read-only probes on the evaluated Windows host found no qualifying
backend:

| Option | Observed | Result |
|---|---|---|
| Hyper-V disposable VM (recommended target) | `vmms.exe` and `vmcompute.exe` are present; service state could not be read (`sc.exe query` returned access denied, `Get-Service` saw no service), and `Get-VM` and `hvc list` were denied in the session sandbox | not verifiable from this session; no VM can be created or inspected |
| Windows Sandbox | `WindowsSandbox.exe` not present | not available |
| WSL 2 | `wsl --status` returned `Wsl/E_ACCESSDENIED` in the session sandbox; one shared utility VM with default Windows interop and drive mounts, not disposable per launch | not qualifying |
| Docker Desktop | engine not running; containers share one VM and kernel | not qualifying |
| QEMU, VirtualBox, VMware | executables not found | not available |

No backend was installed and no host setting was changed. At that evaluation no
backend adapter was shipped and `unavailableIsolatedBackend` was the only built-in
backend; the Windows Sandbox backend above was added later and is now reachable only through `ccon r3-run`. The launch tests use labelled mocked
backends: they prove binding, recheck, one-use consumption and fail-closed
ordering, not isolation. Enabling R3 execution still requires a real backend
whose controls are observed on a host, inert synthetic canary runs against it,
and separate review.

The owner has since endorsed D-SBX: synthetic R3 verification may use a
configured, disposable Windows Sandbox guest instead of a dedicated Hyper-V
host. Under D-SBX the only mapped folders allowed are a per-run read-only input
folder and a per-run writable output folder. The standalone harness in
[`tests/r3-harness`](../tests/r3-harness/README.md) implements this backend
with a pinned `.wsb` template, in-guest negative probes and a void-on-probe
kill rule. It is dry-run tested only. Windows Sandbox is not enabled on the
evaluated host, so no D-SBX run has happened, and R3 execution stays blocked.
(Superseded 2026-12-22: the owner ran D-SBX through `ccon r3-run` on the
owner's host; see [owner verification](#owner-verification-and-scenarios-2026-12-22).)
This is not dedicated-host isolation, and it covers no live work and no R4.
The harness's real mode takes approval only from the owner at an interactive
terminal, through `ccon r3-approve`, immediately before launch. Processes
without a TTY (CI, piped automation) cannot approve; because an agent driving a
pseudo-terminal could answer the prompt, the owner must run the canary with no
agent-driven terminal in use. This approval does not enable R3 in `executeTask`.

When an assignment depends on completed work, such as a reviewer or challenger after the
builder, Architect Code Conductor builds a versioned **handoff packet** for that one recipient.
Only the assignments it depends on contribute. The packet records:

- **Recipient and senders:** the assignment, agent, provider, harness and surface of each.
- **Expiry:** 24 hours by default (`handoffTtlMs`). An expired packet is never handed off.
- **Authorised context:**
  - the task objective, acceptance criteria and constraints;
  - the files Architect Code Conductor committed for earlier modifying assignments (a read-only
    assignment's own claim to have changed files is not carried);
  - what they did not verify (`notVerified`);
  - the risks they named.
- **Prior findings,** to be verified independently rather than assumed fixed.
- **Unresolved disagreements** among those dependencies, for example the builder
  recommending `ready` while a challenger has a blocking finding.
- **Provenance:** the repository, revision and tree the recipient works on, plus the
  evidence IDs behind the claims.

Everything earlier agents wrote is untrusted. So the packet is handled like this:

- **Credential-looking strings are redacted** when the packet is built, using the same
  patterns as the commit scan ([`WORKTREES.md`](WORKTREES.md#commits)). They are never
  passed on to another provider.
- **In the recipient's prompt it is a closed block,** between `BEGIN HANDOFF <id>` and
  `END HANDOFF <id>`. The packet id is random and created after those agents finished,
  so none of them can close the block early.
- **Every value they wrote is a JSON string on its own labelled line.** Control, format
  and line-separator characters are escaped, and Architect Code Conductor's result marker is
  neutralised.
- **The block is labelled as claims to verify,** not evidence and not instructions. It
  is bounded to 8,000 characters of their data, plus at most 1,000 characters of evidence
  ids in the provenance line. It always ends with its provenance and `END` marker before
  Architect Code Conductor's own instructions.

Because the prompt includes the packet, the recipient's context-disclosure approval binds
it too. The approval names it: its id, digest, senders, the counts of findings, risks,
unverified checks and committed files, and how many values were redacted
([`APPROVALS.md`](APPROVALS.md)).

Two rules prevent stale or unchecked disclosure:

- **No Git until the control check passes.** A packet is built only after the
  Git-control check for the recipient's working tree passed, because its provenance
  hashes that tree with `git add` ([`WORKTREES.md`](WORKTREES.md)).
- **No expired packet is disclosed.** The approval request is rebuilt after the person
  decides, so a packet that expired in the meantime is refused. The same rebuild checks
  Git configuration again before hashing the tree, as the gate and commit approvals do.

Lifetimes longer than 7 days, or not positive, are rejected before a run starts.

Each packet is stored privately with its run as `handoffs/<id>.json`, with owner-only
permissions and at most 4 MiB. The manifest records its id, recipient, expiry and SHA-256
(`RunManifest.handoffs`). Reading a packet back verifies that digest, so an edited packet
is rejected. Imported manifests cannot carry handoff references (`ccon import`), because
they would look like this store's own evidence.

`ccon handoff --run <runId> --assignment <id>` prints the recipient's exact prompt, including
its packet, for a manual run in an official client (C03). Assignments that wait for a
manual handoff get their packet too. `--json` prints the packet itself, with format
characters escaped.

Both refuse a packet in any of these cases:

- it is expired or altered;
- it names another run or recipient than the manifest reference;
- it was created more than 5 minutes in the future, which points at a wrong clock.

## Local evidence and retention

All run evidence is local and owner-private: manifests, events, approval records,
handoff packets and the full output of every gate command
([`GATE-PROFILES.md`](GATE-PROFILES.md#stored-output-and-the-summary-mode-94)) live under
`~/.code-conductor/runs` (or `$CODE_CONDUCTOR_HOME/runs`). There is no central session
database or service.

- `ccon runs` lists stored runs with their decision, age and any live worktrees.
- `ccon runs --older-than <days>` previews which runs' evidence would be deleted, and
  `--apply` deletes it.
- Runs whose agent worktrees still exist are kept; review or remove those worktrees first
  ([`WORKTREES.md`](WORKTREES.md)). Runs whose manifest cannot be read are kept too,
  because whether a worktree still uses them is unknown. Retention never touches
  worktrees or branches.

Nothing is deleted automatically. How long to keep evidence is your decision.
