#Requires -Version 5.1
[CmdletBinding()]
param([string]$NodeSha256 = $env:R3_CANARY_NODE_SHA256)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'R3CanaryPreflight.ps1')

if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or
    $Host.Name -cne 'ConsoleHost' -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
  throw 'Run the canary directly in an interactive Windows PowerShell 5.1 console without redirection.'
}

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$previousNodePin = $env:R3_CANARY_NODE_SHA256
$previousHelloPin = $env:R3_CANARY_HELLO_SHA256
Push-Location -LiteralPath $repo
try {
  $reviewedCommit = Get-R3ReviewedCommit $repo
  Assert-R3OwnerSandboxReady $env:WINDIR

  $configPath = Join-Path $PSScriptRoot 'r3-harness.config.json'
  $configPin = Get-R3Sha256 $configPath
  $config = [IO.File]::ReadAllText($configPath) | ConvertFrom-Json
  if ($config.realMode.backend -cne 'windows-sandbox' -or $config.realMode.allowedHosts -isnot [array] -or
      $config.realMode.allowedHosts.Count -ne 0) {
    throw 'Expected the tracked Windows Sandbox config with an empty host list.'
  }
  $template = Join-Path $PSScriptRoot 'r3-sandbox.wsb.template'
  $pins = $config.realMode.windowsSandbox
  if ((Get-R3Sha256 $template) -cne $pins.templateSha256 -or
      (Get-R3Sha256 (Join-Path $PSScriptRoot 'R3GuestRunner.ps1')) -cne $pins.runnerSha256) {
    throw 'The Sandbox template or guest runner does not match its tracked pin.'
  }
  $network = Get-R3NetworkTargets $env:R3_CANARY_EGRESS_IPV4 $env:R3_CANARY_EGRESS_IPV6
  $templateXml = [xml][IO.File]::ReadAllText($template)
  $settings = $templateXml.SelectNodes('/Configuration/Networking')
  if ($settings.Count -ne 1 -or $settings[0].InnerText -cne 'Disable') { throw 'The pinned canary template must explicitly disable networking.' }

  $allowlist = Get-R3AllowlistPath $PSScriptRoot
  try { $allowlistHmac = Get-LocalHostAllowlistHmacSha256 $allowlist ([Environment]::MachineName) }
  catch { throw 'The existing owner-local allowlist or its HMAC key is missing or invalid. See the private host gate setup in the runbook.' }
  Import-Module (Join-Path $PSScriptRoot 'R3HelloApproval.psm1') -Scope Local

  $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $node -or (Split-Path -Leaf $node.Source) -ine 'node.exe') { throw 'Install an official Node.js 22 or newer Windows release and add it to PATH.' }
  $npm = Join-Path (Split-Path -Parent $node.Source) 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { throw 'The npm CLI must be installed alongside the selected node.exe.' }
  $nodePin = Get-R3VerifiedNodePin $node.Source $NodeSha256
  $helloPin = Get-R3CanaryHelloPin $PSScriptRoot $previousHelloPin

  & $node.Source $npm ci --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw 'npm ci --ignore-scripts failed; no canary was launched.' }
  & $node.Source $npm run build
  if ($LASTEXITCODE -ne 0) { throw 'npm run build failed; no canary was launched.' }
  $broker = Join-Path $repo 'packages\cli\dist\r3-broker.mjs'
  if (-not (Test-Path -LiteralPath $broker -PathType Leaf) -or (Get-R3Sha256 $broker) -cne $config.realMode.brokerBundleSha256) {
    throw 'The built approval broker does not match the tracked pin; do not change the pin to make the run pass.'
  }

  $state = Join-Path $PSScriptRoot 'state'
  $store = Join-Path $state 'snapshots'
  foreach ($directory in $state, $store) {
    if (-not (Test-Path -LiteralPath $directory)) { $null = New-Item -ItemType Directory -Path $directory }
    $item = Get-Item -LiteralPath $directory -Force
    if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'The canary snapshot store must be a directory with no reparse points.'
    }
  }
  $scratch = Join-Path $env:TEMP ('r3-canary-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $scratch
  $canary = Join-Path $scratch 'canary.json'
  $zip = Join-Path $scratch 'snapshot.zip'
  try {
    [IO.File]::WriteAllText($canary, '{"kind":"synthetic-canary","emitBytes":64,"sleepMilliseconds":0,"exitCode":0}')
    Compress-Archive -LiteralPath $canary -DestinationPath $zip
    $snapshotSha256 = Get-R3Sha256 $zip
    $snapshot = Join-Path $store "$snapshotSha256.zip"
    if (-not (Test-Path -LiteralPath $snapshot)) {
      [IO.File]::Copy($zip, $snapshot, $false)
    }
    if ((Get-R3Sha256 $snapshot) -cne $snapshotSha256) { throw 'The stored snapshot does not match its SHA-256.' }
  } finally {
    foreach ($file in $canary, $zip) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file } }
    Remove-Item -LiteralPath $scratch
  }

  if ((Get-R3ReviewedCommit $repo) -cne $reviewedCommit) { throw 'The reviewed commit changed during preparation; no canary was launched.' }
  Assert-R3OwnerSandboxReady $env:WINDIR
  $approvalId = [guid]::NewGuid().ToString()
  $timeout = 120
  $maxOutput = 65536
  $profileText = 'r3-runner-profile-v1|windows-sandbox|' + $pins.templateSha256 + '|' + $pins.runnerSha256
  $hasher = [Security.Cryptography.SHA256]::Create()
  try {
    $profilePin = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($profileText))).Replace('-', '').ToLowerInvariant()
    $bindingText = "r3-grant-binding-v1|snapshotSha256=$snapshotSha256|operation=r3-synthetic-canary|timeoutSeconds=$timeout|maxOutputBytes=$maxOutput|runnerProfileSha256=$profilePin"
    $bindingPin = [BitConverter]::ToString($hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($bindingText))).Replace('-', '').ToLowerInvariant()
  } finally { $hasher.Dispose() }

  Write-Host "Reviewed main: $reviewedCommit"
  Write-Host "Network probe mode: $($network.claim)"
  Write-Host "Verify the broker prompt: snapshot=$snapshotSha256; runner profile=$profilePin; timeout=$timeout; max output=$maxOutput."
  $env:R3_CANARY_NODE_SHA256 = $nodePin
  $env:R3_CANARY_HELLO_SHA256 = $helloPin
  $result = & (Join-Path $PSScriptRoot 'Invoke-R3SyntheticTest.ps1') -ApprovedSnapshotSha256 $snapshotSha256 -ApprovalId $approvalId -TimeoutSeconds $timeout -MaxOutputBytes $maxOutput
  $exitCode = $LASTEXITCODE
  if (-not $result -or -not (Test-Path -LiteralPath $result.evidencePath -PathType Leaf)) { throw 'VOID: the harness did not return an evidence record. Do not retry.' }
  $record = [IO.File]::ReadAllText($result.evidencePath) | ConvertFrom-Json
  if ($record.inputs.approvalId -cne $approvalId -or $record.outcome.status -cne $result.status) {
    throw 'VOID: evidence does not match this approval request. Do not retry.'
  }
  Write-Host "Evidence file (private): $($result.evidencePath)"
  $manifestPath = Join-Path (Split-Path -Parent $result.evidencePath) "$($record.runId).manifest.json"
  if ($record.runId -cmatch '\A[a-f0-9-]{36}\z' -and (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Write-Host "Manifest SHA-256: $(Get-R3Sha256 $manifestPath). Record it now in a separately controlled review record (runbook section 5); it is not a signature."
  }
  if ($record.outcome.status -ceq 'refused' -or $record.outcome.status -ceq 'stopped') {
    $message = Format-R3Refusal $record.outcome.message @($helloPin, $repo, $allowlist, $env:USERPROFILE, [Environment]::MachineName)
    throw "VOID: $message Do not retry."
  }
  if ($exitCode -ne 0 -or $record.outcome.status -cne 'completed') { throw 'VOID: the harness did not complete. Preserve the private evidence and do not retry.' }

  $expected = @{
    commit = $reviewedCommit; config = $configPin; template = $pins.templateSha256; runner = $pins.runnerSha256
    allowlist = $allowlistHmac; binding = $bindingPin; node = $nodePin; broker = $config.realMode.brokerBundleSha256
    hello = $helloPin; snapshot = $snapshotSha256; timeout = $timeout; outputCap = $maxOutput; network = $network.claim
  }
  Assert-R3CanaryEvidence $record $result.evidencePath $expected
  Write-Host 'Candidate synthetic isolation result only. Preserve the evidence for independent review and close the private host gate.'
} finally {
  $env:R3_CANARY_NODE_SHA256 = $previousNodePin
  $env:R3_CANARY_HELLO_SHA256 = $previousHelloPin
  Pop-Location
}
