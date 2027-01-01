# Architect Code Conductor working status

Release status checked 2026-12-26 (UTC); earlier feature validation dates remain
as recorded below. This document distinguishes merged development work,
prepared changes and released/workstation evidence. GitHub and executable
validation remain authoritative; issue scope alone is not completion.

## Current position

**Product priority:** cloud architects are the primary audience; the target
workflow and current capability limits are recorded in
[`ARCHITECT-WORKFLOW.md`](ARCHITECT-WORKFLOW.md) and accepted ADR 0020 / D-081.
This direction does not make cloud-specific research, diagrams, IaC proposals,
or independent cloud-architecture assessments shipped capabilities. The
architect-prioritized [open-issue assessment](ARCHITECT-ISSUE-PRIORITIES.md)
records which open work is feasible now. The historical 0.1.3 release and
validation evidence below retain their original compatibility identity.

**0.2.1 is published on the Visual Studio Marketplace and attached to its GitHub release. Reliability, stored execution monitoring, optional
pack provenance/audit and read-only local knowledge navigation are merged on
main. The full workstreams and release validation are not complete.**

| Area | Evidence-backed status |
|---|---|
| Published release | [v0.2.1](https://github.com/saulpatinojr/Proj-Code_Conductor/releases/tag/v0.2.1) from `a632f58` (2026-12-26), with VSIX, SBOM, checksums and build-provenance attestation. [Release run 51909095482](https://github.com/saulpatinojr/Proj-Code_Conductor/actions/runs/51909095482): candidate, attestation, draft and Marketplace publish all passed; the publish logged `Published hybridcloudworks.code-conductor-vscode v0.2.1`. The release files' checksums match and the packaged `ccon version` prints 0.2.1. The public gallery listing and a Marketplace install of 0.2.1 were not checked. |
| Previous releases | [v0.2.0](https://github.com/saulpatinojr/Proj-Code_Conductor/releases/tag/v0.2.0) from `31e367b`, with VSIX, SBOM, checksums and build-provenance attestation. [Release run 48488772378](https://github.com/saulpatinojr/Proj-Code_Conductor/actions/runs/48488772378): candidate, attestation and draft passed; the Marketplace publish passed on attempt 2 (2026-12-10) and logged `Published hybridcloudworks.code-conductor-vscode v0.2.0`. The public gallery query returned display name Architect Code Conductor, version 0.2.0, flag `public`. Earlier: [v0.1.3](https://github.com/saulpatinojr/Proj-Code_Conductor/releases/tag/v0.1.3), GitHub only. |
| Dependency remediation | [#136](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/136) merged at `f9130e8`: ACP 2.0.1 and dependency fixes. Local/CI validation is recorded in that PR. |
| Initial cockpit reliability | [#143](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/143) merged at `e3a145c`: task-end refresh, repository-scoped runs, multi-root selection and effective read-only configuration. |
| Stored execution overview | [#144](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/144) merged at `04ad126`: approved start observations, dependency/provider/authority details, evidence refresh, one-shot stale expiry and inert summary text. No new scheduler. |
| Optional APM inventory/audit | [#145](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/145) merged at `8e2b2cb`: pinned source metadata, mismatch diagnostics, explicit bounded audit and absolute executable resolution. Installation lifecycle remains open. |
| Selected pack preview | [#149](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/149) merged at `8c4ab4f`: reviewed fixed-catalog Codex projection comparisons in a Linux write boundary, conflict checks and staged audit. Full installation lifecycle remains open. |
| Native cockpit smoke | [#150](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/150) merged at `25c3524`: repeatable installed-VSIX Linux command/document/task evidence and exact bundle hashes. |
| Knowledge implementation | [#147](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/147) merged at `599b03a`: bounded local knowledge navigation and source provenance, initially trusted local Linux only. |
| Knowledge architecture | [#146](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/146) merged at `5cf27ea`: accepted ADR 0016/D-078, optional bounded read-only navigation with no cloud activation. |
| Workstation evidence | #4 is closed with recorded 0.1.1 Windows evidence: provider smoke tests, activation, R1/R2 and GitHub review. That is not clean-machine validation of 0.1.3 or current source. |

The v0.1.3 [release workflow](https://github.com/saulpatinojr/Proj-Code_Conductor/actions/runs/42345472964)
completed candidate, attestation and draft jobs, but its Marketplace publish job
failed at **Publish the verified package**. The run log shows Azure OIDC login
succeeded, then the Marketplace publisher denied the principal permission to
publish new extensions to `hybridcloudworks`. GitHub release publication does
not prove Marketplace availability. Marketplace listing and clean-machine
installation remain unverified; no permission change, retry or publication was
initiated by this status check. That permission was granted for v0.2.0 (above);
the v0.1.3 record is kept as history. Marketplace prerelease packaging remains
separate work under #14.

## R3 and R4 protected paths: owner-verified (2026-12-22)

R3 and R4 are owner-verified and enabled **for their implemented scope only**,
as of 2026-12-22 on main at `12ddc9c` (after #305). The owner ran both owner
canaries on the owner's host from that commit, and on 2026-12-23 ran the R3
offline `build` operation at reviewed commit `3f0c5dd`. The sanitized results
are below; private paths, account names, the Hello key fingerprint and manifest
hashes stay in the owner's private records.

- **R3** (`Start-R3Run.ps1` → `ccon r3-run`, recorded 2026-12-22 01:02 UTC):
  status `completed`, exit 0. The operation was `synthetic-canary` and the
  backend `windows-sandbox-dsbx`. A fresh owner Windows Hello signature
  verified. The guest verified the archive hash, the workload exited 0, every
  probe was blocked and the guest was disposed. The snapshot, ledger and work
  root were removed.
- **R3 offline `build`** (`Start-R3Run.ps1 -Operation build` → `ccon r3-run`,
  recorded 2026-12-23): owner-verified at reviewed commit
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
- **R4** (`Start-R4Canary.ps1` → `ccon r4-run`, recorded 2026-12-22 01:09 UTC):
  status `completed`. The adapter was `local-marker`, and the acting identity
  verified as the current OS account, with no credential. The plan digest was
  bound into the one-use approval, the owner approved interactively, and a fresh
  owner Windows Hello signature verified. Execution succeeded and verification
  confirmed the planned content. Recovery removed the marker and confirmed it
  was gone.

Every enabled run needs its own one-use grant, approved by the owner in an
interactive terminal, and a fresh owner Windows Hello signature over that exact
run. Agents can verify approvals but never give them.

| Scenario | Command | Approval for each run | Status and evidence |
|---|---|---|---|
| R3 `synthetic-canary` in Windows Sandbox | `ccon r3-run` (owner wrapper: `& .\tests\r3-harness\Start-R3Run.ps1`) | One-use grant from the owner at an interactive terminal, plus a fresh owner Windows Hello signature over the exact launch | **Enabled.** Owner-verified 2026-12-22 at `12ddc9c`; tests use mocked host, guest and Hello key |
| R3 offline `build` operation in Windows Sandbox | `& .\tests\r3-harness\Start-R3Run.ps1 -Operation build` | One-use grant from the owner at an interactive terminal, plus a fresh owner Windows Hello signature over the exact snapshot, operation, limits and runner profile | **Enabled; owner-verified** 2026-12-23 at `3f0c5dd`. Offline `npm ci` and `npm run build` exited 0; every probe was blocked; the guest was disposed and cleanup completed |
| R3 offline `test` operation in Windows Sandbox | `& .\tests\r3-harness\Start-R3Run.ps1 -Operation test` | One-use grant from the owner at an interactive terminal, plus a fresh owner Windows Hello signature over the exact snapshot, operation, limits and runner profile | **Implemented; not owner-verified.** Two owner launches were voided (a guest timeout at the old 300-second limit, and an ambiguous refusal before any step ran); the owner accepted the `build` proof for R3 offline. Tests use mocked host, guest and Hello key |
| R4 `local-marker` action (owner-local, reversible) | `ccon r4-run` (owner wrapper: `powershell -NoProfile -ExecutionPolicy Bypass -File tests\r4-harness\Start-R4Canary.ps1`) | Owner-reviewed plan digest, a one-use grant from the owner at an interactive terminal, plus a fresh owner Windows Hello signature over the binding | **Enabled.** Owner-verified 2026-12-22 at `12ddc9c`; tests use a mocked adapter, approver and Hello key, plus the real marker adapter |
| R4 cloud or other external adapters | `ccon r4-run` refuses the `azure`, `aws` and `google-cloud` placeholders before any call; no other adapter exists | Before an adapter can be added: separate owner authorization of a specific target, identity, operation and recovery for each action, plus its own review. After that, every run still needs the owner-reviewed plan digest, a one-use grant from the owner at an interactive terminal, and a fresh owner Windows Hello signature over the binding | **Refused.** Not implemented or verified; no credential, network call or live cloud change is reachable |

Residual limits:

- Same-user tampering is out of scope. A process running as the owner's account
  can alter local state, binaries or records.
- Run manifests are not signed. The owner records each manifest's hash in a
  separately controlled review record, and that record, not the manifest file,
  is the reference.
- Windows Sandbox is a disposable guest on the owner's workstation, not
  dedicated-host isolation.
- Neither canary nor the offline `build` run proves production or cloud
  readiness. The verified scope is one synthetic R3 workload, one R3 offline
  `build` of the reviewed snapshot and one owner-local reversible R4 action.

Details: [R3 protected path](HANDOFFS.md#r3-protected-path-ccon-r3-run),
[R4 protected path](HANDOFFS.md#r4-protected-path-ccon-r4-run) and
[owner verification](HANDOFFS.md#owner-verification-and-scenarios-2026-12-22).

## Merged evidence recovery

[PR #151](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/151) merged at `3c6b554`:
manifest-bound gate-output recovery and repository/trust-scoped evidence documents,
with capture-file invalidation and cached-document revalidation. Strong recovery
rejects altered, ambiguous, truncated and legacy combined captures; it preserves
original files. Local validation: **73 files, 661 passed / 33 skipped**, typecheck,
repository/bundle/default/package checks, plus **12 real installed-VSIX Linux
checks**. Independent review found no remaining blockers; required GitHub checks
and review passed before merge. Post-integration typecheck and 96 focused tests
(one skip) passed. See the [native evidence retest](validation/2026-10-28-evidence-recovery-smoke.md).

## Merged knowledge implementation

PR #147 adds explicit existing-vault/folder selection,
repository-bound typed metadata, local source hashes, stale/broken states,
click-time invalidation and native editor/Obsidian navigation. It creates no
notes, copies no private run content and starts no indexing/provider/network
operation at activation or connection. Indexing supports trusted Linux hosts,
local or Remote - WSL ([ADR 0032](adr/0032-remote-wsl-knowledge-and-windows-ci.md));
Windows/macOS and other remote indexing fails explicitly.

The implementation reuses descriptor-bound reads, excludes hidden/credential
and configured private-state paths, bounds traversal and total reads, and charges
failed/invalid UTF-8 reads against its budget. A lazy local Git origin lookup has
a two-second/4 KiB bound. Remote issues and run references remain unverified.
URI-ambiguous paths and an unavailable Obsidian client use the editor fallback.
See [Obsidian integration](OBSIDIAN-INTEGRATION.md) for schema and limitations.

Validation after integration with current main: **70 test files, 618 passed /
33 skipped**; typecheck, repository validation, standalone bundle/default smoke
and local VSIX packaging passed. The VSIX uses a test publisher, not publication.
Independent read-only review found no remaining blockers after corrections and
reran focused integration tests. Required GitHub checks passed before merge.
Post-merge on `main`: typecheck, 100 focused tests (one host-specific skip),
repository validation and standalone bundle smoke passed. Knowledge navigation in
a real installed Obsidian client remains unvalidated.

## Native installed-VSIX evidence

The packaged source at `76b903a`, repeated after integrating #149 at `8c4ab4f`,
passed eight real extension-host checks in an
installed test-publisher VSIX on Linux/VS Code 1.105.1 under Xvfb: activation,
command registration, packaged defaults, optional absent APM, scoped run summary,
open-summary refresh and a successful bundled native validation task. The
unrelated empty workspace remained empty. This does not establish Windows,
Restricted Mode, exhaustive click-through, accessibility or real Obsidian behavior.
The reusable runner and bundle hashes are in the [native smoke record](validation/2026-10-28-linux-vsix-smoke.md).
Post-integration validation: **72 files, 649 tests passed / 33 skipped**;
repository validation, standalone bundle/default smoke, test-publisher packaging
and all eight native checks passed again.

## APM evidence and remaining lifecycle

[PR #149](https://github.com/saulpatinojr/Proj-Code_Conductor/pull/149) merged at
`8c4ab4f`: explicit fixed-catalog Codex projection
comparison in a Linux bubblewrap write boundary (ADR 0017). The pinned native APM
run passed staged audit and compared **54 unchanged files** for both reviewed
packs against this repository. Local validation: **72 files, 645 passed / 33
skipped**, typecheck, repository validation, standalone bundle/default smoke and
test-publisher VSIX packaging passed. Independent critical review found and
verified fixes for shared legacy ownership and pre-creation staging containment.
Required GitHub CI passed and independent code/architecture review plus GitHub
review findings were addressed before merge.
This is not an installed-VSIX desktop walkthrough or a repository installation.

The official APM 0.33.0 Linux archive was checked against its published SHA-256
(historical evidence). The install findings were re-verified on the 0.40.0 pin on
2026-12-10 ([evidence](validation/2026-12-10-apm-0.40.0-install-behavior.md)).
`apm targets`, native audit and the built CLI audit passed all 31 checks with no
drift against this repository's unchanged package source/projections.

A disposable single-pack Codex fixture confirmed that native installation creates
agent/skill projections, a lock and `.gitignore`. Native `install --dry-run` lists
packages but explicitly omits per-package stale-file cleanup; it is not an exact
projected-file diff. The prepared comparison adds fixed-catalog selection and
exact selected Codex projection/conflict evidence, and `ccon apm-install --plan` now
adds the exact manifest, lock and `.gitignore` bytes for one reviewed pack on a
Codex-only manifest (read-only, digest-bound). `ccon apm-install --apply <digest>`
writes that plan after a fresh digest-bound terminal approval and a passing
read-only native audit (direct verified writes, accepted ADR 0018 amendment /
D-080). `--update` and `--remove` plan and apply moving a pack from another commit to
its reviewed pin and removing a pack (the lock too, once no pack remains); on APM
0.40.0 each produced the same tree as native APM on a copy (2026-12-10), and VS Code
1.150 planned an update through the picker with the repository unchanged. VS Code offers both under Packs: **Plan pack install** (verified in VS Code
1.150 with APM 0.40.0: the task ran and the review opened, repository unchanged) and
**Apply a saved plan**, which continues in a terminal for the typed confirmation.
Plans now reproduce a repository's own Markdown skills under `.apm/skills` (local
source): they are staged, compared and bound to the plan, refreshing or removing a
deployed local skill is blocked as native APM 0.40.0 refuses it without its own
receipt, and anything else under `.apm` is refused; each verified case matched native
APM on a copy (2026-12-10). Plans also cover every combination of the six
validated targets (`copilot`, `claude`, `codex`, `kiro`, `antigravity`,
`agent-skills`) that `apm.yml` declares, with an exact per-target projection allowlist;
each verified six-target and subset case matched native APM on a copy (2026-12-10).
A real VS Code 1.150 click-through of the installed VSIX (2026-12-10) planned and
applied an add and a removal, typing the confirmation code in the task terminal. Cancel
and a wrong code wrote nothing, and the add matched native APM
([evidence](validation/2026-12-10-vscode-pack-apply-clickthrough.md)). After the last
pack is removed, plans keep the empty lock when `apm_modules/` is missing, as native APM
does (owner decision, 2026-12-11; applied tree identical to native). An update through the UI
also matched native APM, and so did a keyboard-only run once the apply terminal took
focus (fixed). With Orca 46.1 every step was read; the approval prompt now opens with
a short line that a screen reader reads and that says where the code is (fixed). Not
covered: NVDA, JAWS and VoiceOver. The empty format-2 lock an in-place native removal
leaves is read (planning over it matched native APM on 0.40.0, 2026-12-10). See [APM workflows](APM-WORKFLOWS.md).

## Active delivery work

The owner accepted ADR 0019 on 2026-11-05 as the design baseline for **+**
catalog/version discovery, **− / ×**
pending removals committed through **Save**, an illuminated **Orchestrator**
refresh after additions, and Save-triggered reevaluation after removals. The
chosen quality path is metadata validation plus approved AI review, with delta
analysis and safe cache reuse. A short first-use/default/Redo interview produces
the supplied blueprint's ten context files and live routing/handoff contracts.
These controls/interview/files are **not implemented yet**. Acceptance does not
authorize provider calls, customer artifact application, cloud changes or
publication. See [APM workflows](APM-WORKFLOWS.md) and accepted [ADR 0019](adr/0019-pack-controls-and-orchestrator-blueprint.md).

A bounded VS Code **Orchestrator status** inspection now presents local pack
inventory and interview-draft evidence while labeling team review, accepted
baseline, application and runtime consumption as pending/unknown. It does not
implement the accepted pack controls or activate the blueprint; #140/#142 remain
open. See [APM workflows](APM-WORKFLOWS.md).

The #246 planner checks for an accepted blueprint at plan time and records
pending status and remediation in CLI output and the run summary. The supported
matching route is a verified-source **manual referral**, not a named native
execution. Receipt issuance and native bindings are not shipped by this slice;
ordinary workspaces without an accepted receipt continue on the generic lanes.

- [#139](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/139): a row contract
  test (`tests/vscode/extension-events.test.ts`) now walks every row of the three views and
  requires each command to be registered, contributed and to produce a visible result, and
  each inert leaf to explain itself. The Marketplace 0.2.0 package passed the 12-check
  installed-VSIX smoke on Linux (VS Code 1.150.0) after a clean-machine watcher fix
  ([evidence](validation/2026-12-10-marketplace-vsix-smoke.md)). A keyboard click-through of
  an installed VSIX on Windows 11 ARM64 on 2026-12-12 passed task-end refresh, repository
  isolation, read-only packaged defaults, keyboard row actions and no process at activation.
  It also found and fixed a first run from a terminal staying hidden on a clean machine
  ([evidence](validation/2026-12-12-windows-vsix-clickthrough.md)). A follow-up session
  passed failed and cancelled tasks, multi-root repository selection, the three Refresh
  buttons and Restricted Mode in a real window; the multi-root status bar wording it noted is
  fixed. A Doctor session showed installed, signed-in, not-signed-in, healthy and untrusted
  client states kept apart; the literal Markdown in tooltips it found is fixed, and Workstation
  no longer calls a client installed when only a Windows batch wrapper of it (npm's
  `codex.cmd`) was found. An audit of every acceptance criterion on 2026-12-13, with Codex
  and Antigravity as outside reviewers, found and fixed more gaps: **Plan a Task** now records
  a planned run that appears in Runs, the worst outcome of concurrent tasks wins, run actions
  are bound to their identity, commands ask for a repository instead of doing nothing, a
  malformed `.code-conductor/config.json` no longer stops activation, Packs rows follow APM
  file changes, and Doctor no longer calls a lock file verified. The same build passed
  on a second host, Linux arm64 under WSL. A re-audit after #140, #141 and #142
  ([evidence](validation/2026-12-12-windows-vsix-clickthrough.md#re-audit-after-140-141-and-142-2026-12-13))
  found no product defect and added tests: the row and Command Palette contract with
  knowledge, a pull request and packs, and activation without processes on a warm start and
  with PATH probes only on a first run. #139 is closed; its remaining scope moved to
  follow-ups. Durable repository identity is specified in
  [ADR 0026](adr/0026-durable-repository-identity.md): new runs match Git roots,
  while historical path matches are labeled read-only. Other follow-ups include live Doctor
  trusted and billed-key states
  ([#261](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/261)), macOS and
  screenshots ([#262](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/262)) and
  untested edges ([#263](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/263);
  Ctrl+C now shows a task as cancelled, and folder changes and APM counts were checked
  live, [evidence](validation/2026-12-15-issue-263-cockpit-edges.md)).
- [#140](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/140): an audit of
  every acceptance criterion on 2026-12-13
  ([evidence](validation/2026-12-13-issue-140-audit.md)) fixed three gaps: pull request and
  checks links from the run's journal (origin checked on click), Source Control limited to
  the selected repository's worktrees, and view-level tests for refused approvals and
  action clicks. #140 was closed on 2026-12-13; its remaining scope moved to follow-ups:
  the `human_required` status, assignment and approval timestamps and head commit
  ([#251](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/251), done 2026-12-15: the runtime records them and the Runs view and summary show them), a re-plan command and Gatekeeper links ([#252](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/252); Re-plan done 2026-12-15, Gatekeeper links moved to [#283](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/283), implemented 2026-12-24 under D-086: `ccon github-gate --run` records what it read with the run, and the Runs view and summary show that record or say none is recorded; no live VS Code walkthrough yet), an executed R2 tree,
  absent-provider and run-switching tests ([#253](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/253)), and activation timing with a live
  VSIX walkthrough ([#254](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/254); done on Linux 2026-12-15, [evidence](validation/2026-12-15-issue-254-265-runs-knowledge-sidebar.md): warm activation 73–108 ms with no child process, the four run states, Re-plan and the knowledge layer in an installed VSIX, and a keyboard pass; the screen-reader pass moved to [#285](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/285)).
  The #253 tests were added on 2026-12-13 (the three tests marked #253 in
  `tests/vscode/extension-events.test.ts`). They are unit tests against a mocked VS Code
  host; they do not replace the live walkthrough in #254.
- [#142](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/142): full APM
  select/preview/approve/install/audit/update/removal workflow. An audit of every acceptance
  criterion on 2026-12-13, with Codex and Antigravity as outside reviewers, found and fixed
  gaps: the audit now runs sandboxed without a repository policy, the review shows exact
  contents and diffs, a no-op apply reports `unchanged`, restoration never goes through a
  symlink, and the sidebar shows drift against the lock and the last passing audit. A real
  plan, apply and audit with APM 0.40.0 and bubblewrap passed in a WSL scratch repository
  ([evidence](validation/2026-12-13-issue-142-audit.md)). A re-audit after #141 added a
  Packs **Related knowledge** row, so criterion 7 is partly met (manifest-level backlinks
  only). #142 is closed; its remaining scope moved to follow-ups: planner use of packs
  ([#246](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/246)), presets
  ([#247](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/247)), per-pack and
  catalog backlinks ([#248](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/248))
  and the live VSIX smoke required before release claims
  ([#249](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/249)). That smoke ran
  on Linux with VS Code 1.150.0 on 2026-12-15: plan, review, apply and audit; drift and a
  blocked plan; Restricted Mode and a missing APM CLI each matched the docs and started no
  APM process. On an unsupported host (VS Code's web server, a non-WSL remote), preview,
  plan and apply were refused with their explanation; **Audit Packs** still ran APM's
  audit, and is now refused on such hosts too, rechecked live
  ([evidence](validation/2026-12-15-issue-249-vsix-pack-smoke.md)).
- [#141](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/141):
  knowledge is now opt-in and off by default, and **Set Up Knowledge Vault** creates the
  first notes in an empty vault through the Obsidian CLI after a full preview
  ([ADR 0023](adr/0023-optional-knowledge-layer-via-obsidian-cli.md)). Its plan-and-write
  path ran once against Obsidian 1.15.1 on 2026-12-13, through a test harness rather than the
  VS Code command ([evidence](validation/2026-12-13-issue-140-audit.md#live-obsidian-run)). On-demand note-text search added (no retained index). An
  audit of #141 on 2026-12-13 ([evidence](validation/2026-12-13-issue-141-audit.md)) added
  opening a note's declared sources and finding notes from a source, and recorded a
  [dogfood walkthrough](KNOWLEDGE-WALKTHROUGH.md) against a real Obsidian 1.15.1. That
  walkthrough included the Obsidian URI opening the exact note. #141 was closed on
  2026-12-13; its remaining scope moved to follow-ups: a live VSIX walkthrough ([#254](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/254)),
  CLI diagnostics ([#255](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/255); implemented as the read-only `ccon knowledge` over a shared `@code-conductor/knowledge` package, [ADR 0028](adr/0028-shared-knowledge-index-and-cli-diagnostics.md) proposed, awaiting review and a Linux test run), Windows CI and a decision on Windows, macOS and Remote - WSL
  indexing ([#256](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/256); decided in [ADR 0032](adr/0032-remote-wsl-knowledge-and-windows-ci.md): Remote - WSL supported, native Windows and macOS still refused, and a `knowledge-windows` CI job, all awaiting validation under D-091), an Agent entry point ([#257](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/257)), and a reviewed write workflow for
  existing notes ([#258](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/258)). The
  guarded VS Code command is registered under accepted [ADR 0030](adr/0030-reviewed-managed-knowledge-writes.md)
  but refuses on current hosts: writer exclusion and metadata preservation
  are not verified. No automatic vault write is authorized by connection.
- #137 (a cloud-synced Second Brain) was closed as not planned on 2026-12-10: the
  owner confirmed it was never Code Conductor scope, so #138's Second Brain item is out
  of scope. The optional local knowledge navigation (#141) is unaffected.
- [#138](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/138): an audit of
  every acceptance criterion on 2026-12-13
  ([evidence](validation/2026-12-13-issue-138-audit.md)) fixed one gap: in an empty
  window, Runs showed a **Select a repository** row that hid its **Open Folder** welcome
  and opened an empty picker. New tests sweep five sidebar states for product icons, theme
  colours, spoken state, label length and the commands rows may run, and guard against a
  webview or remote asset. #138 is closed; the live narrow-sidebar, theme, keyboard and
  screen-reader checks moved to
  [#265](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/265). Its narrow-sidebar
  (220 px), theme (dark, light, both high-contrast) and keyboard checks were done on Linux on
  2026-12-15 ([evidence](validation/2026-12-15-issue-254-265-runs-knowledge-sidebar.md)). They found two problems, both fixed: runs with similar objectives looked
  identical, so a run's label now starts with its start time; and the run row's inline action
  was drawn as its title over the row, so it now has an icon. The screen-reader pass moved to [#285](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/285).
- [#14](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/14) was closed on
  2026-12-13 after an audit of its acceptance criteria
  ([evidence](validation/2026-12-13-issue-14-release-audit.md)). The v0.2.0 Release run passed
  every job, including the Marketplace publish. The v0.2.0 checksums and the strict
  provenance check verify. The Marketplace package installed into a clean Linux profile. A
  pre-release channel (odd minor versions) and a standalone `ccon` CLI release asset are
  implemented in the Release workflow but not yet exercised by a tag
  ([#267](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/267), ADR 0034, D-093). The privacy and
  telemetry disclosure and the Marketplace signature check were added on 2026-12-13
  ([#268](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/268); README "Privacy
  and telemetry", `tests/policy/privacy-disclosure.test.ts`).
  Earlier history: re-verified 2026-12-09:
  the v0.1.3 release's checksums and build-provenance attestation verify, and its
  release, attest and draft jobs passed. The Marketplace publish was denied because
  the workflow's Entra application was not yet a member of the `hybridcloudworks`
  publisher (Step 5 of [Marketplace publishing](MARKETPLACE-PUBLISHING.md)). The owner
  added it and removed the stray drafts; v0.2.0 published to the Marketplace on
  2026-12-10. Clean-profile installation from the Marketplace passed on Linux the same day
  ([record](validation/2026-12-10-marketplace-vsix-smoke.md)).

## Limits to retain

- Linux installed-VSIX command/document/task smoke passed as recorded above.
  Clean Windows, exhaustive interactive click-through and a real Obsidian walkthrough in VS Code
  remain outstanding. Mocked extension-host/URI tests are separate evidence.
- Kiro modify remains fail-closed; Antigravity unattended execution stays blocked. It was
  re-checked on agy 1.5.30 on 2026-12-13: a headless `accept-edits` run wrote outside its
  workspace ([evidence](validation/2026-12-13-issue-18-agy-revalidation.md)). #18 is closed.
  It was re-checked again on agy 1.6.7 on 2026-12-31 under
  [#269](https://github.com/saulpatinojr/Proj-Code_Conductor/issues/269) with the same result
  ([evidence](validation/2026-12-31-issue-269-agy-revalidation.md)); the block stands.
- Context file reads and knowledge indexing require Linux descriptor protection (local
  Linux or WSL; ADR 0032). The context optimizer MCP transport remains experimental.
- No release, Marketplace publication, cloud provisioning or GitHub Project board
  change was performed during these implementation slices.
- PR creation and merge are owner-authorized after required checks; runtime
  provider/disclosure/commit/deployment approvals remain action-specific.
- R3 is available only through the protected route `ccon r3-run`: its fixed
  `synthetic-canary`, `build`, and `test` operations run on the exact reviewed
  snapshot in a disposable, network-disabled Windows Sandbox guest with only a
  per-run read-only input folder and writable output folder. The `build` and
  `test` operations stage official checksum-verified Node and MinGit archives
  plus an npm cache produced from the committed lockfile with scripts disabled;
  the guest verifies those bindings and runs only the fixed operation. Each run
  needs the owner's recorded runner profile and Hello key fingerprint, an
  interactive owner approval of a one-use grant bound to the full launch, and a
  fresh owner Windows Hello signature; agents verify but never approve.
  Providers, gate commands, credentials, networking and cloud targets remain
  unavailable inside the guest, and `ccon run` still blocks every R3 provider
  assignment. Tests use a mocked host, guest and Hello key. The owner verified
  `synthetic-canary` on 2026-12-22 at `12ddc9c` and offline `build` on
  2026-12-23 at `3f0c5dd`; offline `test` is implemented but not
  owner-verified, and the owner accepted the `build` proof for R3 offline. Any
  future `test` launch still needs its own one-use approval and Windows Hello
  signature (see
  [owner verification](#r3-and-r4-protected-paths-owner-verified-2026-12-22) and
  [details](HANDOFFS.md#r3-protected-path-ccon-r3-run)). From a clean local main
  equal to origin/main, the owner runs either operation in an interactive
  Windows PowerShell 5.1 console using
  `& .\tests\r3-harness\Start-R3Run.ps1 -Operation build` or
  `& .\tests\r3-harness\Start-R3Run.ps1 -Operation test`.
- R4 is available only as one protected route, `ccon r4-run`: one pre-declared
  action (target, acting identity, operation and parameters, blast radius,
  recovery) is planned with no side effect, then executed only after the plan
  matches the owner-reviewed digest, the owner approves the exact action in an
  interactive terminal, and a fresh owner Windows Hello signature over that
  binding verifies; drift or expiry refuses before the one-use grant is spent,
  and recovery runs after a failure. The only adapter that can execute is the
  owner-local `local-marker` canary (create, verify and remove one marker file
  outside the checkout); cloud adapters are refused and no R4 path uses a
  credential or the network. Tests use a mocked adapter, approver and Hello key
  plus the real marker adapter in a temporary directory. The owner ran the canary
  (`tests/r4-harness/Start-R4Canary.ps1`) on a host on 2026-12-22 at `12ddc9c`;
  it completed, including the Windows Hello step and recovery (see
  [owner verification](#r3-and-r4-protected-paths-owner-verified-2026-12-22) and
  [details](HANDOFFS.md#r4-protected-path-ccon-r4-run)). Live cloud R4 work stays
  refused until the owner separately authorizes a named target, identity,
  operation and recovery.
- The standalone synthetic harness permits one owner-run Windows Sandbox
  canary under the [canonical canary runbook](../tests/r3-harness/CANARY-RUNBOOK.md)
  on a host named only in an owner-local allowlist. The tracked list is
  empty, and evidence omits the hostname.
  Remove the local allowlist after the canary (roadmap step 2.7). An earlier
  canary supports a synthetic isolation result only; the extended probes and
  authenticated broker channel still need an owner-run canary. The synthetic
  harness now requires Windows Hello with typed confirmation and an
  owner-reviewed fingerprint for a standard key. Native enrollment and signing
  remain unverified. The harness does not enforce Windows' no-cache behavior:
  the owner must see and complete a fresh Hello prompt for every approval or
  abort before launch. No-cache and VBS-enclave provisioning need a future native
  helper. Same-user tampering remains out of scope. The standalone harness itself enables neither R3 nor R4 execution.

## Incremental knowledge parsing follow-up

The `feat/knowledge-incremental-index` branch adds a bounded metadata-only parsing
cache for explicit knowledge browsing. Descriptor-bound note/source reads and
click-time verification still run each time. Relationships are rebuilt, renamed
notes use their new path/title, and deleted entries are pruned. The cache is
owner-process memory only (200 entries / 2 MiB serialized metadata); connection,
repository/folder changes and disposal clear it. This is incremental parsing,
not a background watcher, persistent semantic index, remote verification or vault
write workflow. Local validation passed: typecheck, **78 files / 703 passed /
33 skipped**, repository validation and standalone bundle/default smoke.
Independent read-only review found no blockers; installed Obsidian/desktop and
whole-workstream acceptance remain separate. The associated PR records packaging
and GitHub gate evidence.

## Prepared plan-review details

Branch `feat/plan-review-details` adds a read-only plan-detail entry and summary
fields for stored requested specializations, acceptance criteria/constraints,
stance, billing lane and chosen versus result-reported provider identities. It
explains action-specific approval boundaries while labeling absent historical
command/readiness snapshots unknown. This presentation does not grant authority
or complete the full #140 acceptance; future snapshot capture and desktop
walkthroughs remain separate.

## Prepared future-plan snapshots

Branch `feat/plan-provenance-snapshot` adds optional version-1 planning provenance
for future CLI plans and persisted runtime runs: actual requested/inferred routing
hints, provided-inventory membership (not sign-in/trust), and non-executing gate
command/prerequisite previews. Older manifests remain readable and unknown. A
preview is provisional original-repository evidence; execution still resolves its
worktree command plan and obtains fresh approvals. This does not enable a client,
a gate, a package installation or deployment, and does not close #140.
