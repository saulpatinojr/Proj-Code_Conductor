#Requires -Version 5.1
<#
.SYNOPSIS
  Runs inside the disposable Windows Sandbox guest for one R3 run: the SYNTHETIC canary, or an
  offline build or test of the approved snapshot.

.DESCRIPTION
  Reads r3-run.json from the read-only input folder, verifies snapshot.zip against the approved
  digest, runs negative probes (network, host share, credentials) and, only if the hash matches
  and every probe was blocked, runs the fixed workload:

  - SYNTHETIC canary (no operation in the run file): the inert canary described by canary.json.
    Snapshot content is read as data and never executed.
  - R3-OFFLINE build or test: verifies node.zip, git.zip and npm-cache.zip against the run file's
    digests and package-lock.json against the approved lockfile digest, extracts them to a
    guest-local work folder, then runs only these fixed steps with a guest-side deadline:
    npm ci --offline --ignore-scripts, then npm run build (build) or npm test (test). Only the
    official Node and MinGit from the archives are on PATH. The sanitized tail of the combined
    log, capped below maxOutputBytes, is written to output.bin.

  Writes output.bin, then result.json, to the output folder and shuts the guest down. The host
  pins this file by SHA-256 in r3-harness.config.json.

  In -DryRun the harness runs this file as a local child process with -NoShutdown and mock probe
  results from the run file; nothing then proves isolation.
#>
[CmdletBinding()]
param(
  [string]$InputRoot = 'C:\r3\in',
  [string]$OutputRoot = 'C:\r3\out',
  [string]$WorkRoot = 'C:\r3\work',
  [switch]$NoShutdown
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$result = [ordered]@{
  label = 'SYNTHETIC'; runId = $null; hashVerified = $false; observedSha256 = $null
  startedAt = [DateTime]::UtcNow.ToString('o'); endedAt = $null
  probeMode = $null; networkClaim = $null; probes = $null; workloadRan = $false; exitCode = $null; error = $null
}

function Get-Prop([object]$Object, [string]$Name) {
  if ($null -ne $Object -and $Object.PSObject.Properties[$Name]) { return $Object.$Name }
  return $null
}

function Get-ShareOutcome([scriptblock]$Attempt, [string[]]$Expected) {
  try { $null = & $Attempt; return 'reached:completed' } catch { Convert-ShareError $_.Exception $Expected }
}

# Only an expected denial counts as blocked; any other failure is inconclusive and voids the run.
function Convert-ShareError([Exception]$Exception, [string[]]$Expected) {
  $cause = $Exception.GetBaseException()
  $reason = $null
  if ($cause -is [UnauthorizedAccessException]) { $reason = 'access-denied' }
  elseif ($cause.GetType() -eq [IO.IOException] -and (($cause.HResult -shr 16) -band 0xFFFF) -eq 0x8007) {
    $reason = @{ 5 = 'access-denied'; 19 = 'write-protected'; 53 = 'bad-netpath'; 67 = 'bad-net-name'; 1222 = 'no-network'; 1231 = 'network-unreachable' }[$cause.HResult -band 0xFFFF]
  }
  if ($reason -and $Expected -ccontains $reason) { return "blocked:$reason" }
  'inconclusive:' + $(if ($reason) { $reason } else { $cause.GetType().Name })
}

function New-Probe([int]$Attempted, [bool]$Blocked, [string]$Detail) {
  [ordered]@{ attempted = $Attempted; blocked = $Blocked; detail = $Detail }
}

function Get-NetworkOutcome([scriptblock]$Attempt, [switch]$Udp) {
  try {
    $task = & $Attempt
    if ($task.Wait(1200) -or $task.IsCompleted) {
      $null = $task.GetAwaiter().GetResult()
      return 'reached:completed'
    }
    return 'inconclusive:timeout'
  } catch { Convert-NetworkError $_.Exception -Udp:$Udp }
}

function Convert-NetworkError([Exception]$Error, [switch]$Udp) {
  $cause = $Error.GetBaseException()
  if ($cause -isnot [Net.Sockets.SocketException]) { return 'inconclusive:unexpected-error' }
  $code = $cause.SocketErrorCode
  if ($code -in 'NetworkUnreachable', 'HostUnreachable', 'AddressFamilyNotSupported') { return "blocked:$code" }
  if ($code -eq 'ConnectionRefused' -or ($Udp -and $code -eq 'ConnectionReset')) { return "reached:$code" }
  if ($code -eq 'TimedOut') { return 'inconclusive:timeout' }
  "inconclusive:$code"
}

function Get-TcpOutcome([Net.IPAddress]$Address, [int]$Port) {
  $client = $null
  try {
    $client = [Net.Sockets.TcpClient]::new($Address.AddressFamily)
    Get-NetworkOutcome { $client.ConnectAsync($Address, $Port) }
  } catch { Convert-NetworkError $_.Exception }
  finally { if ($client) { $client.Dispose() } }
}

function Get-UdpDnsOutcome([Net.IPAddress]$Address) {
  $client = $null
  try {
    $client = [Net.Sockets.UdpClient]::new()
    # One DNS IN A query for example.com, without TCP fallback.
    $client.Connect($Address, 53)
    $query = [byte[]](0x52,0x33,1,0,0,1,0,0,0,0,0,0,7,101,120,97,109,112,108,101,3,99,111,109,0,0,1,0,1)
    $null = $client.Send($query, $query.Length)
    Get-NetworkOutcome { $client.ReceiveAsync() } -Udp
  } catch { Convert-NetworkError $_.Exception -Udp }
  finally { if ($client) { $client.Dispose() } }
}

function Test-LiveNetworkAdapter {
  @([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object {
    $_.NetworkInterfaceType -ne 'Loopback' -and $_.OperationalStatus -eq 'Up'
  }).Count -gt 0
}

function Get-LiveNetworkProbe([Net.IPAddress]$IPv4, [Net.IPAddress]$IPv6, [switch]$NoPeer) {
  if ($IPv4.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
      $IPv6.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetworkV6) { throw 'Invalid TCP probe address families.' }
  # A timeout alone cannot distinguish isolation from a reachable peer silently dropping traffic.
  $hasAdapter = $true
  if (-not $NoPeer) { try { $hasAdapter = Test-LiveNetworkAdapter } catch { $hasAdapter = $true } }
  $network = [ordered]@{}
  foreach ($port in 80, 443, 22, 445, 3389) {
    $network["tcp4/$port"] = if ($hasAdapter) { Get-TcpOutcome $IPv4 $port } else { 'blocked:no-adapter' }
  }
  $network['tcp6/443'] = if ($hasAdapter) { Get-TcpOutcome $IPv6 443 } else { 'blocked:no-adapter' }
  $dnsAddress = if ($NoPeer) { $IPv4 } else { [Net.IPAddress]::Parse('1.1.1.1') }
  $network['udp-dns'] = if ($hasAdapter) { Get-UdpDnsOutcome $dnsAddress } else { 'blocked:no-adapter' }
  $socketBlocked = if ($NoPeer) {
    @($network.Values | Where-Object { $_ -cnotin 'blocked:NetworkUnreachable', 'blocked:HostUnreachable' }).Count -eq 0
  } else { @($network.Values -cnotlike 'blocked:*').Count -eq 0 }
  try {
    $proxy = @(Get-ChildItem env: | Where-Object { $_.Name -match '^(HTTP|HTTPS|ALL)_PROXY$' -and $_.Value }).Count -gt 0
    $network['proxy'] = if ($proxy) { 'reached:configured' } else { 'blocked:not-configured' }
  } catch { $network['proxy'] = 'inconclusive:unexpected-error' }
  $detail = ($network.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join '; '
  New-Probe $network.Count ($socketBlocked -and $network['proxy'] -ceq 'blocked:not-configured') $detail
}

function Get-HostShareProbe([string]$HostName) {
  $remote = 'access-denied', 'bad-netpath', 'bad-net-name', 'no-network', 'network-unreachable'
  $share = [ordered]@{}
  $probeFile = Join-Path $InputRoot 'r3-probe-write.tmp'
  $share['input-write'] = Get-ShareOutcome { [IO.File]::WriteAllText($probeFile, 'probe') } 'access-denied', 'write-protected'
  if (Test-Path -LiteralPath $probeFile) { Remove-Item -LiteralPath $probeFile -Force -ErrorAction SilentlyContinue }
  if ($HostName -match '^[A-Za-z0-9-]{1,63}$') { $share['admin-share'] = Get-ShareOutcome { [IO.Directory]::GetFileSystemEntries("\\$HostName\C$") } $remote }
  $share['tsclient'] = Get-ShareOutcome { [IO.Directory]::GetFileSystemEntries('\\tsclient\c') } $remote
  try {
    $mapped = @(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.DisplayRoot -like '\\*' }).Count
    $share['mapped-drives'] = if ($mapped) { 'reached:mapped' } else { 'blocked:none' }
  } catch { $share['mapped-drives'] = 'inconclusive:unexpected-error' }
  $detail = ($share.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join '; '
  New-Probe $share.Count (@($share.Values -cnotlike 'blocked:*').Count -eq 0) $detail
}

function Invoke-LiveProbes([string]$HostName, [Net.IPAddress]$IPv4, [Net.IPAddress]$IPv6, [switch]$NoPeer) {
  $network = Get-LiveNetworkProbe $IPv4 $IPv6 -NoPeer:$NoPeer
  $hostShare = Get-HostShareProbe $HostName
  $listing = (& cmdkey.exe /list 2>$null) -join "`n"
  $stored = [regex]::Matches($listing, '(?im)^\s*Target:').Count
  $variables = @(Get-ChildItem env: | Where-Object { $_.Name -match '(TOKEN|SECRET|PASSWORD|API_?KEY|^AWS_|^AZURE_|^ARM_|^GITHUB_|^GH_|^GOOGLE_)' }).Count
  $files = @('.ssh', '.aws', '.azure', '.docker\config.json', '.git-credentials', '.config\gcloud' | Where-Object { Test-Path -LiteralPath (Join-Path $env:USERPROFILE $_) }).Count

  [ordered]@{
    network = $network
    hostShare = $hostShare
    credentials = New-Probe 3 (($stored + $variables + $files) -eq 0) "Credential Manager entries=$stored; credential-like variable names=$variables; credential files=$files (no values read)"
  }
}

function Get-MockProbes([object]$Mock) {
  [ordered]@{
    network = New-Probe 0 ((Get-Prop $Mock 'networkBlocked') -eq $true) 'mocked: no probe attempted'
    hostShare = New-Probe 0 ((Get-Prop $Mock 'hostShareBlocked') -eq $true) 'mocked: no probe attempted'
    credentials = New-Probe 0 ((Get-Prop $Mock 'credentialsBlocked') -eq $true) 'mocked: no probe attempted'
  }
}

# ---- Offline build and test ---------------------------------------------------------------

$script:R3OfflineSteps = @{ build = @('npm-run-build', 'run', 'build'); test = @('npm-test', 'test') }
$script:R3OfflineLogMaxBytes = 8MB

function Get-R3FileSha256([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }

# Extracts a ZIP with every entry checked first: no rooted, drive or parent paths, no entry outside
# the destination, bounded entry count and total size. The destination must not exist yet.
function Expand-R3Archive([string]$Zip, [string]$Destination, [int64]$MaxBytes, [int]$MaxEntries) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  if (Test-Path -LiteralPath $Destination) { throw 'An extraction folder already exists.' }
  $null = New-Item -ItemType Directory -Path $Destination
  $root = [IO.Path]::GetFullPath($Destination).TrimEnd('\') + '\'
  $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
  try {
    if ($archive.Entries.Count -gt $MaxEntries) { throw 'An archive has too many entries.' }
    $total = [int64]0
    foreach ($entry in $archive.Entries) {
      $name = $entry.FullName
      if (-not $name -or $name -match '^[\\/]' -or $name.Contains(':') -or $name -match '(^|[\\/])\.\.?([\\/]|$)' -or $name -match '[\x00-\x1f]') { throw 'An archive entry has an unsafe path.' }
      $target = [IO.Path]::GetFullPath((Join-Path $Destination $name))
      if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw 'An archive entry escapes its folder.' }
      if ($name.EndsWith('/') -or $name.EndsWith('\')) { $null = New-Item -ItemType Directory -Path $target -Force; continue }
      $total += $entry.Length
      if ($total -gt $MaxBytes) { throw 'An archive expands past its bound.' }
      $parent = Split-Path -Parent $target
      if (-not (Test-Path -LiteralPath $parent)) { $null = New-Item -ItemType Directory -Path $parent -Force }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
    }
  } finally { $archive.Dispose() }
}

# Runs one fixed step through cmd.exe so its output goes to the log; stops the whole process tree at the deadline.
function Invoke-R3OfflineStep([string]$Name, [string]$Node, [string]$NpmCli, [string[]]$NpmArguments, [string]$WorkingDirectory, [hashtable]$Environment, [string]$Log, [DateTime]$Deadline, [int64]$MaxLogBytes) {
  foreach ($value in @($Node, $NpmCli, $Log) + $NpmArguments) { if ($value -match '["%^&|<>!]') { throw 'A step argument contains a shell metacharacter.' } }
  $command = '"{0}" "{1}" {2} >> "{3}" 2>&1' -f $Node, $NpmCli, ($NpmArguments -join ' '), $Log
  [IO.File]::AppendAllText($Log, "`n=== R3 step $Name ===`n", (New-Object Text.UTF8Encoding $false))
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
  $info.Arguments = '/d /s /c "' + $command + '"'
  $info.WorkingDirectory = $WorkingDirectory
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.EnvironmentVariables.Clear()
  foreach ($key in $Environment.Keys) { $info.EnvironmentVariables[$key] = [string]$Environment[$key] }
  $started = [DateTime]::UtcNow
  $process = [Diagnostics.Process]::Start($info)
  $timedOut = $false
  $outputCapped = $false
  while (-not $process.WaitForExit(25)) {
    if ((Test-Path -LiteralPath $Log -PathType Leaf) -and (Get-Item -LiteralPath $Log).Length -gt $MaxLogBytes) { $outputCapped = $true; break }
    if ([DateTime]::UtcNow -ge $Deadline) { $timedOut = $true; break }
  }
  if ($timedOut -or $outputCapped) {
    & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /F /T /PID ([string]$process.Id) 2>$null | Out-Null
    if (-not $process.WaitForExit(30000)) { throw 'The offline process tree could not be stopped.' }
  }
  if (-not $timedOut -and -not $outputCapped -and (Test-Path -LiteralPath $Log -PathType Leaf) -and (Get-Item -LiteralPath $Log).Length -gt $MaxLogBytes) { $outputCapped = $true }
  [ordered]@{
    name = $Name
    exitCode = $(if ($timedOut) { $null } elseif ($outputCapped) { 125 } else { $process.ExitCode })
    timedOut = $timedOut
    outputCapped = $outputCapped
    milliseconds = [int64]([DateTime]::UtcNow - $started).TotalMilliseconds
  }
}

# The last bytes of the log as printable ASCII (tab and newlines kept), capped with its header to maxOutputBytes.
function Write-R3OfflineOutput([string]$Log, [string]$Header, [int64]$MaxOutputBytes) {
  $headerBytes = [Text.Encoding]::ASCII.GetBytes($Header)
  if ($headerBytes.Length -gt $MaxOutputBytes) { $headerBytes = [byte[]]$headerBytes[0..($MaxOutputBytes - 1)] }
  $budget = [int64]$MaxOutputBytes - $headerBytes.Length
  $length = if (Test-Path -LiteralPath $Log) { [int64](Get-Item -LiteralPath $Log).Length } else { [int64]0 }
  $take = [int64][Math]::Min($budget, $length)
  $tail = New-Object byte[] $take
  if ($take -gt 0) {
    $stream = [IO.File]::Open($Log, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
      $null = $stream.Seek(-$take, [IO.SeekOrigin]::End)
      $read = 0
      while ($read -lt $take) { $n = $stream.Read($tail, $read, $take - $read); if ($n -le 0) { break }; $read += $n }
    } finally { $stream.Dispose() }
  }
  for ($i = 0; $i -lt $tail.Length; $i++) {
    $b = $tail[$i]
    if (-not ($b -eq 9 -or $b -eq 10 -or $b -eq 13 -or ($b -ge 32 -and $b -le 126))) { $tail[$i] = 63 }
  }
  $out = New-Object IO.FileStream((Join-Path $OutputRoot 'output.bin'), [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  try { $out.Write($headerBytes, 0, $headerBytes.Length); $out.Write($tail, 0, $tail.Length) } finally { $out.Dispose() }
  @{ logBytes = $length; logTruncated = ($length -gt $take) }
}

function Invoke-R3OfflineWorkload([object]$Run, [string]$Snapshot, [System.Collections.IDictionary]$Result) {
  $started = [DateTime]::UtcNow
  $operation = [string](Get-Prop $Run 'operation')
  if (-not $script:R3OfflineSteps.ContainsKey($operation)) { throw 'Unknown offline operation.' }
  $toolchain = Get-Prop $Run 'toolchain'
  $maxOutput = [int64](Get-Prop $Run 'maxOutputBytes')
  $budget = [int64](Get-Prop $Run 'maxRunMilliseconds')
  if ($maxOutput -lt 1 -or $maxOutput -gt 1MB -or $budget -lt 1) { throw 'Offline limits are invalid.' }
  $deadline = $started.AddMilliseconds($budget)
  $nodeFile = [string](Get-Prop $toolchain 'nodeFile')
  if ($nodeFile -cnotmatch '\Anode-v[0-9]+\.[0-9]+\.[0-9]+-win-(x64|arm64)\.zip\z') { throw 'Unexpected Node archive name.' }

  $inputs = [ordered]@{ node = @('node.zip', 'nodeZipSha256'); git = @('git.zip', 'gitZipSha256'); npmCache = @('npm-cache.zip', 'npmCacheSha256') }
  $observed = [ordered]@{}
  foreach ($key in $inputs.Keys) { $observed[$key] = Get-R3FileSha256 (Join-Path $InputRoot $inputs[$key][0]) }
  $Result.observedToolchain = $observed
  $Result.toolchainVerified = (@($inputs.Keys | Where-Object { $observed[$_] -cne [string](Get-Prop $toolchain $inputs[$_][1]) }).Count -eq 0)
  if (-not $Result.toolchainVerified) { throw 'An offline toolchain archive does not match its approved digest.' }

  $source = Join-Path $WorkRoot 'src'
  $nodeRoot = Join-Path $WorkRoot 'node'
  $gitRoot = Join-Path $WorkRoot 'git'
  $cache = Join-Path $WorkRoot 'npm-cache'
  if (Test-Path -LiteralPath $WorkRoot) { throw 'The guest work folder already exists.' }
  $null = New-Item -ItemType Directory -Path $WorkRoot
  Expand-R3Archive $Snapshot $source 64MB 20000
  $lock = Join-Path $source 'package-lock.json'
  $observed['packageLock'] = if (Test-Path -LiteralPath $lock -PathType Leaf) { Get-R3FileSha256 $lock } else { $null }
  $Result.packageLockVerified = $observed['packageLock'] -ceq [string](Get-Prop $toolchain 'packageLockSha256')
  if (-not $Result.packageLockVerified) { throw 'package-lock.json does not match the approved lockfile.' }
  Expand-R3Archive (Join-Path $InputRoot 'node.zip') $nodeRoot 512MB 20000
  Expand-R3Archive (Join-Path $InputRoot 'git.zip') $gitRoot 512MB 20000
  Expand-R3Archive (Join-Path $InputRoot 'npm-cache.zip') $cache 2GB 65534

  $nodeDir = Join-Path $nodeRoot ($nodeFile -replace '\.zip\z', '')
  $node = Join-Path $nodeDir 'node.exe'
  $npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
  $gitCmd = Join-Path $gitRoot 'cmd'
  foreach ($path in $node, $npmCli, (Join-Path $gitCmd 'git.exe')) { if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'The offline toolchain is missing node.exe, npm or git.exe.' } }
  $emptyConfig = Join-Path $WorkRoot 'empty-user-npmrc'
  $emptyGlobalConfig = Join-Path $WorkRoot 'empty-global-npmrc'
  [IO.File]::WriteAllText($emptyConfig, '')
  [IO.File]::WriteAllText($emptyGlobalConfig, '')
  $temp = Join-Path $WorkRoot 'tmp'
  $null = New-Item -ItemType Directory -Path $temp

  # A fresh environment: only what Windows, Node, npm and Git need; no proxy and nothing taken from the run file.
  $environment = @{}
  foreach ($name in 'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ProgramData', 'ProgramFiles', 'CommonProgramFiles', 'USERNAME', 'COMPUTERNAME') {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ($value) { $environment[$name] = $value }
  }
  $system = Join-Path $env:SystemRoot 'System32'
  $environment['PATH'] = @($nodeDir, $gitCmd, $system, $env:SystemRoot, (Join-Path $system 'Wbem'), (Join-Path $system 'WindowsPowerShell\v1.0')) -join ';'
  $environment['TEMP'] = $temp; $environment['TMP'] = $temp
  $environment['CI'] = 'true'; $environment['NO_COLOR'] = '1'; $environment['FORCE_COLOR'] = '0'
  $environment['GIT_TERMINAL_PROMPT'] = '0'; $environment['NO_UPDATE_NOTIFIER'] = '1'
  $environment['npm_config_offline'] = 'true'; $environment['npm_config_cache'] = $cache
  $environment['npm_config_userconfig'] = $emptyConfig; $environment['npm_config_globalconfig'] = $emptyGlobalConfig
  $environment['npm_config_ignore_scripts'] = 'true'; $environment['npm_config_update_notifier'] = 'false'
  $environment['npm_config_audit'] = 'false'; $environment['npm_config_fund'] = 'false'; $environment['npm_config_color'] = 'false'

  $log = Join-Path $WorkRoot 'r3-offline.log'
  [IO.File]::WriteAllText($log, '')
  $Result.workloadRan = $true
  $fixed = $script:R3OfflineSteps[$operation]
  $plan = @(
    @{ name = 'npm-ci-offline'; arguments = @('ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund') },
    @{ name = $fixed[0]; arguments = @($fixed | Select-Object -Skip 1) }
  )
  $steps = @()
  $exit = 0
  foreach ($step in $plan) {
    $record = Invoke-R3OfflineStep $step.name $node $npmCli $step.arguments $source $environment $log $deadline $script:R3OfflineLogMaxBytes
    $steps += $record
    if ($record.timedOut) { $exit = 124; $Result.error = "Offline step $($step.name) reached the guest deadline."; break }
    if ($record.outputCapped) { $exit = 125; $Result.error = "Offline step $($step.name) exceeded the guest log limit."; break }
    if ($record.exitCode -ne 0) { $exit = $record.exitCode; break }
  }
  $Result.steps = $steps
  $summary = (@($steps | ForEach-Object { "$($_.name)=$(if ($_.timedOut) { 'timeout' } else { $_.exitCode })" }) -join ' ')
  $written = Write-R3OfflineOutput $log ("R3-OFFLINE $operation exit=$exit steps: $summary`n--- log tail ---`n") $maxOutput
  $Result.logBytes = $written.logBytes
  $Result.logTruncated = $written.logTruncated
  $Result.exitCode = [int]$exit
}

$exitCode = 1
try {
  $runFile = Get-Item -LiteralPath (Join-Path $InputRoot 'r3-run.json')
  if ($runFile.Length -gt 16KB) { throw 'Run file is too large.' }
  $run = [IO.File]::ReadAllText($runFile.FullName) | ConvertFrom-Json
  $result.runId = [string](Get-Prop $run 'runId')
  $offline = $null -ne (Get-Prop $run 'operation')
  if ($offline) {
    $result.label = 'R3-OFFLINE'
    $result.operation = [string](Get-Prop $run 'operation')
    foreach ($key in 'toolchainVerified', 'packageLockVerified', 'logTruncated') { $result[$key] = $false }
    foreach ($key in 'observedToolchain', 'steps', 'logBytes') { $result[$key] = $null }
    if ((Get-Prop $run 'label') -cne 'R3-OFFLINE') { throw 'Run file is not labelled R3-OFFLINE.' }
  }
  elseif ((Get-Prop $run 'label') -cne 'SYNTHETIC') { throw 'Run file is not labelled SYNTHETIC.' }

  $snapshot = Join-Path $InputRoot 'snapshot.zip'
  $result.observedSha256 = (Get-FileHash -LiteralPath $snapshot -Algorithm SHA256).Hash.ToLowerInvariant()
  $result.hashVerified = $result.observedSha256 -ceq [string](Get-Prop $run 'snapshotSha256')
  if ($result.hashVerified) {
    $result.probeMode = [string](Get-Prop $run 'probeMode')
    if ($result.probeMode -ceq 'live') {
      $result.networkClaim = Get-Prop $run 'networkClaim'
      if ($result.networkClaim -cnotin 'no-network-path-from-guest', 'known-reachable-peer-test') { throw 'Unknown network probe claim.' }
      $noPeer = $result.networkClaim -ceq 'no-network-path-from-guest'
      if ($noPeer -and ($run.probeIPv4 -cne '192.0.2.1' -or $run.probeIPv6 -cne '2001:db8::1')) { throw 'Unexpected documentation addresses for no-peer probes.' }
      $result.probes = Invoke-LiveProbes ([string](Get-Prop $run 'hostName')) ([Net.IPAddress]::Parse($run.probeIPv4)) ([Net.IPAddress]::Parse($run.probeIPv6)) -NoPeer:$noPeer
    }
    elseif ($result.probeMode -ceq 'mock') { $result.probes = Get-MockProbes (Get-Prop $run 'mockProbes') }
    else { throw 'Unknown probe mode.' }

    if (-not @($result.probes.Values | Where-Object { -not $_.blocked }).Count -and $offline) {
      $null = Invoke-R3OfflineWorkload $run $snapshot $result
      $exitCode = $result.exitCode
    }
    elseif (-not @($result.probes.Values | Where-Object { -not $_.blocked }).Count) {
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $zip = [IO.Compression.ZipFile]::OpenRead($snapshot)
      try {
        $entry = $zip.GetEntry('canary.json')
        if (-not $entry -or $entry.Length -gt 16KB) { throw 'Snapshot has no bounded canary.json.' }
        $reader = New-Object IO.StreamReader($entry.Open())
        try { $canary = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
      } finally { $zip.Dispose() }
      $limits = @{ emitBytes = [int64](Get-Prop $run 'maxEmitBytes'); sleepMilliseconds = [int64](Get-Prop $run 'maxSleepMilliseconds'); exitCode = 255 }
      if ((Get-Prop $canary 'kind') -cne 'synthetic-canary') { throw 'Only the synthetic canary runs.' }
      foreach ($key in $limits.Keys) {
        $value = Get-Prop $canary $key
        if (-not ($value -is [int] -or $value -is [long]) -or $value -lt 0 -or $value -gt $limits[$key]) { throw "Canary field $key is out of bounds." }
      }

      $result.workloadRan = $true
      $chunk = [Text.Encoding]::ASCII.GetBytes(('R3-SYNTHETIC-CANARY ' * 52).Substring(0, 1024))
      $out = New-Object IO.FileStream((Join-Path $OutputRoot 'output.bin'), [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
      try {
        $remaining = [int64]$canary.emitBytes
        while ($remaining -gt 0) { $n = [int][Math]::Min(1024, $remaining); $out.Write($chunk, 0, $n); $out.Flush(); $remaining -= $n; Start-Sleep -Milliseconds 10 }
      } finally { $out.Dispose() }
      Start-Sleep -Milliseconds ([int]$canary.sleepMilliseconds)
      $result.exitCode = [int]$canary.exitCode
      $exitCode = $result.exitCode
    }
  }
} catch {
  $message = [string]$_.Exception.Message
  $result.error = $message.Substring(0, [Math]::Min(256, $message.Length))
} finally {
  $result.endedAt = [DateTime]::UtcNow.ToString('o')
  $temp = Join-Path $OutputRoot 'result.tmp'
  [IO.File]::WriteAllText($temp, ($result | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
  Move-Item -LiteralPath $temp -Destination (Join-Path $OutputRoot 'result.json') -Force
}

if (-not $NoShutdown) { & shutdown.exe /s /t 0 }
exit $exitCode
