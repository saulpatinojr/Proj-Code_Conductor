#Requires -Version 5.1
<#
.SYNOPSIS
  Owner's one-command entry point for one fixed R3 launch through `ccon r3-run` (Windows Sandbox).

  Run it from a clean local main that equals the fetched origin/main, directly in an interactive
  Windows PowerShell 5.1 console. The default synthetic-canary preserves the inert canary path.
  Use -Operation build or -Operation test for the exact committed repository snapshot; those modes
  stage official Node and MinGit archives plus a lockfile-derived npm cache before approval. The
  owner records the runner profile digest and Hello fingerprint, approves the exact run, and
  completes Windows Hello in this console; nothing here answers either prompt.
#>
[CmdletBinding()]
param(
  [ValidateSet('synthetic-canary', 'build', 'test')]
  [string]$Operation = 'synthetic-canary',
  [string]$NodeSha256 = $env:R3_CANARY_NODE_SHA256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'R3CanaryPreflight.ps1')
. (Join-Path $PSScriptRoot 'R3OfflineToolchain.ps1')
. (Join-Path $PSScriptRoot 'R3RunOwner.ps1')

if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or
    $Host.Name -cne 'ConsoleHost' -or [Console]::IsInputRedirected -or [Console]::IsOutputRedirected -or [Console]::IsErrorRedirected) {
  throw 'Run Start-R3Run.ps1 directly in an interactive Windows PowerShell 5.1 console without redirection.'
}

$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node -or (Split-Path -Leaf $node.Source) -ine 'node.exe') { throw 'Install an official Node.js 22 or newer Windows release and add it to PATH.' }
$nodePin = Get-R3VerifiedNodePin $node.Source $NodeSha256
$npm = Join-Path (Split-Path -Parent $node.Source) 'node_modules\npm\bin\npm-cli.js'
$script:R3CliPath = $null
$state = Join-Path $PSScriptRoot 'state'
Import-Module (Join-Path $PSScriptRoot 'R3HelloApproval.psm1') -Scope Local

function Write-R3BootstrapOutput([string]$Root, [string[]]$DirectoryParts, [string]$Name, [byte[]]$Bytes) {
  $directory = [IO.Path]::GetFullPath($Root)
  foreach ($part in $DirectoryParts) {
    $directory = Join-Path $directory $part
    if (Test-Path -LiteralPath $directory) {
      $entry = Get-Item -LiteralPath $directory -Force
      if (-not $entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The fixed CLI bootstrap refuses a non-directory or reparse-point output path.'
      }
    } else {
      $null = New-Item -ItemType Directory -Path $directory
    }
  }
  $destination = Join-Path $directory $Name
  if (Test-Path -LiteralPath $destination) {
    $entry = Get-Item -LiteralPath $destination -Force
    if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'The fixed CLI bootstrap refuses a non-file or reparse-point output.'
    }
  }
  $temporary = Join-Path $directory ('.r3-bootstrap-' + [guid]::NewGuid().ToString('N'))
  try {
    [IO.File]::WriteAllBytes($temporary, $Bytes)
    if (Test-Path -LiteralPath $destination) { [IO.File]::Replace($temporary, $destination, $null) }
    else { [IO.File]::Move($temporary, $destination) }
  } finally {
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
  }
}

function Write-R3BootstrapDefaults([string]$Root) {
  $names = @('roles', 'risk', 'capabilities', 'authorities', 'gates', 'mcp-catalog', 'references')
  $hashes = [ordered]@{}
  foreach ($name in $names) {
    $source = Join-Path (Join-Path $Root 'config') "$name.yaml"
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Required fixed CLI input is missing: config/$name.yaml" }
    $hashes["$name.yaml"] = Get-R3Sha256 $source
  }
  $manifest = [ordered]@{ version = 1; files = $hashes }
  $manifestBytes = [Text.UTF8Encoding]::new($false).GetBytes(($manifest | ConvertTo-Json -Depth 4) + "`n")
  foreach ($relativeDirectory in @('packages\policy\defaults', 'apps\vscode\defaults')) {
    $directoryParts = $relativeDirectory -split '\\'
    foreach ($name in $names) {
      $source = Join-Path (Join-Path $Root 'config') "$name.yaml"
      Write-R3BootstrapOutput $Root $directoryParts "$name.yaml" ([IO.File]::ReadAllBytes($source))
    }
    Write-R3BootstrapOutput $Root $directoryParts 'manifest.json' $manifestBytes
  }
  $schemaSource = Join-Path $Root 'packages\schemas\schema\contracts.schema.json'
  if (-not (Test-Path -LiteralPath $schemaSource -PathType Leaf)) { throw 'Required fixed CLI input is missing: packages/schemas/schema/contracts.schema.json' }
  Write-R3BootstrapOutput $Root @('apps', 'vscode', 'schema') 'contracts.schema.json' ([IO.File]::ReadAllBytes($schemaSource))
}

function Resolve-R3TsConfigPath([string]$Root, [string]$BaseDirectory, [string]$Reference) {
  if ([IO.Path]::IsPathRooted($Reference)) {
    $candidate = [IO.Path]::GetFullPath($Reference)
  } elseif ($Reference -match '\A\.{1,2}[\\/]') {
    $candidate = [IO.Path]::GetFullPath((Join-Path $BaseDirectory $Reference))
  } else {
    throw 'The fixed CLI bootstrap refuses package-based TypeScript project paths.'
  }
  $separator = [IO.Path]::DirectorySeparatorChar
  # Windows paths compare case-insensitively; case-sensitive file systems compare exactly.
  $comparison = if ($separator -eq '\') { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
  $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd($separator) + $separator
  if (-not $candidate.StartsWith($rootFull, $comparison)) {
    throw 'The TypeScript project graph or config inheritance escapes the reviewed repository.'
  }
  if (Test-Path -LiteralPath $candidate -PathType Container) {
    $candidate = Join-Path $candidate 'tsconfig.json'
  } elseif (-not (Test-Path -LiteralPath $candidate -PathType Leaf) -and
      [IO.Path]::GetExtension($candidate) -cne '.json') {
    $candidate += '.json'
  }
  if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { throw 'A referenced TypeScript config is missing.' }
  $relative = $candidate.Substring($rootFull.Length)
  $cursor = $rootFull.TrimEnd($separator)
  foreach ($part in ($relative -split '[\\/]')) {
    $cursor = Join-Path $cursor $part
    $entry = Get-Item -LiteralPath $cursor -Force -ErrorAction Stop
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw 'The TypeScript project graph contains a reparse point.'
    }
  }
  return $candidate
}

function Assert-R3TsConfigExtends([string]$Root, [string]$ConfigPath, [Collections.Generic.HashSet[string]]$Seen) {
  if (-not $Seen.Add($ConfigPath)) { return }
  $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json -ErrorAction Stop
  $extendsProperty = $config.PSObject.Properties['extends']
  if ($null -eq $extendsProperty -or $null -eq $extendsProperty.Value) { return }
  $extends = if ($extendsProperty.Value -is [array]) { @($extendsProperty.Value) } else { @($extendsProperty.Value) }
  foreach ($reference in $extends) {
    if ($reference -isnot [string]) { throw 'The fixed CLI bootstrap refuses a non-string TypeScript extends path.' }
    $base = Resolve-R3TsConfigPath $Root (Split-Path -Parent $ConfigPath) $reference
    Assert-R3TsConfigExtends $Root $base $Seen
  }
}

function Assert-R3CompilerOutputDirectories([string]$Root, [string]$Node, [string]$Tsc) {
  $rootPath = [IO.Path]::GetFullPath($Root)
  $separator = [IO.Path]::DirectorySeparatorChar
  $isWindowsPath = $separator -eq '\'
  $comparison = if ($isWindowsPath) { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
  $comparer = if ($isWindowsPath) { [StringComparer]::OrdinalIgnoreCase } else { [StringComparer]::Ordinal }
  $rootConfig = Join-Path $rootPath 'tsconfig.json'
  $queue = New-Object 'System.Collections.Generic.Queue[string]'
  $queue.Enqueue($rootConfig)
  $projects = New-Object 'System.Collections.Generic.List[string]'
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ($comparer)
  $extendsSeen = New-Object 'System.Collections.Generic.HashSet[string]' ($comparer)
  while ($queue.Count) {
    $configPath = Resolve-R3TsConfigPath $rootPath $rootPath $queue.Dequeue()
    if (-not $seen.Add($configPath)) { continue }
    $projects.Add($configPath)
    Assert-R3TsConfigExtends $rootPath $configPath $extendsSeen
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json -ErrorAction Stop
    $referencesProperty = $config.PSObject.Properties['references']
    if ($referencesProperty -and $referencesProperty.Value) {
      foreach ($reference in $referencesProperty.Value) {
        $referencePath = $reference.PSObject.Properties['path']
        if (-not $referencePath -or -not $referencePath.Value -or $referencePath.Value -isnot [string]) {
          throw 'The TypeScript project reference is malformed.'
        }
        $queue.Enqueue((Resolve-R3TsConfigPath $rootPath (Split-Path -Parent $configPath) $referencePath.Value))
      }
    }
  }

  Push-Location -LiteralPath $rootPath
  try {
    foreach ($configPath in $projects) {
      $output = @(& $Node $Tsc --showConfig --project $configPath 2>&1)
      if ($LASTEXITCODE -ne 0) { throw "TypeScript could not resolve the reviewed project config: $configPath" }
      $effective = ($output -join "`n") | ConvertFrom-Json -ErrorAction Stop
      $filesProperty = $effective.PSObject.Properties['files']
      $sourceFiles = @()
      if ($filesProperty) { $sourceFiles = @($filesProperty.Value | Where-Object { $_ -is [string] -and $_ }) }
      if (-not $sourceFiles.Count) { continue }
      $directory = Split-Path -Parent $configPath
      $expectedDist = [IO.Path]::GetFullPath((Join-Path $directory 'dist')).TrimEnd($separator)
      $optionsProperty = $effective.PSObject.Properties['compilerOptions']
      if (-not $optionsProperty -or $null -eq $optionsProperty.Value) {
        throw "The effective TypeScript compiler options are missing: $configPath"
      }
      $options = $optionsProperty.Value
      $outDirProperty = $options.PSObject.Properties['outDir']
      $outDir = if ($outDirProperty) { [string]$outDirProperty.Value } else { '' }
      if (-not $outDir) { throw "A TypeScript project has source files but no pinned dist output directory: $configPath" }
      $resolvedOut = if ([IO.Path]::IsPathRooted($outDir)) { [IO.Path]::GetFullPath($outDir) } else { [IO.Path]::GetFullPath((Join-Path $directory $outDir)) }
      if (-not $resolvedOut.TrimEnd($separator).Equals($expectedDist, $comparison)) {
        throw "A TypeScript project output escapes its reviewed dist directory: $configPath"
      }
      foreach ($property in @('declarationDir', 'outFile', 'tsBuildInfoFile')) {
        $optionProperty = $options.PSObject.Properties[$property]
        $value = if ($optionProperty) { [string]$optionProperty.Value } else { '' }
        if (-not $value) { continue }
        $resolved = if ([IO.Path]::IsPathRooted($value)) { [IO.Path]::GetFullPath($value) } else { [IO.Path]::GetFullPath((Join-Path $directory $value)) }
        $allowed = $expectedDist + $separator
        $insideDist = $resolved.StartsWith($allowed, $comparison)
        if ($property -ceq 'declarationDir') { $insideDist = $insideDist -or $resolved.Equals($expectedDist, $comparison) }
        if ($property -ceq 'tsBuildInfoFile') {
          $defaultBuildInfo = Join-Path $directory 'tsconfig.tsbuildinfo'
          $insideDist = $insideDist -or $resolved.Equals($defaultBuildInfo, $comparison)
        }
        if (-not $insideDist) {
          throw "A TypeScript project $property escapes its reviewed dist directory: $configPath"
        }
      }
      $dist = Join-Path $directory 'dist'
      if (Test-Path -LiteralPath $dist) {
        $distEntry = Get-Item -LiteralPath $dist -Force
        if (-not $distEntry.PSIsContainer -or ($distEntry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
          throw "A TypeScript output directory is not a plain directory: $configPath"
        }
        if (@(Get-ChildItem -LiteralPath $dist -Force -Recurse | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }).Count) {
          throw "A TypeScript output directory contains a reparse point: $configPath"
        }
      }
      $buildInfoProperty = $options.PSObject.Properties['tsBuildInfoFile']
      $buildInfo = if ($buildInfoProperty) { [string]$buildInfoProperty.Value } else { '' }
      if (-not $buildInfo) { $buildInfo = Join-Path $directory 'tsconfig.tsbuildinfo' }
      elseif (-not [IO.Path]::IsPathRooted($buildInfo)) { $buildInfo = Join-Path $directory $buildInfo }
      if (Test-Path -LiteralPath $buildInfo) {
        $entry = Get-Item -LiteralPath $buildInfo -Force
        if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
          throw "A TypeScript build-info output is not a plain file: $configPath"
        }
      }
    } } finally { Pop-Location }
}

$ops = @{
  ReviewedCommit = { param($root) Get-R3ReviewedCommit $root }
  SandboxReady = { Assert-R3OwnerSandboxReady $env:WINDIR }
  ReadHelloPin = { Get-R3CanaryHelloPin $PSScriptRoot $null }
  ConfirmControlPlane = {
    param($commit)
    Write-Host "This will execute the R3 control plane from the reviewed repository commit on the host: $commit"
    Write-Host 'The build/test workload remains confined to the network-disabled guest. Do not continue unless you independently trust this exact commit for host execution.'
    $confirmation = (Read-Host 'Type the full reviewed commit SHA to trust this host control plane').Trim()
    if ($confirmation -cne $commit) { throw 'The R3 control-plane commit was not explicitly trusted; no repository JavaScript executed.' }
  }
  Build = {
    param($root, $toolchain)
    if (-not (Test-Path -LiteralPath $state)) { $null = New-Item -ItemType Directory -Path $state }
    $buildNode = $node.Source
    $buildNpm = $npm
    if ($toolchain) {
      $manifest = Get-Content -LiteralPath (Join-Path $toolchain 'toolchain.json') -Raw | ConvertFrom-Json
      $nodeDir = Join-Path (Join-Path (Split-Path -Parent $toolchain) 'node-runtime') ($manifest.node.file -replace '\.zip\z', '')
      $buildNode = Join-Path $nodeDir 'node.exe'
      $buildNpm = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
      if (-not (Test-Path -LiteralPath $buildNode -PathType Leaf) -or -not (Test-Path -LiteralPath $buildNpm -PathType Leaf)) {
        throw 'The verified offline Node runtime is incomplete; nothing was launched.'
      }
      if ((Get-R3Sha256 (Join-Path $toolchain $manifest.node.file)) -cne [string]$manifest.node.sha256) {
        throw 'The staged Node archive changed after official checksum verification; nothing was launched.'
      }
      $buildNodePin = Get-R3VerifiedNodePin $buildNode ''
    } else {
      $buildNodePin = $nodePin
    }
    if (-not $toolchain) {
      if ((Get-R3Sha256 $buildNode) -cne $buildNodePin) { throw 'The host Node executable changed after pin verification; nothing was launched.' }
      if (-not (Test-Path -LiteralPath $buildNpm -PathType Leaf)) { throw 'The npm CLI must be installed alongside the selected node.exe.' }
      $log = Join-Path $state 'r3-run-npm-ci.log'
      $process = Start-Process -FilePath $buildNode -ArgumentList ('"{0}" ci --ignore-scripts' -f $buildNpm) -WorkingDirectory $root -NoNewWindow -Wait -PassThru `
        -RedirectStandardOutput $log -RedirectStandardError "$log.err"
      if ($process.ExitCode -ne 0) { throw "npm ci --ignore-scripts failed (see $log and $log.err); nothing was launched." }
    }
    Write-R3BootstrapDefaults $root
    $tsc = Join-Path $root 'node_modules\typescript\bin\tsc'
    if (-not (Test-Path -LiteralPath $tsc -PathType Leaf)) { throw 'The pinned TypeScript compiler is missing; nothing was launched.' }
    Assert-R3CompilerOutputDirectories $root $buildNode $tsc
    if ((Get-R3Sha256 $buildNode) -cne $buildNodePin) { throw 'The bootstrap Node executable changed after pin verification; nothing was launched.' }
    $tscLog = Join-Path $state 'r3-run-typescript.log'
    $process = Start-Process -FilePath $buildNode -ArgumentList ('"{0}" -b --pretty false' -f $tsc) -WorkingDirectory $root -NoNewWindow -Wait -PassThru `
      -RedirectStandardOutput $tscLog -RedirectStandardError "$tscLog.err"
    if ($process.ExitCode -ne 0) { throw "The TypeScript CLI bootstrap failed (see $tscLog and $tscLog.err); nothing was launched." }
    Assert-R3CompilerOutputDirectories $root $buildNode $tsc
    $bundleLog = Join-Path $state 'r3-run-broker-bundle.log'
    if ((Get-R3Sha256 $buildNode) -cne $buildNodePin) { throw 'The bootstrap Node executable changed after pin verification; nothing was launched.' }
    Push-Location -LiteralPath $root
    try {
      $bundleOutput = @(& $buildNode 'scripts/build-r3-broker.mjs' 2>&1)
      $bundleExit = $LASTEXITCODE
    } finally { Pop-Location }
    if ($bundleOutput.Count) { [IO.File]::WriteAllLines($bundleLog, [string[]]$bundleOutput) }
    if ($bundleExit -ne 0) { throw "The fixed R3 broker bundle failed (see $bundleLog); nothing was launched." }
    $harnessConfig = Get-Content -LiteralPath (Join-Path $root 'tests\r3-harness\r3-harness.config.json') -Raw | ConvertFrom-Json
    $expectedBrokerPin = [string]$harnessConfig.realMode.brokerBundleSha256
    if ($expectedBrokerPin -cnotmatch '\A[a-f0-9]{64}\z' -or
        (Get-R3Sha256 (Join-Path $root 'packages\cli\dist\r3-broker.mjs')) -cne $expectedBrokerPin) {
      throw 'The generated R3 broker does not match the reviewed pin; no CLI command was executed.'
    }
    $script:R3CliPath = Join-Path $root 'packages\cli\dist\index.js'
    if (-not (Test-Path -LiteralPath $script:R3CliPath -PathType Leaf)) { throw 'The fixed bootstrap did not produce the ccon CLI; nothing was launched.' }
  }
  ReadProfilePin = { param($observed) (Read-Host 'Enter the runner profile SHA-256 you recorded').Trim() }
  Clone = {
    param($root, $destination)
    & git clone --quiet --no-local -- $root $destination
    if ($LASTEXITCODE -ne 0) { throw 'Could not make the temporary clone.' }
  }
  StageOfflineToolchain = {
    param($root, $scratch)
    New-R3OfflineToolchain -Repository $root -ScratchRoot $scratch -NodeExecutable $node.Source
  }.GetNewClosure()
  Ccon = {
    param([string[]]$arguments)
    # stdout carries one JSON result; the grant prompt and Windows Hello use this console's stdin and stderr.
    if ((Get-R3Sha256 $node.Source) -cne $nodePin) { throw 'The host Node executable changed after pin verification.' }
    if (-not $script:R3CliPath) { throw 'The fixed CLI bootstrap has not completed.' }
    $output = & $node.Source $script:R3CliPath @arguments
    @{ exitCode = $LASTEXITCODE; stdout = (@($output) -join "`n") }
  }
  Write = { param($text) Write-Host $text }
}

$null = Invoke-R3OwnerRun -RepoRoot $repo -StateRoot $state -Operation $Operation -Ops $ops
