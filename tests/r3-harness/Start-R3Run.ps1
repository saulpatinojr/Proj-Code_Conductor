#Requires -Version 5.1
<#
.SYNOPSIS
  Owner's one-command entry point for one synthetic launch through `ccon r3-run` (Windows Sandbox).

  Run it from a clean local main that equals the fetched origin/main, directly in an interactive
  Windows PowerShell 5.1 console. It builds, prints the runner profile digest to record, asks for
  the recorded Windows Hello fingerprint and runner profile digest, commits a canary-only snapshot
  in a temporary clone (never this checkout), computes the review digest and runs
  `ccon r3-run --operation synthetic-canary`. The owner answers the grant prompt and Windows Hello
  in this console; nothing here answers them. It prints the private evidence path and the result.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'R3CanaryPreflight.ps1')
. (Join-Path $PSScriptRoot 'R3RunOwner.ps1')

if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or
    $Host.Name -cne 'ConsoleHost' -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
  throw 'Run Start-R3Run.ps1 directly in an interactive Windows PowerShell 5.1 console without redirection.'
}

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node -or (Split-Path -Leaf $node.Source) -ine 'node.exe') { throw 'Install an official Node.js 22 or newer Windows release and add it to PATH.' }
$null = Get-R3NodeRelease $node.Source
$npm = Join-Path (Split-Path -Parent $node.Source) 'node_modules\npm\bin\npm-cli.js'
if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { throw 'The npm CLI must be installed alongside the selected node.exe.' }
$cli = Join-Path $repo 'packages\cli\dist\index.js'
$state = Join-Path $PSScriptRoot 'state'
Import-Module (Join-Path $PSScriptRoot 'R3HelloApproval.psm1') -Scope Local

$ops = @{
  ReviewedCommit = { param($root) Get-R3ReviewedCommit $root }
  SandboxReady = { Assert-R3OwnerSandboxReady $env:WINDIR }
  ReadHelloPin = { Get-R3CanaryHelloPin $PSScriptRoot $null }
  Build = {
    param($root)
    if (-not (Test-Path -LiteralPath $state)) { $null = New-Item -ItemType Directory -Path $state }
    foreach ($step in @('ci --ignore-scripts', 'run build')) {
      $log = Join-Path $state ('r3-run-npm-' + $step.Split(' ')[0] + '.log')
      $process = Start-Process -FilePath $node.Source -ArgumentList ('"{0}" {1}' -f $npm, $step) -WorkingDirectory $root -NoNewWindow -Wait -PassThru `
        -RedirectStandardOutput $log -RedirectStandardError "$log.err"
      if ($process.ExitCode -ne 0) { throw "npm $step failed (see $log and $log.err); nothing was launched." }
    }
    if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'The build did not produce the ccon CLI; nothing was launched.' }
  }
  ReadProfilePin = { param($observed) (Read-Host 'Enter the runner profile SHA-256 you recorded').Trim() }
  Clone = {
    param($root, $destination)
    & git clone --quiet --no-local -- $root $destination
    if ($LASTEXITCODE -ne 0) { throw 'Could not make the temporary clone.' }
  }
  Ccon = {
    param([string[]]$arguments)
    # stdout carries one JSON result; the grant prompt and Windows Hello use this console's stdin and stderr.
    $output = & $node.Source $cli @arguments
    @{ exitCode = $LASTEXITCODE; stdout = (@($output) -join "`n") }
  }
  Write = { param($text) Write-Host $text }
}

$null = Invoke-R3OwnerRun -RepoRoot $repo -StateRoot $state -Ops $ops
