#Requires -Version 5.1
<#
.SYNOPSIS
  Owner-run R4 local canary: one approved, reversible, owner-local side effect through `ccon r4-run`.

.DESCRIPTION
  Verifies a clean local main checkout equal to origin/main, asks only for your recorded Windows
  Hello fingerprint and an existing scratch directory outside the checkout, builds the CLI, writes
  one R4 action declaration (create one `ccon-r4-canary-*.txt` marker, verify it, then remove it),
  prepares its plan with no side effect, and then runs `ccon r4-run` so that YOU approve the exact
  action in this terminal and sign it with Windows Hello. This script never answers either prompt.
  No cloud resource, credential or network call is involved.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$r3Harness = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\r3-harness'))
. (Join-Path $r3Harness 'R3CanaryPreflight.ps1')

if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or
    $Host.Name -cne 'ConsoleHost' -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
  throw 'Run the R4 canary directly in an interactive Windows PowerShell 5.1 console without redirection.'
}

function Test-R4Inside([string]$Child, [string]$Parent) {
  $p = $Parent.TrimEnd('\') + '\'
  return ($Child.TrimEnd('\') + '\').StartsWith($p, [StringComparison]::OrdinalIgnoreCase)
}

function Get-R4Field([object]$Object, [string]$Name) {
  if ($null -eq $Object) { return $null }
  $property = $Object.PSObject.Properties[$Name]
  if ($property) { return $property.Value }
  return $null
}

function Get-R4ScratchDirectory([string]$RepoRoot, [string]$ConductorHome) {
  $raw = Read-Host 'Enter an existing local scratch directory outside this checkout for the R4 canary marker'
  if (-not $raw -or -not [IO.Path]::IsPathRooted($raw) -or $raw.StartsWith('\\')) { throw 'The scratch directory must be an absolute local path (not a network share).' }
  $full = [IO.Path]::GetFullPath($raw).TrimEnd('\')
  if ([IO.Path]::GetPathRoot($full).TrimEnd('\') -ieq $full) { throw 'The scratch directory must not be a drive root.' }
  if (Test-R4Inside $full $RepoRoot) { throw 'The scratch directory must be outside this checkout.' }
  if (Test-R4Inside $full $ConductorHome) { throw 'The scratch directory must be outside the Code Conductor home.' }
  for ($dir = [IO.DirectoryInfo]::new($full); $null -ne $dir; $dir = $dir.Parent) {
    $item = Get-Item -LiteralPath $dir.FullName -Force
    if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'The scratch directory must be an existing directory reached without links or junctions.'
    }
  }
  return $full
}

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
Push-Location -LiteralPath $repo
try {
  $reviewedCommit = Get-R3ReviewedCommit $repo
  Import-Module (Join-Path $r3Harness 'R3HelloApproval.psm1') -Scope Local
  $helloPin = Get-R3CanaryHelloPin $r3Harness ''

  $conductorHome = $env:CODE_CONDUCTOR_HOME
  if (-not $conductorHome) { $conductorHome = Join-Path $env:USERPROFILE '.code-conductor' }
  $conductorHome = [IO.Path]::GetFullPath($conductorHome).TrimEnd('\')
  $scratch = Get-R4ScratchDirectory $repo $conductorHome

  $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $node -or (Split-Path -Leaf $node.Source) -ine 'node.exe') { throw 'Install an official Node.js 22 or newer Windows release and add it to PATH.' }
  $npm = Join-Path (Split-Path -Parent $node.Source) 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { throw 'The npm CLI must be installed alongside the selected node.exe.' }
  & $node.Source $npm ci --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw 'npm ci --ignore-scripts failed; nothing was planned or executed.' }
  & $node.Source $npm run build:ts
  if ($LASTEXITCODE -ne 0) { throw 'npm run build:ts failed; nothing was planned or executed.' }
  $cli = Join-Path $repo 'packages\cli\dist\index.js'
  if ((Get-R3ReviewedCommit $repo) -cne $reviewedCommit) { throw 'The reviewed commit changed during preparation; nothing was planned or executed.' }

  $runDir = Join-Path $conductorHome ('r4-canary\' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $runDir
  $declarationPath = Join-Path $runDir 'action.json'
  $marker = 'ccon-r4-canary-' + [guid]::NewGuid().ToString('N') + '.txt'
  $declaration = [ordered]@{
    version = 1
    actionId = 'local-marker-canary'
    adapter = 'local-marker'
    target = [ordered]@{ kind = 'local-directory'; identifier = $scratch }
    identity = [ordered]@{ provider = 'local-os'; principal = [Environment]::UserName }
    operation = [ordered]@{ name = 'create-marker'; parameters = [ordered]@{ marker = $marker } }
    blastRadius = "Creates one new file named $marker in $scratch. No existing file is read, changed or removed; nothing outside that directory is touched; no credential or network is used."
    recovery = [ordered]@{ plan = "Remove $marker only if it still has the planned content, then confirm it is absent."; trigger = 'always' }
  }
  [IO.File]::WriteAllText($declarationPath, ($declaration | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))

  $planned = (& $node.Source $cli r4-run $declarationPath --plan) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "The R4 plan was refused; nothing was executed. $planned" }
  $plan = $planned | ConvertFrom-Json
  if ($plan.status -cne 'planned' -or $plan.planSha256 -cnotmatch '\A[a-f0-9]{64}\z') { throw 'The R4 plan result is not usable; nothing was executed.' }
  Write-Host "Reviewed main: $reviewedCommit"
  Write-Host "R4 plan (no side effect yet): $($plan.plan.summary)"
  foreach ($line in $plan.plan.diff) { Write-Host "  $line" }
  Write-Host "Plan SHA-256: $($plan.planSha256)"
  Write-Host 'Next: ccon asks you to approve this exact action in this terminal, then Windows Hello asks you to sign it. Refuse either if anything differs.'

  $executed = (& $node.Source $cli r4-run $declarationPath --plan-sha256 $plan.planSha256 --owner-hello-sha256 $helloPin) -join "`n"
  $exitCode = $LASTEXITCODE
  $result = $null
  try { $result = $executed | ConvertFrom-Json } catch { $result = $null }
  $markerPath = Join-Path $scratch $marker
  $markerPresent = Test-Path -LiteralPath $markerPath
  if ($markerPresent) { Write-Warning "The marker is still present: $markerPath. Follow the recovery plan by hand." }
  if (-not $result) { throw "VOID: ccon r4-run returned no result (exit $exitCode). Check $scratch for $marker before any retry." }
  $manifestPath = Get-R4Field $result 'manifestPath'
  if ($manifestPath -and (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Write-Host "Run manifest (private): $manifestPath"
    Write-Host "Manifest SHA-256: $(Get-R3Sha256 $manifestPath). Record it in a separately controlled review record."
  }
  $status = [string](Get-R4Field $result 'status')
  if ($exitCode -ne 0 -or $status -cne 'completed') {
    $message = Format-R3Refusal ([string](Get-R4Field $result 'blocker')) @($helloPin)
    throw "VOID ($status): $message A retry needs a new plan and approval."
  }
  if (-not (Get-R4Field (Get-R4Field $result 'ownerPresence') 'verified') -or (Get-R4Field (Get-R4Field $result 'execution') 'status') -cne 'succeeded' -or
      (Get-R4Field (Get-R4Field $result 'verification') 'status') -cne 'verified' -or (Get-R4Field (Get-R4Field $result 'recovery') 'status') -cne 'recovered' -or $markerPresent) {
    throw 'VOID: the result does not show a verified execution followed by a verified removal.'
  }
  Write-Host 'R4 local canary completed: the approved marker was created, verified and removed. Preserve the manifest for independent review.'
} finally {
  Pop-Location
}
