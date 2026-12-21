#Requires -Version 5.1
<#
.SYNOPSIS
  Runs inside the disposable Windows Sandbox guest for one SYNTHETIC R3 harness run.

.DESCRIPTION
  Reads r3-run.json from the read-only input folder, verifies snapshot.zip against the approved
  digest, runs negative probes (network, host share, credentials) and, only if the hash matches
  and every probe was blocked, runs the inert synthetic canary described by canary.json. Snapshot
  content is read as data and never executed. Writes output.bin, then result.json, to the output
  folder and shuts the guest down. The host pins this file by SHA-256 in r3-harness.config.json.

  In -DryRun the harness runs this file as a local child process with -NoShutdown and mock probe
  results from the run file; nothing then proves isolation.
#>
[CmdletBinding()]
param(
  [string]$InputRoot = 'C:\r3\in',
  [string]$OutputRoot = 'C:\r3\out',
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

$exitCode = 1
try {
  $runFile = Get-Item -LiteralPath (Join-Path $InputRoot 'r3-run.json')
  if ($runFile.Length -gt 16KB) { throw 'Run file is too large.' }
  $run = [IO.File]::ReadAllText($runFile.FullName) | ConvertFrom-Json
  $result.runId = [string](Get-Prop $run 'runId')
  if ((Get-Prop $run 'label') -cne 'SYNTHETIC') { throw 'Run file is not labelled SYNTHETIC.' }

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

    if (-not @($result.probes.Values | Where-Object { -not $_.blocked }).Count) {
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
