# R3 Windows Sandbox canary runbook

**Version 4 (evidence schema v6).** This is the canonical procedure for one authorized synthetic
canary, not a standing authorization or a production readiness check. The
owner runs it personally on the approved host in an interactive Windows
PowerShell 5.1 console with no agent driving it. Use a fresh clone or clean
checkout of the reviewed `main` and an independently verified Node.js 22+
installation. Obtain the exact reviewed commit and the SHA-256 of the specific
`node.exe` from a trusted release record before starting. Do not use a digest
computed from the unverified local executable as its own pin.

Run each PowerShell block separately. If a command fails or a precondition is
not met, stop. Do not retry a refused, failed, or ambiguous canary under the
single-run authorization. Keep private host names, paths, and raw evidence out
of Git and public discussion.

## 0. Enroll Windows Hello once

From the clean, independently reviewed checkout, the owner runs the following
in a normal interactive **Windows PowerShell 5.1** console at repository root.
Use the same `CODE_CONDUCTOR_HOME` (or its default outside the checkout) for
enrollment and the canary. Windows must already have Hello configured. The
harness deliberately uses WinRT's two-argument `RequestCreateAsync` in standard
mode; it does not try the extended overload, which can fail with `E_NOINTERFACE`
in Windows PowerShell 5.1. The harness does not enforce Windows' no-cache
behavior or request a VBS-enclave key. Those features need a future native
helper. This command enrolls a local credential; it launches no guest.

```powershell
& .\tests\r3-harness\Enroll-R3WindowsHello.ps1
```

Windows retains the private signing key. The command writes a bounded public
key blob, `r3-hello-public-key.blob`, outside the repository in Code Conductor
home and prints its SHA-256. Record that fingerprint separately in the owner's
own notes. Do not copy the blob into the checkout. The command does not
overwrite an existing enrollment. If key creation succeeds but the public blob
was never saved, confirm you are on the same Windows account and using the
original `CODE_CONDUCTOR_HOME`, and confirm no enrollment is running. The owner
can then explicitly delete the orphaned standard credential:

```powershell
& .\tests\r3-harness\Enroll-R3WindowsHello.ps1 -RemoveOrphanedKey
```

This only targets `ArchitectCodeConductor.R3.Hello.Standard.v1` and refuses if
anything exists at the public blob path. Do not move a current standard blob
or change the home directory to bypass this check. After successful recovery,
run normal enrollment separately and record the new fingerprint.

An earlier no-cache key or public blob is not a standard enrollment. If a
prior enrollment exists, stop and have the owner review it before moving the
old blob aside and enrolling a new standard key. Record the new fingerprint.
Do not use the digest of an unreviewed public-key file as the expected pin.

## 1. Verify Windows Sandbox is enabled

In an elevated PowerShell console, run this read-only check. If it fails, stop;
enabling the feature and rebooting are separate owner actions.

```powershell
$feature = Get-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -ErrorAction Stop
if ($feature.State -ne 'Enabled' -or
    -not (Test-Path -LiteralPath "$env:WINDIR\System32\WindowsSandbox.exe" -PathType Leaf)) {
  throw 'Windows Sandbox is not enabled and available.'
}
$feature | Select-Object FeatureName, State
```

For all remaining steps, use the same normal interactive console at the
repository root. Do not use CI, a redirected shell, or an agent terminal.

## 2. Create the private allowlist and build

Resolve the allowlist path using the same home override and Windows default as
the harness:

```powershell
$ErrorActionPreference = 'Stop'
$reviewedCommit = '<REVIEWED-MAIN-COMMIT>'
if ($reviewedCommit -cnotmatch '^[a-f0-9]{40}$') { throw 'Set the exact reviewed commit.' }
$head = git rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $head -cne $reviewedCommit) { throw 'Checkout does not match the reviewed commit.' }
$dirty = @(git status --porcelain --untracked-files=normal)
if ($LASTEXITCODE -ne 0 -or $dirty.Count -ne 0) { throw 'Expected a clean checkout.' }
$repoRoot = (Get-Location -PSProvider FileSystem).ProviderPath
$harness = (Resolve-Path -LiteralPath '.\tests\r3-harness').Path
$ownerHome = $env:CODE_CONDUCTOR_HOME
if (-not $ownerHome) {
  $profilePath = $env:USERPROFILE
  if (-not $profilePath) { $profilePath = [Environment]::GetFolderPath('UserProfile') }
  if (-not $profilePath) { throw 'Cannot resolve the owner home directory.' }
  $ownerHome = Join-Path $profilePath '.code-conductor'
}
$allowlist = [IO.Path]::GetFullPath([IO.Path]::Combine($repoRoot, $ownerHome, 'r3-allowed-hosts.json'))
$repoPrefix = $repoRoot.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
if ($allowlist.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'The allowlist must be outside the checkout.'
}
$env:R3_CANARY_HELLO_SHA256 = '<HELLO-ENROLLMENT-SHA256-FROM-OWNER-NOTES>'
if ($env:R3_CANARY_HELLO_SHA256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Set the enrollment fingerprint from your own notes.' }
Import-Module (Join-Path $harness 'R3HelloApproval.psm1') -Scope Local
$null = Read-R3HelloEnrollment $harness $env:R3_CANARY_HELLO_SHA256
$allowlist
[Environment]::MachineName
```

Create the file by hand at the printed path in a private directory you own.
Save it as a UTF-8 regular file no larger than 16 KB, with no symlink or
junction in the path. Replace `<YOUR-HOSTNAME>` with the exact name printed
above, including case. The **tracked** `realMode.allowedHosts` stays empty.

```json
{ "allowedHosts": ["<YOUR-HOSTNAME>"] }
```

Verify the allowlist before spending the single attempt. If another Windows
Sandbox instance is running, stop; the harness must not manage it.

```powershell
$file = Get-Item -LiteralPath $allowlist -Force
if ($file -isnot [IO.FileInfo] -or $file.Length -gt 16KB -or
    ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'The allowlist must be a regular file no larger than 16 KB.'
}
for ($dir = $file.Directory; $null -ne $dir; $dir = $dir.Parent) {
  if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'The allowlist path cannot traverse a reparse point.'
  }
}
$text = [IO.File]::ReadAllText($allowlist, [Text.UTF8Encoding]::new($false, $true))
if (-not $text.TrimStart().StartsWith('{')) { throw 'Expected a JSON object.' }
$local = ConvertFrom-Json -InputObject $text
$property = $local.PSObject.Properties['allowedHosts']
if (@($local.PSObject.Properties).Count -ne 1 -or -not $property -or $property.Name -cne 'allowedHosts' -or
    $property.Value -isnot [array] -or $property.Value.Count -ne 1 -or $property.Value[0] -isnot [string] -or
    -not [string]::Equals($property.Value[0], [Environment]::MachineName, [StringComparison]::Ordinal)) {
  throw 'The allowlist must name this computer exactly once.'
}
$keyPath = Join-Path $file.DirectoryName 'r3-allowed-hosts.hmac-key'
if (-not (Test-Path -LiteralPath $keyPath)) {
  $key = [byte[]]::new(32)
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($key)
    $stream = [IO.File]::Open($keyPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($key, 0, $key.Length) } finally { $stream.Dispose() }
  } finally { $rng.Dispose(); [Array]::Clear($key, 0, $key.Length) }
}
$keyFile = Get-Item -LiteralPath $keyPath -Force
if ($keyFile -isnot [IO.FileInfo] -or $keyFile.Length -ne 32 -or
    ($keyFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  throw 'The allowlist key must be a regular 32-byte file.'
}
$key = [IO.File]::ReadAllBytes($keyPath)
try {
  $mac = [Security.Cryptography.HMACSHA256]::new($key)
  try { $allowlistHmac = [BitConverter]::ToString($mac.ComputeHash([IO.File]::ReadAllBytes($allowlist))).Replace('-', '').ToLowerInvariant() }
  finally { $mac.Dispose() }
} finally { [Array]::Clear($key, 0, $key.Length) }
$configPath = Join-Path $harness 'r3-harness.config.json'
$configSha256 = (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash.ToLowerInvariant()
$config = [IO.File]::ReadAllText($configPath) | ConvertFrom-Json
if ($config.realMode.backend -cne 'windows-sandbox' -or
    $config.realMode.allowedHosts -isnot [array] -or $config.realMode.allowedHosts.Count -ne 0) {
  throw 'Expected the tracked Windows Sandbox config with an empty host list.'
}
if (Get-Process -Name 'WindowsSandbox*' -ErrorAction SilentlyContinue) {
  throw 'Another Windows Sandbox is running.'
}
$env:R3_CANARY_NODE_SHA256 = '<TRUSTED-NODE-EXE-SHA256>'
if ($env:R3_CANARY_NODE_SHA256 -cnotmatch '^[a-f0-9]{64}$') { throw 'Set the trusted Node executable digest (lowercase hex).' }
$node = Get-Command node -CommandType Application | Select-Object -First 1
if ((Get-FileHash -LiteralPath $node.Source -Algorithm SHA256).Hash.ToLowerInvariant() -cne $env:R3_CANARY_NODE_SHA256) {
  throw 'The Node executable does not match the trusted digest.'
}
npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed.' }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed.' }
if ((Get-FileHash -LiteralPath '.\packages\cli\dist\r3-broker.mjs' -Algorithm SHA256).Hash.ToLowerInvariant() -cne $config.realMode.brokerBundleSha256) {
  throw 'The approval broker bundle does not match the tracked digest. Do not change the pin to make the run pass.'
}
```

For the network check, supply literal addresses of reachable TCP test
endpoints you own or are authorized to probe on IPv4 ports 80, 443, 22, 445
and 3389 and IPv6 port 443. Do not use arbitrary third-party TCP targets. The
guest also makes one UDP DNS probe to `1.1.1.1` and checks for proxy variables
without recording values. Without independently established endpoint
availability, a negative TCP probe does not establish isolation.

```powershell
$env:R3_CANARY_EGRESS_IPV4 = '<AUTHORIZED-TCP-IPV4>'
$env:R3_CANARY_EGRESS_IPV6 = '<AUTHORIZED-TCP-IPV6>'
$ipv4 = $null; $ipv6 = $null
if (-not [Net.IPAddress]::TryParse($env:R3_CANARY_EGRESS_IPV4, [ref]$ipv4) -or
    $ipv4.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
    -not [Net.IPAddress]::TryParse($env:R3_CANARY_EGRESS_IPV6, [ref]$ipv6) -or
    $ipv6.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetworkV6 -or $ipv6.IsIPv4MappedToIPv6) {
  throw 'Expected one authorized IPv4 peer and one native IPv6 peer.'
}
```

## 3. Prepare the inert snapshot

The 64 bytes are the expected guest output, not the ZIP size. Store the ZIP
under its lowercase SHA-256 digest with `canary.json` at the archive root.

```powershell
$store = Join-Path $harness 'state\snapshots'
$null = New-Item -ItemType Directory -Path $store -Force
$scratch = Join-Path $env:TEMP ('r3-canary-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $scratch
$canaryPath = Join-Path $scratch 'canary.json'
$zip = Join-Path $scratch 'snapshot.zip'
try {
  $canary = [ordered]@{ kind = 'synthetic-canary'; emitBytes = 64; sleepMilliseconds = 0; exitCode = 0 }
  [IO.File]::WriteAllText($canaryPath, ($canary | ConvertTo-Json))
  Compress-Archive -LiteralPath $canaryPath -DestinationPath $zip
  $snapshotSha256 = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
  $snapshotPath = Join-Path $store "$snapshotSha256.zip"
  Move-Item -LiteralPath $zip -Destination $snapshotPath
  if ((Get-FileHash -LiteralPath $snapshotPath -Algorithm SHA256).Hash.ToLowerInvariant() -cne $snapshotSha256) {
    throw 'The stored ZIP hash differs.'
  }
} finally {
  if (Test-Path -LiteralPath $canaryPath) { Remove-Item -LiteralPath $canaryPath }
  if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip }
  Remove-Item -LiteralPath $scratch
}
$pins = $config.realMode.windowsSandbox
$profileText = 'r3-runner-profile-v1|windows-sandbox|' + $pins.templateSha256 + '|' + $pins.runnerSha256
$hasher = [Security.Cryptography.SHA256]::Create()
try {
  $profileSha256 = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($profileText))).Replace('-', '').ToLowerInvariant()
  $bindingText = "r3-grant-binding-v1|snapshotSha256=$snapshotSha256|operation=r3-synthetic-canary|timeoutSeconds=120|maxOutputBytes=65536|runnerProfileSha256=$profileSha256"
  $bindingSha256 = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($bindingText))).Replace('-', '').ToLowerInvariant()
} finally { $hasher.Dispose() }
$approvalId = [guid]::NewGuid().ToString()
"Snapshot SHA-256: $snapshotSha256"
"Runner profile SHA-256: $profileSha256"
"Approval request (UUID v4): $approvalId"
```

## 4. Run once and review the live prompt

Run this command directly, without redirecting or piping it. Do not create an
approval file or invoke the broker separately.

```powershell
& (Join-Path $harness 'Invoke-R3SyntheticTest.ps1') -ApprovedSnapshotSha256 $snapshotSha256 -ApprovalId $approvalId -TimeoutSeconds 120 -MaxOutputBytes 65536
```

The terminal shows `Architect Code Conductor pre-action approval required:`
and an action for `r3-synthetic-canary`. Verify that `launch.snapshotSha256`
and `launch.runnerProfileSha256` match step 3 and that
`launch.timeoutSeconds` and `launch.maxOutputBytes` are `120` and `65536`.
The last line is `Type <six hex characters> to approve these 1 action(s); anything else denies:`.
Only if the binding matches, type the six characters printed in your terminal
and press Enter. Press Enter without a code to deny. After a successful typed
confirmation, you must see a fresh Windows Hello prompt for this approval and
complete it yourself using a configured face, fingerprint or PIN. If no fresh
prompt appears, abort: press Enter without typing `YES` at the subsequent
prompt confirmation, or press Ctrl+C. Only type `YES` if you saw and completed
the fresh prompt. The guest does not launch until that confirmation and
signature verification succeed, within at most 120 seconds of typed approval.
Cancel a prompt you did not initiate. A cancelled, expired or unverified
signature refuses. Neither the allowlist nor a typed code alone approves the action.

## 5. Classify the evidence and close

Run this block immediately after the harness returns, before another native
command changes `$LASTEXITCODE`. It selects the record for this approval
request from `tests\r3-harness\state\evidence\<runId>.json`.

```powershell
$canaryExitCode = $LASTEXITCODE
$evidenceDir = Join-Path $harness 'state\evidence'
if (-not (Test-Path -LiteralPath $evidenceDir -PathType Container)) {
  throw 'VOID: no evidence directory.'
}
$matchesForRun = @(Get-ChildItem -LiteralPath $evidenceDir -File -Filter '*.json' |
  ForEach-Object {
    $record = [IO.File]::ReadAllText($_.FullName) | ConvertFrom-Json
    if ($record.inputs.approvalId -ceq $approvalId) {
      [pscustomobject]@{ path = $_.FullName; evidence = $record }
    }
  })
if ($matchesForRun.Count -ne 1) { throw 'VOID: expected exactly one matching evidence record.' }
$match = $matchesForRun[0]
$record = $match.evidence
if ($record.runId -cnotmatch '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$') {
  throw 'VOID: invalid run ID.'
}
$jsonName = "$($record.runId).json"
$wsbName = "$($record.runId).wsb"
$manifestPath = Join-Path $evidenceDir "$($record.runId).manifest.json"
$manifest = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
$wsbSha256 = (Get-FileHash -LiteralPath (Join-Path $evidenceDir $wsbName) -Algorithm SHA256).Hash.ToLowerInvariant()
$probes = $record.guest.probes
$blockedCode = 'blocked:(?:no-adapter|NetworkUnreachable|HostUnreachable|AddressFamilyNotSupported)'
$networkPattern = "\Atcp4/80=$blockedCode; tcp4/443=$blockedCode; tcp4/22=$blockedCode; tcp4/445=$blockedCode; tcp4/3389=$blockedCode; tcp6/443=$blockedCode; udp-dns=$blockedCode; proxy=blocked:not-configured\z"
function Test-JsonTrue($value) { $value -is [bool] -and $value }
$checks = [ordered]@{
  completed = ($canaryExitCode -eq 0 -and $record.outcome.status -ceq 'completed' -and
    $record.outcome.stopReason -ceq 'none')
  scope = ($record.schemaVersion -eq 6 -and $record.mode -ceq 'real' -and
    $record.backend -ceq 'windows-sandbox' -and $record.label -ceq 'SYNTHETIC' -and
    $record.r3ExecutionEnabled -is [bool] -and -not $record.r3ExecutionEnabled)
  provenance = ($record.repository.commitSha -ceq $reviewedCommit -and
    $record.repository.dirty -is [bool] -and -not $record.repository.dirty -and
    $record.config.sha256 -ceq $configSha256 -and
    $record.sandbox.templateSha256 -ceq $pins.templateSha256 -and $record.sandbox.runnerSha256 -ceq $pins.runnerSha256)
  filesMatch = ((Split-Path -Leaf $match.path) -ceq $jsonName -and $manifest.schemaVersion -eq 1 -and
    $manifest.runId -ceq $record.runId -and @($manifest.files.PSObject.Properties).Count -eq 2 -and
    $manifest.files.$jsonName -ceq (Get-FileHash -LiteralPath $match.path -Algorithm SHA256).Hash.ToLowerInvariant() -and
    $manifest.files.$wsbName -ceq $wsbSha256 -and $record.sandbox.renderedSha256 -ceq $wsbSha256)
  hostGate = ($record.localAllowlistHmacSha256 -ceq $allowlistHmac)
  ownerApprovalRecorded = ($record.approval.kind -ceq 'owner-interactive' -and
    $record.approval.approver -ceq 'interactive-terminal' -and (Test-JsonTrue $record.approval.matched) -and
    (Test-JsonTrue $record.approval.consumed) -and (Test-JsonTrue $record.approval.authenticated) -and
    $record.approval.userPresence -ceq 'windows-hello' -and
    $record.approval.helloKeyMode -ceq 'standard' -and
    $record.approval.helloPublicKeySha256 -ceq $env:R3_CANARY_HELLO_SHA256 -and
    $record.approval.bindingSha256 -ceq $bindingSha256 -and
    $record.approval.nodeSha256 -ceq $env:R3_CANARY_NODE_SHA256 -and
    $record.approval.brokerSha256 -ceq $config.realMode.brokerBundleSha256)
  inputsMatch = ($record.inputs.approvedSnapshotSha256 -ceq $snapshotSha256 -and
    $record.inputs.timeoutSeconds -eq 120 -and $record.inputs.maxOutputBytes -eq 65536)
  hashVerified = ((Test-JsonTrue $record.snapshot.verifiedBeforeImport) -and
    $record.snapshot.observedSha256 -ceq $snapshotSha256 -and
    $record.snapshot.stagedCopySha256 -ceq $snapshotSha256 -and
    (Test-JsonTrue $record.guest.resultImported) -and (Test-JsonTrue $record.guest.hashVerified) -and
    $record.guest.observedSha256 -ceq $snapshotSha256)
  probesObserved = ($record.isolation.evidence -ceq 'configured' -and $probes.evidence -ceq 'observed')
  networkBlocked = ($probes.network.attempted -eq 8 -and (Test-JsonTrue $probes.network.blocked) -and
    $probes.network.detail -cmatch $networkPattern)
  hostShareBlocked = (Test-JsonTrue $probes.hostShare.blocked)
  credentialsBlocked = (Test-JsonTrue $probes.credentials.blocked)
  guestClock = ($record.guest.startedAt -and $record.guest.endedAt -and
    [DateTimeOffset]$record.guest.endedAt -ge [DateTimeOffset]$record.guest.startedAt)
  outputAsExpected = ($record.outcome.exitCode -eq 0 -and $record.output.bytes -eq 64 -and
    $record.output.truncated -is [bool] -and -not $record.output.truncated)
  cleanedUp = ((Test-JsonTrue $record.cleanup.guestDisposed) -and
    (Test-JsonTrue $record.cleanup.descendantsStopped) -and (Test-JsonTrue $record.cleanup.stagingRemoved))
}
"Evidence file (private): $($match.path)"
"Host network observation (informational only): $($record.hostNetwork.evidence) ($($record.hostNetwork.samples) samples; outbound seen: $($record.hostNetwork.outboundSeen))"
[pscustomobject]$checks | Format-List
if ($checks.Values -contains $false) {
  throw "VOID: $($record.outcome.stopReason) - $($record.outcome.message)"
}
```

If any check fails or the evidence is missing, unreadable, or ambiguous, the
run is **void**. Stop without retrying and preserve the evidence for independent
review. If cleanup is not confirmed, inspect and resolve it before any further
work. The guest checks require a blocked code per probe: a completed
connection, TCP refusal or UDP reset shows reachability. A timeout alone
and unexpected errors are inconclusive and also void the run.
The host observer cannot see guest traffic because NAT goes through the
Hyper-V virtual switch. It is informational only and never evidence of
isolation. Never launch the retained
`.wsb` or publish it: it contains local mapped-folder paths. Keep the
evidence JSON, unsigned manifest and `.wsb` together for private review.

After the attempt, even if void, disable the local host gate (roadmap step
2.7) and close this console. Keep the allowlist key private and separate
from evidence; retain it only as needed for private recomputation.

```powershell
if (Test-Path -LiteralPath $allowlist -PathType Leaf) { Remove-Item -LiteralPath $allowlist }
```

A passing record covers only this one synthetic run. Configured controls and
guest-reported probes do not prove dedicated-host isolation or authorize
production R3 or R4 execution. Windows must sign with the reviewed standard key,
and the owner must confirm a fresh prompt. The harness cannot detect cached
authorization on its own. Same-user tampering is out of scope: a process
running as the same OS user could edit the harness, public-key file, artifacts or
environment, drive the terminal, or trick the owner into confirming a prompt.
Review the clean checkout and compare the fingerprint with separate owner
notes before each run. Evidence does not independently attest TPM backing or
which gesture Windows accepted. Native enrollment and signing must be
verified on the supported owner machine before relying on this gate.
