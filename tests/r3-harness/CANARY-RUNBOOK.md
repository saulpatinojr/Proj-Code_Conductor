# R3 Windows Sandbox canary runbook

**Version 5 (evidence schema v7).** This is the canonical procedure for one
authorized **synthetic** canary, not standing authorization, production readiness,
or permission for R3/R4 execution. The owner runs it personally on the approved
computer in a normal interactive **Windows PowerShell 5.1** console, with no
agent driving it. Use a clean checkout of independently reviewed `main` at the
matching fetched `origin/main` tip. The matching ref is a consistency check,
not proof of independent review.

## 0. One-time prerequisites

- Use an official stable Windows Node.js 22+ distribution with its matching
  npm installed. By default the runner identifies `node.exe` from its PE
  metadata without executing it and matches its SHA-256 against the exact
  version/architecture entry in `nodejs.org`'s official `SHASUMS256.txt`.
  If that source is unavailable, set `R3_CANARY_NODE_SHA256` or pass
  `-NodeSha256` with a separately verified lowercase SHA-256. Never use a
  hash computed from the local executable as its own trust anchor.
- Use the same `CODE_CONDUCTOR_HOME` as enrollment (default:
  `%USERPROFILE%\.code-conductor`). It must be private and outside the checkout.
  The owner-only host gate below must already exist; the runner does not
  create, change, or remove the allowlist or its HMAC key.
- Windows Hello must already be configured. If not yet enrolled for this
  canary, run the command below once from the repository root. This does
  not launch a guest.

```powershell
& .\tests\r3-harness\Enroll-R3WindowsHello.ps1
```

Windows retains the private signing key. The command writes
`r3-hello-public-key.blob` outside the repository and prints its fingerprint.
Record it separately in the owner's private notes. Do not use the digest of
an unreviewed blob as the expected pin. The module uses the WinRT two-argument
`RequestCreateAsync` in standard mode, not an enforced no-cache or VBS-enclave
key. It cannot overwrite an existing enrollment.

If key creation succeeded but the blob was never saved, confirm the same
Windows account and original `CODE_CONDUCTOR_HOME`, and that no enrollment is
running. The owner may then explicitly remove the orphaned standard credential:

```powershell
& .\tests\r3-harness\Enroll-R3WindowsHello.ps1 -RemoveOrphanedKey
```

This only targets `ArchitectCodeConductor.R3.Hello.Standard.v1` and refuses if
anything exists at the public blob path. Do not move a current blob or change
the home directory to bypass the check. After recovery, enroll normally and
record the new fingerprint. For an older no-cache enrollment, stop and have the
owner review it before moving the old blob aside and enrolling a standard key.

### Private host gate setup (only if not already prepared)

In the owner-private Code Conductor home directory, save a regular UTF-8
`r3-allowed-hosts.json` containing a single `allowedHosts` array with the exact
case-sensitive Windows computer name. The companion `r3-allowed-hosts.hmac-key`
must contain exactly 32 random bytes. Neither file nor its parent path may be a
link or junction. The tracked `realMode.allowedHosts` stays `[]`.

If the private directory already exists and is secured, this owner-only block
creates missing files without replacing existing ones. Run it separately from
the canary and do not paste its files, contents, or host information into Git.

```powershell
$ErrorActionPreference = 'Stop'
$harness = (Resolve-Path -LiteralPath '.\tests\r3-harness').Path
. (Join-Path $harness 'R3CanaryPreflight.ps1')
$allowlist = Get-R3AllowlistPath $harness
$directory = (Get-Item -LiteralPath (Split-Path -Parent $allowlist) -Force)
for ($dir = $directory; $null -ne $dir; $dir = $dir.Parent) {
  if ($dir -isnot [IO.DirectoryInfo] -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use a private directory with no reparse points.'
  }
}
function Write-NewCanaryFile([string]$Path, [byte[]]$Bytes) {
  $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try { $stream.Write($Bytes, 0, $Bytes.Length) } finally { $stream.Dispose() }
}
$keyPath = Join-Path $directory.FullName 'r3-allowed-hosts.hmac-key'
if (-not (Test-Path -LiteralPath $keyPath)) {
  $key = [byte[]]::new(32)
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($key); Write-NewCanaryFile $keyPath $key }
  finally { $rng.Dispose(); [Array]::Clear($key, 0, $key.Length) }
}
if (-not (Test-Path -LiteralPath $allowlist)) {
  $json = ConvertTo-Json -InputObject @{ allowedHosts = @([Environment]::MachineName) } -Compress
  Write-NewCanaryFile $allowlist ([Text.Encoding]::UTF8.GetBytes($json))
}
$null = Get-LocalHostAllowlistHmacSha256 $allowlist ([Environment]::MachineName)
```

## 1. Verify Windows Sandbox is enabled

Run this read-only check in an elevated PowerShell console. If it fails, stop;
enabling the feature and rebooting are separate owner actions.

```powershell
$feature = Get-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -ErrorAction Stop
if ($feature.State -ne 'Enabled' -or
    -not (Test-Path -LiteralPath "$env:WINDIR\System32\WindowsSandbox.exe" -PathType Leaf)) {
  throw 'Windows Sandbox is not enabled and available.'
}
```

## 2–4. Prepare, approve and launch once

From the repository root in the **normal interactive Windows PowerShell 5.1**
console, run this once, without piping or redirecting it:

```powershell
& .\tests\r3-harness\Start-R3Canary.ps1
```

The runner validates the clean checkout, checks the tracked pins and private
host gate, checks for existing Sandbox processes, verifies Node and Hello
enrollment, installs locked dependencies, builds, and creates the hash-named
inert snapshot. It does not show the Hello fingerprint: if
`R3_CANARY_HELLO_SHA256` is unset, enter the separately recorded value at
the masked prompt. The runner does not reuse approval IDs or retry.

No network peers are needed by default. With both `R3_CANARY_EGRESS_IPV4` and
`R3_CANARY_EGRESS_IPV6` unset, the guest uses documentation addresses and
requires explicit unreachable errors. To opt into peer testing, set **both**
variables only to independently verified, authorized TCP endpoints reachable on
IPv4 ports 80, 443, 22, 445 and 3389 and IPv6 port 443. A timeout is never a
pass. See [the evidence reference](EVIDENCE.md) for both modes.

1. At `Architect Code Conductor pre-action approval required:`, verify the
   operation is `r3-synthetic-canary` and that the snapshot and runner profile
   digests match the runner's displayed values. Verify the timeout is `120`
   seconds and the output cap is `65536` bytes. Only then type the six hex
   characters shown by the broker and press Enter. Enter without a code denies.
2. Complete the **fresh** Windows Hello prompt yourself with a configured
   face, fingerprint or PIN. Cancel any prompt you did not initiate.
3. Type `YES` only if you saw and completed that fresh prompt. If none appeared,
   press Enter without typing `YES` or abort with Ctrl+C. The owner must confirm
   within at most 120 seconds of typed approval. A cancelled, expired or
   unverified signature refuses. Neither the allowlist nor a typed code alone
   approves the action.

## 5. Preserve evidence and close the host gate

The runner prints the private evidence location and checks the evidence's
provenance, manifest, binding, snapshot, probes, output and cleanup before
calling it a **candidate synthetic isolation result**. A precondition failure
does not launch a guest. A refusal, failed check, missing evidence, or
ambiguous result is **void**; preserve any evidence and do not retry under
the one-time authorization. If cleanup is not confirmed, inspect and resolve it
before doing further work.

Keep the evidence JSON, unsigned manifest and rendered `.wsb` together for
independent, private review. Before handing them over, copy the printed
`Manifest SHA-256`, run ID and reviewed commit into a separately controlled
review record outside the evidence folder and this repository. The reviewer
compares the recomputed manifest digest with that record. This detects later
replacement of the bundle alone; it is not a signature and does not
authenticate who produced the files (see `EVIDENCE.md`). Never launch or publish the saved `.wsb`; it
contains private mapped-folder paths. Host network polling is informational
only and cannot see guest NAT traffic. No result enables R3/R4 execution.

After the attempt, even if void, close the owner-local host gate by removing
only its allowlist (roadmap step 2.7), then close the console. Retain the HMAC
key separately for private verification and keep it out of evidence bundles.

```powershell
$ErrorActionPreference = 'Stop'
$harness = (Resolve-Path -LiteralPath '.\tests\r3-harness').Path
. (Join-Path $harness 'R3CanaryPreflight.ps1')
$allowlist = Get-R3AllowlistPath $harness
if (Test-Path -LiteralPath $allowlist) {
  $null = Get-LocalHostAllowlistHmacSha256 $allowlist ([Environment]::MachineName)
  Remove-Item -LiteralPath $allowlist
}
```
