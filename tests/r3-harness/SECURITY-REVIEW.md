# R3 synthetic canary: security review record

This records the independent, read-only review of the first owner-run
synthetic R3 canary attempt and the repository changes made in response. It
contains no evidence files, keys, fingerprints, host names or personal data.
The evidence bundle remains private to the owner and is not in this
repository.

## Scope

- Harness revision reviewed: merged commit
  `619a351893260372d34d0e9d4677f31ea2adcd64` (`tests/r3-harness`).
- Subject: one synthetic Windows Sandbox canary attempt and its private
  evidence bundle (evidence JSON, unsigned manifest, retained `.wsb`).
- Reviewer stance: critical, read-only. The reviewer did not edit files or run
  the canary. The fixes below were made by a separate implementing agent.
- Out of scope: R3/R4 execution, real workloads, any change to approval,
  allowlist, Hello or broker controls.

## Evidence levels

| Claim | Level |
|---|---|
| Harness source behavior and pins | static (repository source at the reviewed commit) |
| Probe results, approval, cleanup for the one attempt | configuration/observed in the private bundle, as read by the reviewer; not reproducible from this repository |
| Host gate closed after the attempt | owner-local observation reported by the coordinator; not repository evidence |
| Fixes in this change | static plus Tier-1 unit evidence (see Checks) |

## Reviewer conclusion

The reviewer conditionally accepted the attempt as a **candidate synthetic
isolation result for that one attempt only**. It is not universal egress
proof, does not cover any other host, build or configuration, and does not
authorize or enable R3 or R4 execution. The tracked config still has an empty
`realMode.allowedHosts` and `r3ExecutionEnabled` remains `false`.

The host-gate closure (removal of the owner-local allowlist) was not part of
the bundle. The coordinator subsequently observed that the default owner
allowlist was absent on the owner's host. That is an owner-local fact, not
evidence held in or verifiable from this repository.

## Findings and dispositions

### F-1 Medium: evidence manifest is unsigned and does not cover itself

- Location: `tests/r3-harness/EVIDENCE.md` (manifest paragraph),
  `Invoke-R3SyntheticTest.ps1` (manifest writer).
- Evidence: `<runId>.manifest.json` lists SHA-256 digests of the evidence JSON
  and `.wsb` but is unsigned and omits its own digest. Anyone able to replace
  the manifest and the files together produces a matching set.
- Impact: integrity checks inside the bundle cannot detect wholesale
  substitution; custody depends on who controls the bundle.
- Disposition: **mitigated by process, not cryptography.**
  `Start-R3Canary.ps1` now prints the manifest's own `Manifest SHA-256`
  once the evidence exists. `CANARY-RUNBOOK.md` section 5 and `EVIDENCE.md`
  require the owner to record that digest, the run ID and the reviewed commit
  in a separately controlled review record outside the evidence folder and
  this repository, and the reviewer to compare against it.
- What this proves: the bundle is byte-identical to what the owner recorded,
  so replacing the bundle without also altering the separate record is
  detectable.
- What it does not prove: who produced the files, that the harness ran
  unmodified, or that the recorded digest was captured honestly. Anyone who
  controls both the bundle and the record, including an agent running as the
  owner, can still produce a matching set. Signing was not added: a key kept
  beside the evidence, or usable by the same user session, would imply
  authenticity it cannot deliver. A sound signature needs a key and signer
  outside the owner's session, which is a separate design decision.
- Residual: open limitation. The first attempt's bundle predates this
  mitigation, so its manifest digest was not recorded independently at run
  time.

### F-2 Low: host-share probe treated any exception as blocked

- Location: `tests/r3-harness/R3GuestRunner.ps1`, former `Test-ShareDenied`.
- Evidence: `try { & $Attempt; $false } catch { $true }` classified every
  failure, including unexpected I/O, path or security errors, as blocked.
- Impact: an unrelated failure could be reported as a passed isolation probe.
- Disposition: **fixed.** `Get-ShareOutcome` / `Convert-ShareError` count
  only expected denials as `blocked` (input write: access denied or write
  protected; UNC listings: access denied, bad network path, bad network
  name, no network, network unreachable). Any other exception is
  `inconclusive:<reason>` and success is `reached:*`; either fails the
  `hostShare` probe, so the workload does not run and owner verification
  voids the attempt. UNC probes now use `[IO.Directory]` so the Win32 code is
  visible instead of PowerShell's generic "path does not exist". The detail
  field records one code per attempt and no paths or contents. The runner pin
  in `r3-harness.config.json` was updated.
- Residual: the expected-denial set is based on documented Win32 codes, not
  on the exception types of the reviewed attempt (the old runner did not
  record them). A real Sandbox that reports a different denial code will void
  the run (fail closed) rather than pass; that would need review before the
  set is widened.

## Checks

| Check | Command | Result |
|---|---|---|
| Tier-1 harness suite, Windows PowerShell 5.1 | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests\r3-harness\Test-R3Harness.Tier1.ps1` | passed (54 passed, 0 failed), including the new host-share classification case and the runner-pin check |
| Parse check of `Start-R3Canary.ps1` | `[Management.Automation.Language.Parser]::ParseFile(...)` | passed (0 parse errors); the new manifest-digest output was not exercised because no canary was run |
| Tier-1 harness suite, PowerShell 7 | `pwsh -NoProfile -File tests\r3-harness\Test-R3Harness.Tier1.ps1` | not run: `pwsh` was not executable in the implementing agent's sandbox |
| `tests/cli/r3-owner-approval.test.ts` (derives the runner profile from the pinned files) | `npm ci --ignore-scripts` then vitest | not run: dependency install was denied by the implementing agent's sandbox |

## Unverified

- Behavior of the new share classification inside a real Windows Sandbox
  guest; no canary was run for this change.
- The manifest-digest process on a real run; it depends on the owner
  following the runbook.
- Host-gate closure, beyond the owner-local observation above.
- `npm` build, typecheck, vitest and `ccon:validate` were not run; no
  TypeScript or packaged file changed.
