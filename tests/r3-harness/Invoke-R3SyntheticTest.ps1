#Requires -Version 5.1
<#
.SYNOPSIS
  Runs one SYNTHETIC workload against an approved snapshot in a disposable guest and writes one
  JSON evidence record (r3-evidence.schema.json). It does not enable R3 execution.

.DESCRIPTION
  Inputs are exactly the approved snapshot SHA-256, the approval id, a timeout and an output cap.
  Workload bounds, state paths and guest pins come from r3-harness.config.json next to this script.
  Real mode requires a separate owner-local host allowlist under Code Conductor home.

  Order: validate inputs -> load config -> (real mode) refuse unless this host is listed ->
  read the one-use approval record -> hash the stored snapshot and refuse on mismatch ->
  validate the synthetic canary -> consume the approval (atomic rename) -> copy and re-hash the
  staged snapshot -> create guest -> check isolation -> run while streaming guest output, stopping
  the guest at the timeout or as soon as output passes the cap -> dispose guest and staging ->
  write evidence.

  -DryRun replaces the guest with a local child process that only interprets the snapshot's
  inert canary.json (it never executes snapshot content); for the Windows Sandbox backend that
  process is the pinned R3GuestRunner.ps1 with mock probe results. Dry-run results are labelled
  'mocked' and prove harness logic only, never isolation.

  The backend is chosen by realMode.backend in the config (windows-sandbox under D-SBX, or
  hyper-v). Neither real path has been run on any host. The dry-run approval ledger is a plain
  file used only in -DryRun. Real mode asks the owner through the Code Conductor broker
  `ccon r3-approve` immediately before launch; see the README.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$ApprovedSnapshotSha256,
  [Parameter(Mandatory = $true)][string]$ApprovalId,
  [Parameter(Mandatory = $true)][int]$TimeoutSeconds,
  [Parameter(Mandatory = $true)][int]$MaxOutputBytes,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$HarnessRoot = $PSScriptRoot
$Sha256Pattern = '^[a-f0-9]{64}$'
$ApprovalPattern = '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'
$MaxSnapshotBytes = 64MB
$MaxRecordBytes = 16KB

function Get-Prop([object]$Object, [string]$Name) {
  if ($null -ne $Object -and $Object.PSObject.Properties[$Name]) { return $Object.$Name }
  return $null
}
function Get-Sha256File([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-Sha256Bytes([byte[]]$Bytes) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { ([BitConverter]::ToString($sha.ComputeHash($Bytes)) -replace '-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}
function Get-Now { (Get-Date).ToUniversalTime().ToString('o') }
function Get-RepositoryProvenance {
  $unknown = @{ commitSha = $null; dirty = $null }
  $root = [IO.Path]::GetFullPath([IO.Path]::Combine($HarnessRoot, '..', '..'))
  if (-not (Test-Path -LiteralPath (Join-Path $root '.git'))) { return $unknown }
  $git = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $git) { return $unknown }
  $arguments = @('--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-C', $root)
  $commit = & $git.Source @arguments rev-parse --verify HEAD 2>$null
  if ($LASTEXITCODE -ne 0 -or $commit -isnot [string] -or $commit -cnotmatch '^(?:[a-f0-9]{40}|[a-f0-9]{64})$') { return $unknown }
  $status = @(& $git.Source @arguments status --porcelain=v1 --untracked-files=normal 2>$null)
  if ($LASTEXITCODE -ne 0) { return @{ commitSha = $commit; dirty = $null } }
  @{ commitSha = $commit; dirty = ($status.Count -gt 0) }
}
function ConvertTo-EvidenceTime([object]$Value) {
  if ($Value -is [DateTime]) { return $Value.ToUniversalTime().ToString('o') }
  $date = [DateTimeOffset]::MinValue
  if ($Value -is [string] -and [DateTimeOffset]::TryParseExact($Value, 'o', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$date)) {
    return $date.UtcDateTime.ToString('o')
  }
  return $null
}
function Limit-Text([string]$Text, [int]$Max) { if ($Text.Length -gt $Max) { $Text.Substring(0, $Max) } else { $Text } }

function Remove-Staging([string]$Path) {
  $delay = 250
  for ($attempt = 1; $attempt -le 10; $attempt++) {
    try {
      if (Test-Path -LiteralPath $Path -ErrorAction Stop) {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
      }
      if (-not (Test-Path -LiteralPath $Path -ErrorAction Stop)) {
        $evidence.cleanup.stagingRemoved = $true
        return
      }
      throw [IO.IOException]::new('Staging still exists after removal.')
    } catch {
      $errorType = $_.Exception.GetBaseException().GetType().Name
    }
    if ($attempt -lt 10) {
      Start-Sleep -Milliseconds $delay
      $delay = [Math]::Min(2000, $delay * 2)
    }
  }
  $evidence.cleanup.stagingRemoved = $false
  $diagnostic = " Staging cleanup failed after 10 attempts: $errorType."
  $evidence.outcome.message = (Limit-Text $evidence.outcome.message (1024 - $diagnostic.Length)) + $diagnostic
}

$script:StopInfo = $null
function Stop-Run([string]$Status, [string]$Reason, [string]$Message) {
  $script:StopInfo = @{ status = $Status; reason = $Reason; message = $Message }
  throw 'R3HarnessStop'
}

function Resolve-HarnessPath([string]$Relative) {
  if (-not $Relative -or [IO.Path]::IsPathRooted($Relative) -or ($Relative -split '[\\/]') -contains '..') { Stop-Run 'refused' 'config' "Config path '$Relative' must be relative to the harness without '..'." }
  [IO.Path]::GetFullPath((Join-Path $HarnessRoot $Relative))
}

function Read-BoundedJson([string]$Path, [int]$Max) {
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt $Max) { throw "$Path is not a bounded regular file." }
  [IO.File]::ReadAllText($item.FullName) | ConvertFrom-Json
}

function Read-BoundedFileBytes([IO.FileInfo]$File, [int]$MaxBytes) {
  $buffer = New-Object byte[] ($MaxBytes + 1)
  $stream = [IO.File]::Open($File.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    $length = 0
    while ($length -lt $buffer.Length) {
      $read = $stream.Read($buffer, $length, $buffer.Length - $length)
      if ($read -eq 0) { break }
      $length += $read
    }
    if ($length -gt $MaxBytes) { throw 'The local file is oversized.' }
    $bytes = New-Object byte[] $length
    [Array]::Copy($buffer, $bytes, $length)
    return ,$bytes
  } finally {
    $stream.Dispose()
    [Array]::Clear($buffer, 0, $buffer.Length)
  }
}

function Get-LocalHostAllowlistHmacSha256([string]$MachineName) {
  $homePath = $env:CODE_CONDUCTOR_HOME
  if (-not $homePath) {
    $profilePath = if ([IO.Path]::DirectorySeparatorChar -eq '\') { $env:USERPROFILE } else { $env:HOME }
    if (-not $profilePath) { $profilePath = [Environment]::GetFolderPath('UserProfile') }
    if (-not $profilePath) { throw 'Cannot resolve the owner home directory.' }
    $homePath = [IO.Path]::Combine($profilePath, '.code-conductor')
  }
  $basePath = (Get-Location -PSProvider FileSystem).ProviderPath
  $path = [IO.Path]::GetFullPath([IO.Path]::Combine($basePath, $homePath, 'r3-allowed-hosts.json'))
  $repoPrefix = [IO.Path]::GetFullPath([IO.Path]::Combine($HarnessRoot, '..', '..')).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
  if ($path.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'The allowlist must be outside the repository.' }

  $item = Get-Item -LiteralPath $path -Force
  if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt $MaxRecordBytes) {
    throw 'The allowlist must be a bounded regular file.'
  }
  for ($dir = $item.Directory; $null -ne $dir; $dir = $dir.Parent) {
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The allowlist path cannot traverse a reparse point.' }
  }

  $bytes = Read-BoundedFileBytes $item $MaxRecordBytes
  $text = [Text.UTF8Encoding]::new($false, $true).GetString($bytes).TrimStart([char]0xFEFF)
  if (-not $text.TrimStart().StartsWith('{')) { throw 'The allowlist must be a JSON object.' }
  $local = ConvertFrom-Json -InputObject $text
  $property = $local.PSObject.Properties['allowedHosts']
  if (@($local.PSObject.Properties).Count -ne 1 -or -not $property -or $property.Name -cne 'allowedHosts' -or
      $property.Value -isnot [array] -or $property.Value.Count -ne 1 -or $property.Value[0] -isnot [string] -or
      [string]::IsNullOrWhiteSpace($property.Value[0]) -or
      -not [string]::Equals($property.Value[0], $MachineName, [StringComparison]::Ordinal)) {
    throw 'The allowlist must name this computer exactly once.'
  }
  $keyFile = Get-Item -LiteralPath (Join-Path $item.DirectoryName 'r3-allowed-hosts.hmac-key') -Force
  if ($keyFile -isnot [IO.FileInfo] -or ($keyFile.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $keyFile.Length -ne 32) {
    throw 'The local allowlist key must be a regular 32-byte file.'
  }
  $key = Read-BoundedFileBytes $keyFile 32
  try {
    if ($key.Length -ne 32) { throw 'The local allowlist key is not 32 bytes.' }
    $hmac = [Security.Cryptography.HMACSHA256]::new($key)
    try { ([BitConverter]::ToString($hmac.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant() }
    finally { $hmac.Dispose() }
  } finally { [Array]::Clear($key, 0, $key.Length) }
}

$runId = [guid]::NewGuid().ToString()
$evidence = [ordered]@{
  schemaVersion = 6; label = 'SYNTHETIC'; r3ExecutionEnabled = $false; runId = $runId
  repository = @{ commitSha = $null; dirty = $null }
  mode = $(if ($DryRun) { 'dry-run' } else { 'real' }); localAllowlistHmacSha256 = $null
  inputs = [ordered]@{
    approvedSnapshotSha256 = $(if ($ApprovedSnapshotSha256 -cmatch $Sha256Pattern) { $ApprovedSnapshotSha256 } else { $null })
    approvalId = $(if ($ApprovalId -cmatch $ApprovalPattern) { $ApprovalId } else { $null })
    timeoutSeconds = $TimeoutSeconds; maxOutputBytes = $MaxOutputBytes
  }
  config = [ordered]@{ loaded = $false; sha256 = $null }
  backend = $null
  sandbox = [ordered]@{ templateSha256 = $null; runnerSha256 = $null; renderedSha256 = $null }
  hostNetwork = [ordered]@{ evidence = 'not-run'; samples = 0; outboundSeen = $null }
  guest = [ordered]@{
    resultImported = $false; hashVerified = $null; observedSha256 = $null
    startedAt = $null; endedAt = $null
    probes = [ordered]@{
      evidence = 'not-run'
      network = [ordered]@{ attempted = 0; blocked = $null; detail = 'not run' }
      hostShare = [ordered]@{ attempted = 0; blocked = $null; detail = 'not run' }
      credentials = [ordered]@{ attempted = 0; blocked = $null; detail = 'not run' }
    }
  }
  approval = [ordered]@{ kind = $null; matched = $false; consumed = $false; authenticated = $false; userPresence = $null; helloKeyMode = $null; helloPublicKeySha256 = $null; bindingSha256 = $null; approver = $null; grantId = $null; nodeSha256 = $null; brokerSha256 = $null }
  snapshot = [ordered]@{ observedSha256 = $null; verifiedBeforeImport = $false; stagedCopySha256 = $null }
  isolation = [ordered]@{
    evidence = 'not-checked'
    noNetwork = [ordered]@{ passed = $null; detail = 'not checked' }
    noSharedMounts = [ordered]@{ passed = $null; detail = 'not checked' }
    noCredentials = [ordered]@{ passed = $null; detail = 'not checked' }
    noHostControlInterfaces = [ordered]@{ passed = $null; detail = 'not checked' }
  }
  workload = [ordered]@{ id = $null; kind = $null }
  limits = [ordered]@{ timeoutEnforced = $false; outputCapEnforced = $false }
  outcome = [ordered]@{ status = 'error'; stopReason = 'internal'; message = ''; exitCode = $null }
  output = [ordered]@{ untrusted = $true; bytes = 0; truncated = $false; sha256 = $null }
  cleanup = [ordered]@{ guestDisposed = $true; descendantsStopped = $true; stagingRemoved = $true }
  startedAt = Get-Now; endedAt = $null
}

$evidenceDir = Join-Path $HarnessRoot 'state/evidence'
$script:renderedSandboxBytes = $null
$staging = $null
$guest = @{ process = $null; vmName = $null; mountedDisk = $null; outputStream = $null; sandbox = $false }

function Get-SandboxProcesses { @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'WindowsSandbox*' }) }

function Stop-Guest {
  if ($guest.sandbox) {
    foreach ($process in Get-SandboxProcesses) { try { $process.Kill() } catch { } }
    $until = [DateTime]::UtcNow.AddSeconds(30)
    while (@(Get-SandboxProcesses).Count -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 250 }
    $gone = -not @(Get-SandboxProcesses).Count
    $evidence.cleanup.guestDisposed = $gone
    $evidence.cleanup.descendantsStopped = $gone
    $guest.sandbox = $false
  }
  if ($guest.process) {
    $process = $guest.process
    if (-not $process.HasExited) {
      try { $process.Kill($true) } catch { try { $process.Kill() } catch { } }
      $null = $process.WaitForExit(10000)
    }
    $evidence.cleanup.descendantsStopped = $process.HasExited
    $evidence.cleanup.guestDisposed = $process.HasExited
    $process.Dispose()
    $guest.process = $null
  }
  if ($guest.vmName) {
    try {
      if ($guest.mountedDisk) { Dismount-VHD -Path $guest.mountedDisk -ErrorAction SilentlyContinue; $guest.mountedDisk = $null }
      $vm = Get-VM -Name $guest.vmName -ErrorAction SilentlyContinue
      if ($vm) { if ($vm.State -ne 'Off') { Stop-VM -Name $guest.vmName -TurnOff -Force -ErrorAction SilentlyContinue }; Remove-VM -Name $guest.vmName -Force -ErrorAction SilentlyContinue }
      $gone = -not (Get-VM -Name $guest.vmName -ErrorAction SilentlyContinue)
    } catch { $gone = $false }
    $evidence.cleanup.guestDisposed = $gone
    $evidence.cleanup.descendantsStopped = $gone
  }
  if ($guest.outputStream) { try { $guest.outputStream.Dispose() } catch { }; $guest.outputStream = $null }
}

# Shared by dry-run and real mode: reads the guest's output channel while the guest runs, counts
# every byte, keeps at most MaxOutputBytes, and stops the guest as soon as the count passes the
# cap or the deadline passes. Output is never written to host disk by the harness; evidence keeps
# size and hash. With -Tail the stream is a file the guest is still appending to, so a zero-byte
# read means "nothing new yet" until the guest has exited.
function Wait-GuestOutput([IO.Stream]$Stream, [scriptblock]$HasExited, [DateTime]$Deadline, [int]$ExitPollMilliseconds, [switch]$Tail) {
  $evidence.limits.timeoutEnforced = $true
  $evidence.limits.outputCapEnforced = $true
  $buffer = New-Object byte[] 8192
  $kept = New-Object IO.MemoryStream
  $total = [int64]0
  $pending = $null
  $open = $true
  $exited = $false
  $exitedAt = $null
  $nextExitPoll = [DateTime]::MinValue
  try {
    while ($true) {
      if ($open) {
        if ($null -eq $pending) { $pending = $Stream.ReadAsync($buffer, 0, $buffer.Length) }
        $ready = $false
        try { $ready = $pending.Wait(50) } catch { $open = $false; $pending = $null }
        if ($ready) {
          $count = $pending.Result
          $pending = $null
          if ($count -le 0) { if (-not $Tail -or $exited) { $open = $false } else { Start-Sleep -Milliseconds 50 } }
          else {
            $room = [int][Math]::Min([int64]$count, [int64]$MaxOutputBytes - $kept.Length)
            if ($room -gt 0) { $kept.Write($buffer, 0, $room) }
            $total += $count
            if ($total -gt $MaxOutputBytes) { Stop-Guest; Stop-Run 'stopped' 'output-cap' "Guest output passed $MaxOutputBytes bytes while running; the guest was stopped." }
          }
        }
      } else { Start-Sleep -Milliseconds 50 }
      $now = [DateTime]::UtcNow
      if (-not $exited -and $now -ge $nextExitPoll) { $exited = [bool](& $HasExited); $nextExitPoll = $now.AddMilliseconds($ExitPollMilliseconds) }
      if ($exited) {
        if (-not $open) { break }
        if ($null -eq $exitedAt) { $exitedAt = $now } elseif (($now - $exitedAt).TotalSeconds -ge 5) { break }
      }
      if ($now -ge $Deadline) { Stop-Guest; Stop-Run 'stopped' 'timeout' "Guest did not finish within $TimeoutSeconds seconds; the guest was stopped." }
    }
  } finally {
    $evidence.output.bytes = $total
    $evidence.output.truncated = $total -gt $MaxOutputBytes
    $evidence.output.sha256 = Get-Sha256Bytes $kept.ToArray()
    $kept.Dispose()
  }
}

function Invoke-MockGuest([object]$Canary) {
  $guestScript = @"
`$ErrorActionPreference = 'Stop'
`$ProgressPreference = 'SilentlyContinue'
`$chunk = [Text.Encoding]::ASCII.GetBytes(('R3-SYNTHETIC-CANARY ' * 52).Substring(0, 1024))
`$out = [Console]::OpenStandardOutput()
`$remaining = $([int]$Canary.emitBytes)
while (`$remaining -gt 0) { `$n = [Math]::Min(1024, `$remaining); `$out.Write(`$chunk, 0, `$n); `$out.Flush(); `$remaining -= `$n; Start-Sleep -Milliseconds 10 }
`$out.Dispose()
Start-Sleep -Milliseconds $([int]$Canary.sleepMilliseconds)
exit $([int]$Canary.exitCode)
"@
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
  $info.Arguments = '-NoProfile -NonInteractive -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($guestScript))
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $evidence.cleanup.guestDisposed = $false
  $evidence.cleanup.descendantsStopped = $false
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  $guest.process = [Diagnostics.Process]::Start($info)
  $guest.outputStream = $guest.process.StandardOutput.BaseStream
  $process = $guest.process
  Wait-GuestOutput $guest.outputStream { $process.HasExited }.GetNewClosure() $deadline 50
  $null = $process.WaitForExit(10000)
  $exitCode = $process.ExitCode
  Stop-Guest
  $evidence.outcome.exitCode = $exitCode
  if ($exitCode -ne 0) { Stop-Run 'stopped' 'workload-failed' "Synthetic workload exited with $exitCode." }
}

function Invoke-RealGuest([object]$Config, [string]$StagedSnapshot) {
  $real = $Config.realMode
  foreach ($command in 'New-VM', 'New-VHD', 'Mount-VHD', 'Dismount-VHD', 'Remove-VM', 'Stop-VM', 'Get-VMIntegrationService', 'Set-VMComPort') {
    if (-not (Get-Command $command -ErrorAction SilentlyContinue)) { Stop-Run 'refused' 'backend' "Hyper-V cmdlet $command is not available." }
  }
  $baseImage = [string](Get-Prop $real 'baseImagePath')
  $baseHash = [string](Get-Prop $real 'baseImageSha256')
  if (-not $baseImage -or $baseHash -notmatch $Sha256Pattern -or -not (Test-Path -LiteralPath $baseImage -PathType Leaf)) { Stop-Run 'refused' 'config' 'Pinned base image path or digest is missing.' }
  $baseVerified = (Get-Sha256File $baseImage) -eq $baseHash
  if (-not $baseVerified) { Stop-Run 'stopped' 'isolation' 'Base image digest differs from the config pin.' }

  $vmName = [string]$real.vmNamePrefix + $runId
  $pipeName = 'r3-output-' + $runId
  $pipePath = '\\.\pipe\' + $pipeName
  $osDisk = Join-Path $staging 'os.vhdx'
  $dataDisk = Join-Path $staging 'data.vhdx'
  $null = New-VHD -Path $osDisk -ParentPath $baseImage -Differencing
  $null = New-VHD -Path $dataDisk -SizeBytes ([uint64]$real.dataDiskBytes) -Dynamic
  $guest.mountedDisk = $dataDisk
  $disk = Mount-VHD -Path $dataDisk -Passthru | Get-Disk
  Initialize-Disk -Number $disk.Number -PartitionStyle GPT
  $partition = New-Partition -DiskNumber $disk.Number -UseMaximumSize -AssignDriveLetter
  $null = Format-Volume -Partition $partition -FileSystem NTFS -NewFileSystemLabel R3DATA -Confirm:$false
  $drive = "$($partition.DriveLetter):\"
  Copy-Item -LiteralPath $StagedSnapshot -Destination (Join-Path $drive 'snapshot.zip')
  if ((Get-Sha256File (Join-Path $drive 'snapshot.zip')) -ne $ApprovedSnapshotSha256) { Stop-Run 'stopped' 'hash-mismatch' 'Snapshot bytes on the guest data disk differ from the approved digest.' }
  [IO.File]::WriteAllText((Join-Path $drive 'r3-run.json'), (@{ runId = $runId; snapshotSha256 = $ApprovedSnapshotSha256; maxOutputBytes = $MaxOutputBytes; label = 'SYNTHETIC' } | ConvertTo-Json))
  Dismount-VHD -Path $dataDisk
  $guest.mountedDisk = $null

  $evidence.cleanup.guestDisposed = $false
  $evidence.cleanup.descendantsStopped = $false
  $guest.vmName = $vmName
  $null = New-VM -Name $vmName -Generation 2 -MemoryStartupBytes ([int64]$real.memoryStartupBytes) -NoVHD -Path $staging
  Get-VMNetworkAdapter -VMName $vmName | Remove-VMNetworkAdapter
  $null = Add-VMHardDiskDrive -VMName $vmName -Path $osDisk
  $null = Add-VMHardDiskDrive -VMName $vmName -Path $dataDisk
  Set-VMFirmware -VMName $vmName -FirstBootDevice (Get-VMHardDiskDrive -VMName $vmName | Where-Object { $_.Path -eq $osDisk })
  Get-VMIntegrationService -VMName $vmName | Disable-VMIntegrationService
  Set-VMComPort -VMName $vmName -Number 1 -Path $pipePath
  Set-VM -Name $vmName -AutomaticCheckpointsEnabled $false -CheckpointType Disabled -AutomaticStartAction Nothing -AutomaticStopAction TurnOff

  $isolation = & (Join-Path $HarnessRoot 'Test-R3GuestIsolation.ps1') -VMName $vmName -AllowedDiskPaths @($osDisk, $dataDisk) -AllowedOutputPipe $pipePath -BaseImageVerified $baseVerified
  Set-Isolation $isolation

  # The guest writes output to COM1, which Hyper-V exposes as a per-run named pipe. The host only
  # reads it (PipeDirection In), so it is a one-way byte channel, not a control interface. Bytes the
  # guest writes before the host attaches are dropped by the virtual UART, never stored.
  Use-OwnerApproval $ledger $ApprovalId $grantBinding
  # The timeout starts after the owner answers, so prompt time is never taken from it.
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  Start-VM -Name $vmName
  $pipe = New-Object IO.Pipes.NamedPipeClientStream('.', $pipeName, [IO.Pipes.PipeDirection]::In, [IO.Pipes.PipeOptions]::Asynchronous)
  $guest.outputStream = $pipe
  try { $pipe.Connect([int][Math]::Max(1000, [Math]::Min(10000, ($deadline - [DateTime]::UtcNow).TotalMilliseconds))) }
  catch { Stop-Guest; Stop-Run 'stopped' 'backend' 'Could not attach the guest output channel; the guest was stopped.' }
  $name = $vmName
  Wait-GuestOutput $pipe { (Get-VM -Name $name).State -eq 'Off' }.GetNewClosure() $deadline 500
  $guest.outputStream = $null
  $pipe.Dispose()

  # Only the exit code is read back from the data disk, mounted read-only after power-off.
  $guest.mountedDisk = $dataDisk
  $mounted = Mount-VHD -Path $dataDisk -ReadOnly -Passthru | Get-Disk | Get-Partition | Where-Object { $_.DriveLetter } | Select-Object -First 1
  $resultRoot = "$($mounted.DriveLetter):\"
  $exitFile = Join-Path $resultRoot 'exitcode.txt'
  $exitCode = $null
  if (Test-Path -LiteralPath $exitFile) { $text = (Get-Content -LiteralPath $exitFile -TotalCount 1); if ($text -match '^-?\d{1,9}$') { $exitCode = [int]$text } }
  Dismount-VHD -Path $dataDisk
  $guest.mountedDisk = $null
  $evidence.outcome.exitCode = $exitCode
  if ($exitCode -ne 0) { Stop-Run 'stopped' 'workload-failed' "Synthetic workload exit code was $exitCode." }
}

function Start-HostNetworkObservation([int]$SandboxPid, [DateTime]$Deadline) {
  try {
    Start-Job -ArgumentList $SandboxPid, $Deadline -ScriptBlock {
      param($rootPid, $deadline)
      $ErrorActionPreference = 'Stop'
      while ([DateTime]::UtcNow -lt $deadline) {
        $processes = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,Name)
        $pids = [Collections.Generic.HashSet[int]]::new()
        foreach ($process in $processes) {
          if ($process.ProcessId -eq $rootPid -or $process.Name -like 'WindowsSandbox*') { $null = $pids.Add([int]$process.ProcessId) }
        }
        if ($pids.Count -gt 0) {
          do {
            $count = $pids.Count
            foreach ($process in $processes) {
              if ($pids.Contains([int]$process.ParentProcessId)) { $null = $pids.Add([int]$process.ProcessId) }
            }
          } while ($pids.Count -gt $count)
          # SynSent indicates an outbound TCP handshake; sockets in other states do not establish direction.
          [bool](@(Get-NetTCPConnection | Where-Object { $_.State -eq 'SynSent' -and $pids.Contains([int]$_.OwningProcess) }).Count)
        }
        Start-Sleep -Milliseconds 500
      }
    } -ErrorAction Stop
  } catch { $null }
}

function Complete-HostNetworkObservation([object]$Job) {
  if ($null -eq $Job) { return }
  try {
    $samples = @(Receive-Job -Job $Job -ErrorAction SilentlyContinue | Where-Object { $_ -is [bool] })
    if ($samples.Count -gt 0) {
      $evidence.hostNetwork.evidence = 'host-observed'
      $evidence.hostNetwork.samples = $samples.Count
      $evidence.hostNetwork.outboundSeen = $samples -contains $true
    }
  } finally {
    Remove-Job -Job $Job -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-SandboxGuest([object]$Config, [string]$StagedSnapshot) {
  $inDir = Join-Path $staging 'in'
  $outDir = Join-Path $staging 'out'
  $null = New-Item -ItemType Directory -Path $inDir, $outDir
  Copy-Item -LiteralPath $StagedSnapshot -Destination (Join-Path $inDir 'snapshot.zip')
  if ((Get-Sha256File (Join-Path $inDir 'snapshot.zip')) -ne $ApprovedSnapshotSha256) { Stop-Run 'stopped' 'hash-mismatch' 'Snapshot bytes in the guest input folder differ from the approved digest.' }
  $runner = Join-Path $inDir 'R3GuestRunner.ps1'
  Copy-Item -LiteralPath (Join-Path $HarnessRoot 'R3GuestRunner.ps1') -Destination $runner
  if ((Get-Sha256File $runner) -cne $evidence.sandbox.runnerSha256) { Stop-Run 'stopped' 'config' 'Guest runner copy differs from its pin.' }
  $workload = Get-Prop $Config 'workload'
  $run = [ordered]@{
    runId = $runId; label = 'SYNTHETIC'; snapshotSha256 = $ApprovedSnapshotSha256; maxOutputBytes = $MaxOutputBytes
    maxEmitBytes = [int64]$workload.maxEmitBytes; maxSleepMilliseconds = [int64]$workload.maxSleepMilliseconds
    hostName = [Environment]::MachineName
    probeMode = $(if ($DryRun) { 'mock' } else { 'live' })
    mockProbes = $(if ($DryRun) { Get-Prop (Get-Prop $Config 'dryRun') 'mockProbes' } else { $null })
  }
  if (-not $DryRun) {
    $ipv4 = $null; $ipv6 = $null
    if (-not [Net.IPAddress]::TryParse($env:R3_CANARY_EGRESS_IPV4, [ref]$ipv4) -or
        $ipv4.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
        -not [Net.IPAddress]::TryParse($env:R3_CANARY_EGRESS_IPV6, [ref]$ipv6) -or
        $ipv6.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetworkV6) {
      Stop-Run 'refused' 'config' 'Real Sandbox probes require owner-authorized IPv4 and IPv6 TCP test addresses.'
    }
    $run.probeIPv4 = $ipv4.ToString()
    $run.probeIPv6 = $ipv6.ToString()
  }
  [IO.File]::WriteAllText((Join-Path $inDir 'r3-run.json'), ($run | ConvertTo-Json -Depth 4))
  $outputPath = Join-Path $outDir 'output.bin'
  $resultPath = Join-Path $outDir 'result.json'
  [IO.File]::WriteAllBytes($outputPath, [byte[]]@())

  $template = [IO.File]::ReadAllText((Join-Path $HarnessRoot 'r3-sandbox.wsb.template'))
  $rendered = $template.Replace('__R3_INPUT__', [Security.SecurityElement]::Escape($inDir)).Replace('__R3_OUTPUT__', [Security.SecurityElement]::Escape($outDir))
  $wsbPath = Join-Path $staging 'r3-sandbox.wsb'
  $script:renderedSandboxBytes = [Text.Encoding]::UTF8.GetBytes($rendered)
  [IO.File]::WriteAllBytes($wsbPath, $script:renderedSandboxBytes)
  $evidence.sandbox.renderedSha256 = Get-Sha256File $wsbPath
  Set-Isolation (& (Join-Path $HarnessRoot 'Test-R3GuestIsolation.ps1') -SandboxConfigPath $wsbPath -ExpectedInputFolder $inDir -ExpectedOutputFolder $outDir -DryRun:$DryRun)

  $stream = New-Object IO.FileStream($outputPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete), 4096, [IO.FileOptions]::Asynchronous)
  $guest.outputStream = $stream
  $observation = $null
  $evidence.cleanup.guestDisposed = $false
  $evidence.cleanup.descendantsStopped = $false
  if ($DryRun) {
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
    $policy = $(if ($PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows) { '-ExecutionPolicy Bypass ' } else { '' })
    $info.Arguments = "-NoProfile -NonInteractive $policy-File `"$runner`" -InputRoot `"$inDir`" -OutputRoot `"$outDir`" -NoShutdown"
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $guest.process = [Diagnostics.Process]::Start($info)
    $process = $guest.process
    $exitedCheck = { $process.HasExited -or (Test-Path -LiteralPath $resultPath) }.GetNewClosure()
  } else {
    $exe = Join-Path $env:WINDIR 'System32\WindowsSandbox.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { Stop-Run 'refused' 'backend' 'Windows Sandbox is not installed on this host.' }
    if (@(Get-SandboxProcesses).Count) { Stop-Run 'refused' 'backend' 'A Windows Sandbox is already running; the harness will not start or stop another one.' }
    Use-OwnerApproval $ledger $ApprovalId $grantBinding
    # The timeout starts after the owner answers, so prompt time is never taken from it.
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $guest.sandbox = $true
    $sandboxProcess = Start-Process -FilePath $exe -ArgumentList ('"' + $wsbPath + '"') -PassThru
    $observation = Start-HostNetworkObservation $sandboxProcess.Id $deadline
    $graceUntil = [DateTime]::UtcNow.AddSeconds(60)
    # Script functions are not visible inside a closure, so the process query is inlined.
    $exitedCheck = { (Test-Path -LiteralPath $resultPath) -or ([DateTime]::UtcNow -ge $graceUntil -and -not @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'WindowsSandbox*' }).Count) }.GetNewClosure()
  }
  try { Wait-GuestOutput $stream $exitedCheck $deadline 250 -Tail }
  finally {
    try { Stop-Guest } finally { Complete-HostNetworkObservation $observation }
  }
  Import-GuestResult $resultPath
}

function Import-GuestResult([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Stop-Run 'stopped' 'isolation' 'The guest left no result with in-guest probe evidence; the run is void.' }
  try { $result = Read-BoundedJson $Path $MaxRecordBytes } catch { Stop-Run 'stopped' 'isolation' 'The guest result could not be read; the run is void.' }
  if ((Get-Prop $result 'runId') -cne $runId -or (Get-Prop $result 'label') -cne 'SYNTHETIC') { Stop-Run 'stopped' 'isolation' 'The guest result does not belong to this SYNTHETIC run; the run is void.' }
  $evidence.guest.resultImported = $true
  $evidence.guest.startedAt = ConvertTo-EvidenceTime (Get-Prop $result 'startedAt')
  $evidence.guest.endedAt = ConvertTo-EvidenceTime (Get-Prop $result 'endedAt')
  if (-not $evidence.guest.startedAt -or -not $evidence.guest.endedAt -or $evidence.guest.startedAt -cgt $evidence.guest.endedAt) {
    Stop-Run 'stopped' 'isolation' 'The guest timing record is missing or invalid; the run is void.'
  }
  $observed = [string](Get-Prop $result 'observedSha256')
  $evidence.guest.observedSha256 = $(if ($observed -cmatch $Sha256Pattern) { $observed } else { $null })
  $evidence.guest.hashVerified = ((Get-Prop $result 'hashVerified') -eq $true) -and ($observed -ceq $ApprovedSnapshotSha256)
  if (-not $evidence.guest.hashVerified) { Stop-Run 'stopped' 'hash-mismatch' 'The in-guest hash check did not match the approved digest; nothing ran.' }

  $probes = Get-Prop $result 'probes'
  $evidence.guest.probes.evidence = $(if ($DryRun) { 'mocked' } else { 'observed' })
  $open = @()
  foreach ($name in 'network', 'hostShare', 'credentials') {
    $probe = Get-Prop $probes $name
    $attempted = Get-Prop $probe 'attempted'
    $blocked = (Get-Prop $probe 'blocked') -eq $true
    $evidence.guest.probes[$name] = [ordered]@{
      attempted = $(if (($attempted -is [int] -or $attempted -is [long]) -and $attempted -ge 0 -and $attempted -le 100) { [int]$attempted } else { 0 })
      blocked = $blocked
      detail = Limit-Text ([string](Get-Prop $probe 'detail')) 512
    }
    if (-not $blocked) { $open += $name }
  }
  if ($open.Count) { Stop-Run 'stopped' 'isolation' ('Run void: in-guest probe not blocked: ' + ($open -join ', ') + '. The synthetic path must not be enabled.') }

  $exitCode = Get-Prop $result 'exitCode'
  # Windows PowerShell 5.1 reads JSON integers as [int], PowerShell 7 as [long]; accept both in Int32 range.
  $evidence.outcome.exitCode = $(if (($exitCode -is [int] -or $exitCode -is [long]) -and $exitCode -ge [int]::MinValue -and $exitCode -le [int]::MaxValue) { [int]$exitCode } else { $null })
  if ((Get-Prop $result 'workloadRan') -ne $true) { Stop-Run 'stopped' 'workload-failed' 'The guest did not run the synthetic workload.' }
  if ($evidence.outcome.exitCode -ne 0) { Stop-Run 'stopped' 'workload-failed' "Synthetic workload exit code was $($evidence.outcome.exitCode)." }
}

# ---- Real-mode owner approval -----------------------------------------------------------------
# The approval authority is the owner, answering in an interactive terminal. Real mode never reads
# an approval file, an approval id or a matching hash as approval, and never uses the dry-run
# ledger. Immediately before launch it reserves the approval id (one use), then runs the Code
# Conductor broker `ccon r3-approve`, which shows the exact snapshot, operation, limits and runner
# profile, asks the owner to type the confirmation code, and issues and claims a one-use
# ProtectedApprovalGate grant inside its own process with a ledger key that exists only in its
# memory. The harness accepts only that live answer, re-checked against this run's binding.
# A non-interactive terminal cannot approve, so automation always stops here.
$GrantOperation = 'r3-synthetic-canary'
$MaxBrokerOutputBytes = 16KB

function Get-RunnerProfileSha256([string]$Backend, [object]$RealMode) {
  $parts = if ($Backend -ceq 'windows-sandbox') {
    $pins = Get-Prop $RealMode 'windowsSandbox'
    @('windows-sandbox', [string](Get-Prop $pins 'templateSha256'), [string](Get-Prop $pins 'runnerSha256'))
  } else { @('hyper-v', [string](Get-Prop $RealMode 'baseImageSha256')) }
  Get-Sha256Bytes ([Text.Encoding]::UTF8.GetBytes('r3-runner-profile-v1|' + ($parts -join '|')))
}

function New-GrantBinding([string]$Snapshot, [int]$Timeout, [int]$MaxOutput, [string]$RunnerProfileSha256) {
  [ordered]@{ snapshotSha256 = $Snapshot; operation = $GrantOperation; timeoutSeconds = $Timeout; maxOutputBytes = $MaxOutput; runnerProfileSha256 = $RunnerProfileSha256 }
}

function Get-BindingSha256([object]$Binding) {
  $fields = foreach ($name in 'snapshotSha256', 'operation', 'timeoutSeconds', 'maxOutputBytes', 'runnerProfileSha256') { "$name=$(Get-Prop ([pscustomobject]$Binding) $name)" }
  Get-Sha256Bytes ([Text.Encoding]::UTF8.GetBytes('r3-grant-binding-v1|' + ($fields -join '|')))
}

function Get-ApprovalBroker {
  $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  $cli = [IO.Path]::GetFullPath([IO.Path]::Combine($HarnessRoot, '..', '..', 'packages', 'cli', 'dist', 'r3-broker.mjs'))
  if (-not $node -or -not [IO.Path]::IsPathRooted($node.Source) -or -not (Test-Path -LiteralPath $cli -PathType Leaf)) { return $null }
  $nodePath = [IO.Path]::GetFullPath($node.Source)
  $nodePin = $env:R3_CANARY_NODE_SHA256
  $brokerPin = Get-Prop (Get-Prop $config 'realMode') 'brokerBundleSha256'
  try {
    $evidence.approval.nodeSha256 = Get-Sha256File $nodePath
    $evidence.approval.brokerSha256 = Get-Sha256File $cli
  } catch {
    Stop-Run 'refused' 'approval' 'Could not hash the approval broker or its Node executable.'
  }
  if ($nodePin -cnotmatch $Sha256Pattern -or $evidence.approval.nodeSha256 -cne $nodePin) {
    Stop-Run 'refused' 'approval' 'The Node executable does not match the owner-reviewed SHA-256 pin.'
  }
  if ($brokerPin -cnotmatch $Sha256Pattern -or $evidence.approval.brokerSha256 -cne $brokerPin) {
    Stop-Run 'refused' 'approval' 'The approval broker bundle does not match the tracked SHA-256 pin.'
  }
  @{ node = $nodePath; cli = $cli }
}

function Get-BrokerResponseMac([byte[]]$Key, [string]$Nonce, [string]$Payload) {
  $hmac = [Security.Cryptography.HMACSHA256]::new($Key)
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes("r3-broker-response-v1|$Nonce|$Payload")
    [BitConverter]::ToString($hmac.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
  } finally { $hmac.Dispose() }
}

# Keep stdin and stderr on the owner's terminal. The one-use key is not a command argument.
function Invoke-OwnerApprovalBroker([object]$Broker, [string]$Id, [object]$Binding, [byte[]]$Key, [string]$Nonce) {
  $previous = @{}
  foreach ($name in 'R3_BROKER_KEY', 'R3_BROKER_NONCE', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_V8_COVERAGE', 'NODE_COMPILE_CACHE') {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
  }
  try {
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
    $env:R3_BROKER_KEY = [BitConverter]::ToString($Key).Replace('-', '').ToLowerInvariant()
    $env:R3_BROKER_NONCE = $Nonce
    $out = & $Broker.node $Broker.cli '--request-id' $Id '--snapshot' $Binding.snapshotSha256 '--operation' $Binding.operation '--timeout' ([string]$Binding.timeoutSeconds) '--max-output' ([string]$Binding.maxOutputBytes) '--runner-profile' $Binding.runnerProfileSha256
    @{ exitCode = $LASTEXITCODE; stdout = (@($out) -join "`n") }
  } finally {
    foreach ($name in $previous.Keys) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
  }
}

function Read-BrokerResponse([string]$Stdout, [byte[]]$Key, [string]$Nonce) {
  if (-not $Stdout -or $Stdout.Length -gt $MaxBrokerOutputBytes) { return $null }
  try { $envelope = ConvertFrom-Json -InputObject $Stdout } catch { return $null }
  $payload = Get-Prop $envelope 'payload'
  $mac = Get-Prop $envelope 'mac'
  if ($payload -isnot [string] -or $mac -isnot [string] -or $mac.Length -ne 64 -or $mac -cnotmatch $Sha256Pattern) { return $null }
  $expected = Get-BrokerResponseMac $Key $Nonce $payload
  $difference = 0
  for ($i = 0; $i -lt $expected.Length; $i++) {
    $difference = $difference -bor ([int]$expected[$i] -bxor [int]$mac[$i])
  }
  if ($difference -ne 0) { return $null }
  try { ConvertFrom-Json -InputObject $payload } catch { return $null }
}

function Initialize-OwnerApprovalLedger([string]$Ledger) {
  try {
    for ($dir = [IO.DirectoryInfo]::new($Ledger); $null -ne $dir; $dir = $dir.Parent) {
      try { $item = Get-Item -LiteralPath $dir.FullName -Force }
      catch [System.Management.Automation.ItemNotFoundException] { continue }
      if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw [IO.IOException]::new('The approval ledger must be a directory without reparse points.')
      }
    }
    $null = New-Item -ItemType Directory -Force -Path $Ledger
  } catch {
    $type = $_.Exception.GetBaseException().GetType().Name
    Stop-Run 'refused' 'approval' "Could not initialize the approval ledger: $type."
  }
}

function Assert-OwnerApprovalPreflight([string]$Ledger, [string]$Id) {
  foreach ($suffix in '.consumed.json', '.owner-approval.json') {
    if (Test-Path -LiteralPath (Join-Path $Ledger "$Id$suffix")) { Stop-Run 'refused' 'approval' 'This approval id has already been used; a retry needs a fresh owner approval.' }
  }
  $broker = Get-ApprovalBroker
  if (-not $broker) { Stop-Run 'refused' 'approval' 'The owner approval broker (Node and the built broker bundle) is not available; nothing was launched.' }
  try { $hello = Read-R3HelloEnrollment $HarnessRoot $env:R3_CANARY_HELLO_SHA256 }
  catch { Stop-Run 'refused' 'approval' 'Windows Hello enrollment is missing, invalid, or does not match the reviewed fingerprint.' }
  @{ broker = $broker; hello = $hello }
}

function Test-OwnerApprovalResponse([object]$Response, [string]$Id, [object]$Binding) {
  $expected = Get-BindingSha256 $Binding
  if ((Get-Prop $Response 'kind') -cne 'r3-owner-approval' -or (Get-Prop $Response 'version') -ne 1) { return 'The broker answer is not an owner approval.' }
  if ((Get-Prop $Response 'approved') -ne $true -or (Get-Prop $Response 'consumed') -ne $true) {
    $why = Limit-Text ([string](Get-Prop $Response 'blocker')) 512
    return "The owner did not approve: $why"
  }
  if ((Get-Prop $Response 'requestId') -cne $Id) { return 'The owner approval belongs to a different request.' }
  if ((Get-Prop $Response 'approver') -cne 'interactive-terminal') { return 'The approval did not come from the owner at an interactive terminal.' }
  if ([string](Get-Prop $Response 'approvalId') -cnotmatch $ApprovalPattern) { return 'The owner approval has no valid one-use grant id.' }
  $granted = Get-Prop $Response 'binding'
  foreach ($name in 'snapshotSha256', 'operation', 'timeoutSeconds', 'maxOutputBytes', 'runnerProfileSha256') {
    if ([string](Get-Prop $granted $name) -cne [string]$Binding[$name]) { return "The owner approval does not bind this run's $name." }
  }
  if ((Get-Prop $Response 'bindingSha256') -cne $expected) { return 'The owner approval binding digest does not match this run.' }
  $expires = [DateTime]::MinValue
  $value = Get-Prop $Response 'expiresAt'
  if ($value -is [DateTime]) { $expires = $value.ToUniversalTime(); $valid = $true }
  else { $valid = [DateTime]::TryParse([string]$value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$expires) }
  if (-not $valid -or $expires -le [DateTime]::UtcNow) { return 'The owner approval has expired or has no valid expiry.' }
  return $null
}

function Get-HelloApprovalDeadline([object]$Response) {
  $grantExpiry = ([DateTimeOffset](Get-Prop $Response 'expiresAt')).ToUnixTimeSeconds()
  [Math]::Min($grantExpiry, [DateTimeOffset]::UtcNow.AddSeconds(120).ToUnixTimeSeconds())
}

function Format-HelloApprovalFailure([string]$Step, [Exception]$Cause) {
  # Retain only known message prefixes: exception text can embed paths, input, or credentials.
  $message = '[message redacted]'
  foreach ($prefix in @(
    'Invalid Hello approval challenge.',
    'The enrolled Windows Hello key could not be opened.',
    'The Windows Hello challenge expired.',
    'Windows Hello requires Windows PowerShell 5.1.',
    'The Windows Runtime task bridge is unavailable.',
    'The Windows Hello operation timed out.',
    'PowerShell is in NonInteractive mode. Read and Prompt functionality is not available.',
    'Access is denied.',
    'No such interface supported',
    'The parameter is incorrect.'
  )) {
    if ($Cause.Message.StartsWith($prefix, [StringComparison]::Ordinal)) {
      $message = if ($Cause.Message.Length -eq $prefix.Length) { $prefix } else { "$prefix [remainder redacted]" }
      break
    }
  }
  $type = Limit-Text $Cause.GetType().FullName 128
  'Windows Hello approval failed at {0}: {1} (HRESULT 0x{2:X8}): {3} No fallback is allowed.' -f $Step, $type, $Cause.HResult, $message
}

# Called immediately before the guest starts. Reserves the id first, so a refused, failed or
# ambiguous attempt still spends it: a retry always needs a fresh owner approval.
function Use-OwnerApproval([string]$Ledger, [string]$Id, [object]$Binding) {
  $preflight = Assert-OwnerApprovalPreflight $Ledger $Id
  $reservation = Join-Path $Ledger "$Id.owner-approval.json"
  try { $stream = [IO.File]::Open($reservation, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None) }
  catch {
    $cause = $_.Exception.GetBaseException()
    if ($cause -is [IO.IOException] -and $cause.HResult -eq 0x80070050) {
      Stop-Run 'refused' 'approval' 'This approval id was claimed by another run; a retry needs a fresh owner approval.'
    }
    Stop-Run 'refused' 'approval' "Could not reserve the approval id: $($cause.GetType().Name)."
  }
  $record = [ordered]@{ requestId = $Id; bindingSha256 = (Get-BindingSha256 $Binding); reservedAt = (Get-Now); response = $null; accepted = $false; reason = $null }
  $response = $null
  $reason = 'The owner approval broker failed; nothing was approved.'
  $key = [byte[]]::new(32)
  $nonceBytes = [byte[]]::new(32)
  try {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($key); $rng.GetBytes($nonceBytes) } finally { $rng.Dispose() }
    $nonce = [BitConverter]::ToString($nonceBytes).Replace('-', '').ToLowerInvariant()
    $answer = Invoke-OwnerApprovalBroker $preflight.broker $Id $Binding $key $nonce
    $response = Read-BrokerResponse $answer.stdout $key $nonce
    $record.response = $response
    $reason = $(if ($null -eq $response) { 'The owner approval broker gave no authenticated answer.' } else { Test-OwnerApprovalResponse $response $Id $Binding })
    if (-not $reason -and $answer.exitCode -ne 0) { $reason = 'The owner approval broker gave no approval.' }
    if (-not $reason) {
      $step = 'expiry parse'
      try {
        $deadline = Get-HelloApprovalDeadline $response
        $step = 'challenge'
        $challenge = New-R3HelloChallenge $nonce $record.bindingSha256 $deadline
        $step = 'sign'
        $signature = Invoke-R3HelloSignature $challenge $deadline
        $step = 'verify'
        if (-not (Test-R3HelloSignature $preflight.hello.publicKey $signature $nonce $record.bindingSha256 $deadline)) {
          $reason = 'Windows Hello approval was cancelled, expired, or failed signature verification.'
        } else {
          $step = 'confirm'
          if ((Read-Host 'Type YES only if you saw and completed a fresh Windows Hello prompt for this approval; otherwise press Enter to abort') -cne 'YES') {
            $reason = 'The owner did not confirm a fresh Windows Hello prompt.'
          } elseif ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() -ge $deadline) {
            $reason = 'Windows Hello approval expired before the owner confirmed the prompt.'
          }
        }
      } catch {
        $reason = Format-HelloApprovalFailure $step $_.Exception.GetBaseException()
      }
    }
    $record.accepted = -not $reason
    $record.reason = $reason
  } finally {
    [Array]::Clear($key, 0, $key.Length)
    try {
      $bytes = [Text.Encoding]::UTF8.GetBytes(($record | ConvertTo-Json -Depth 6))
      $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
  }
  if ($reason) { Stop-Run 'refused' 'approval' "$reason Nothing was launched." }
  $evidence.approval.matched = $true
  $evidence.approval.consumed = $true
  $evidence.approval.authenticated = $true
  $evidence.approval.userPresence = 'windows-hello'
  $evidence.approval.helloKeyMode = 'standard'
  $evidence.approval.helloPublicKeySha256 = $preflight.hello.fingerprint
  $evidence.approval.bindingSha256 = $record.bindingSha256
  $evidence.approval.approver = 'interactive-terminal'
  $evidence.approval.grantId = [string](Get-Prop $response 'approvalId')
}
function Set-Isolation([object]$Result) {
  $evidence.isolation.evidence = [string]$Result.evidence
  $failed = @()
  foreach ($name in 'noNetwork', 'noSharedMounts', 'noCredentials', 'noHostControlInterfaces') {
    $control = Get-Prop $Result $name
    $passed = Get-Prop $control 'passed'
    $evidence.isolation[$name] = [ordered]@{ passed = $passed; detail = Limit-Text ([string](Get-Prop $control 'detail')) 512 }
    if ($passed -ne $true) { $failed += $name }
  }
  if ($failed.Count) { Stop-Run 'stopped' 'isolation' ('Guest isolation check failed: ' + ($failed -join ', ') + '.') }
}

try {
  $evidence.repository = Get-RepositoryProvenance
  if ($ApprovedSnapshotSha256 -cnotmatch $Sha256Pattern) { Stop-Run 'refused' 'invalid-input' 'Approved snapshot digest must be 64 lowercase hex characters.' }
  if ($ApprovalId -cnotmatch $ApprovalPattern) { Stop-Run 'refused' 'invalid-input' 'Approval id must be a lowercase UUID v4.' }
  if ($TimeoutSeconds -lt 1 -or $TimeoutSeconds -gt 600) { Stop-Run 'refused' 'invalid-input' 'Timeout must be 1 to 600 seconds.' }
  if ($MaxOutputBytes -lt 1 -or $MaxOutputBytes -gt 1048576) { Stop-Run 'refused' 'invalid-input' 'Max output must be 1 to 1048576 bytes.' }

  $configPath = Join-Path $HarnessRoot 'r3-harness.config.json'
  if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) { Stop-Run 'refused' 'config' 'Harness config is missing.' }
  try { $config = Read-BoundedJson $configPath $MaxRecordBytes } catch { Stop-Run 'refused' 'config' 'Harness config could not be read.' }
  $evidence.config.sha256 = Get-Sha256File $configPath
  $workload = Get-Prop $config 'workload'
  if ((Get-Prop $config 'version') -ne 1 -or (Get-Prop $config 'label') -cne 'SYNTHETIC' -or (Get-Prop $workload 'kind') -cne 'synthetic' -or (Get-Prop $workload 'id') -cne 'synthetic-canary') { Stop-Run 'refused' 'config' 'Harness config must be version 1, labelled SYNTHETIC, with the synthetic-canary workload.' }
  $paths = Get-Prop $config 'paths'
  $evidenceDir = Resolve-HarnessPath ([string](Get-Prop $paths 'evidence'))
  $store = Resolve-HarnessPath ([string](Get-Prop $paths 'snapshotStore'))
  $ledger = Resolve-HarnessPath ([string](Get-Prop $paths 'approvalLedger'))
  $workRoot = Resolve-HarnessPath ([string](Get-Prop $paths 'workRoot'))
  $evidence.config.loaded = $true
  $evidence.workload.id = 'synthetic-canary'
  $evidence.workload.kind = 'synthetic'
  $backend = [string](Get-Prop (Get-Prop $config 'realMode') 'backend')
  if (@('windows-sandbox', 'hyper-v') -cnotcontains $backend) { Stop-Run 'refused' 'config' 'realMode.backend must be windows-sandbox or hyper-v.' }
  $evidence.backend = $backend
  if ($backend -ceq 'windows-sandbox') {
    $pins = Get-Prop (Get-Prop $config 'realMode') 'windowsSandbox'
    foreach ($pin in @(@{ file = 'r3-sandbox.wsb.template'; key = 'templateSha256'; field = 'templateSha256' }, @{ file = 'R3GuestRunner.ps1'; key = 'runnerSha256'; field = 'runnerSha256' })) {
      $path = Join-Path $HarnessRoot $pin.file
      $expected = [string](Get-Prop $pins $pin.key)
      if ($expected -cnotmatch $Sha256Pattern -or -not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-Sha256File $path) -cne $expected) { Stop-Run 'refused' 'config' "$($pin.file) is missing or differs from its config pin." }
      $evidence.sandbox[$pin.field] = $expected
    }
  }

  if (-not $DryRun) {
    try { $evidence.localAllowlistHmacSha256 = Get-LocalHostAllowlistHmacSha256 ([Environment]::MachineName) }
    catch { Stop-Run 'refused' 'host-not-allowed' 'The owner-local allowlist or its key is missing or invalid, or the allowlist does not name this computer exactly; real mode refuses.' }
    if (-not ($PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows)) { Stop-Run 'refused' 'backend' 'Real mode requires Windows Hyper-V.' }
  }

  $approvalPath = Join-Path $ledger "$ApprovalId.json"
  $consumedPath = Join-Path $ledger "$ApprovalId.consumed.json"
  if (-not $DryRun) {
    $evidence.approval.kind = 'owner-interactive'
    $grantBinding = New-GrantBinding $ApprovedSnapshotSha256 $TimeoutSeconds $MaxOutputBytes (Get-RunnerProfileSha256 $backend (Get-Prop $config 'realMode'))
    try { Import-Module (Join-Path $HarnessRoot 'R3HelloApproval.psm1') -Scope Local }
    catch { Stop-Run 'refused' 'approval' 'The Windows Hello approval module is unavailable.' }
    Initialize-OwnerApprovalLedger $ledger
    $null = Assert-OwnerApprovalPreflight $ledger $ApprovalId
  } else {
  $evidence.approval.kind = 'dry-run-ledger'
  if (Test-Path -LiteralPath $consumedPath) { Stop-Run 'refused' 'approval' 'Approval has already been consumed.' }
  if (-not (Test-Path -LiteralPath $approvalPath -PathType Leaf)) { Stop-Run 'refused' 'approval' 'Approval record is not present.' }
  try { $record = Read-BoundedJson $approvalPath $MaxRecordBytes } catch { Stop-Run 'refused' 'approval' 'Approval record could not be read.' }
  $expires = [DateTime]::MinValue
  $expiryValue = Get-Prop $record 'expiresAt'
  # PowerShell 7 turns ISO strings into DateTime values while parsing JSON; Windows PowerShell keeps strings.
  if ($expiryValue -is [DateTime]) { $expires = $expiryValue.ToUniversalTime(); $validExpiry = $true }
  else { $validExpiry = [DateTime]::TryParse([string]$expiryValue, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$expires) }
  if ((Get-Prop $record 'approvalId') -cne $ApprovalId -or (Get-Prop $record 'approvedSnapshotSha256') -cne $ApprovedSnapshotSha256 -or (Get-Prop $record 'label') -cne 'SYNTHETIC') { Stop-Run 'refused' 'approval' 'Approval record does not bind this approval id, snapshot digest and SYNTHETIC label.' }
  if (-not $validExpiry -or $expires -le [DateTime]::UtcNow) { Stop-Run 'refused' 'approval' 'Approval has expired or has no valid expiry.' }
  $evidence.approval.matched = $true
  }

  $snapshotPath = Join-Path $store "$ApprovedSnapshotSha256.zip"
  if (-not (Test-Path -LiteralPath $snapshotPath -PathType Leaf)) { Stop-Run 'refused' 'hash-mismatch' 'No stored snapshot has the approved digest name.' }
  $item = Get-Item -LiteralPath $snapshotPath -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt $MaxSnapshotBytes) { Stop-Run 'refused' 'hash-mismatch' 'Stored snapshot is a link or exceeds its size limit.' }
  $evidence.snapshot.observedSha256 = Get-Sha256File $snapshotPath
  if ($evidence.snapshot.observedSha256 -ne $ApprovedSnapshotSha256) { Stop-Run 'stopped' 'hash-mismatch' 'Stored snapshot bytes do not match the approved digest; nothing was imported and the approval was not consumed.' }
  $evidence.snapshot.verifiedBeforeImport = $true

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $canary = $null
  $zip = [IO.Compression.ZipFile]::OpenRead($snapshotPath)
  try {
    $entry = $zip.GetEntry('canary.json')
    if ($entry -and $entry.Length -le $MaxRecordBytes) {
      $reader = New-Object IO.StreamReader($entry.Open())
      try { $canary = $reader.ReadToEnd() | ConvertFrom-Json } catch { $canary = $null } finally { $reader.Dispose() }
    }
  } finally { $zip.Dispose() }
  $bounds = @{ emitBytes = [int64]$workload.maxEmitBytes; sleepMilliseconds = [int64]$workload.maxSleepMilliseconds; exitCode = 255 }
  if ((Get-Prop $canary 'kind') -cne 'synthetic-canary') { Stop-Run 'refused' 'workload-failed' 'Snapshot has no synthetic-canary description; only synthetic workloads run.' }
  foreach ($key in $bounds.Keys) {
    $value = Get-Prop $canary $key
    if (-not ($value -is [int] -or $value -is [long]) -or $value -lt 0 -or $value -gt $bounds[$key]) { Stop-Run 'refused' 'workload-failed' "Synthetic canary field $key is missing or out of bounds." }
  }

  if ($DryRun) {
    try { [IO.File]::Move($approvalPath, $consumedPath) }
    catch { Stop-Run 'refused' 'approval' 'Approval was consumed by another run or is no longer present.' }
    $evidence.approval.consumed = $true
  }

  $staging = Join-Path $workRoot $runId
  $evidence.cleanup.stagingRemoved = $false
  $null = New-Item -ItemType Directory -Path $staging
  $stagedSnapshot = Join-Path $staging 'snapshot.zip'
  Copy-Item -LiteralPath $snapshotPath -Destination $stagedSnapshot
  $evidence.snapshot.stagedCopySha256 = Get-Sha256File $stagedSnapshot
  if ($evidence.snapshot.stagedCopySha256 -ne $ApprovedSnapshotSha256) { Stop-Run 'stopped' 'hash-mismatch' 'Staged snapshot copy differs from the approved digest; the approval is spent and a retry needs a new approval.' }

  if ($backend -ceq 'windows-sandbox') {
    Invoke-SandboxGuest $config $stagedSnapshot
  } elseif ($DryRun) {
    Set-Isolation (& (Join-Path $HarnessRoot 'Test-R3GuestIsolation.ps1') -DryRun -MockGuest (Get-Prop (Get-Prop $config 'dryRun') 'mockGuest'))
    Invoke-MockGuest $canary
  } else {
    Invoke-RealGuest $config $stagedSnapshot
  }
  $evidence.outcome.status = 'completed'
  $evidence.outcome.stopReason = 'none'
  $evidence.outcome.message = $(if ($DryRun) { 'Synthetic dry run completed with a mocked guest; this is not isolation evidence.' } elseif ($backend -ceq 'windows-sandbox') { 'Synthetic workload completed in a disposable Windows Sandbox; isolation is configured and probed, not dedicated-host isolation.' } else { 'Synthetic workload completed in a disposable guest.' })
} catch {
  if ($script:StopInfo) {
    $evidence.outcome.status = $script:StopInfo.status
    $evidence.outcome.stopReason = $script:StopInfo.reason
    $evidence.outcome.message = Limit-Text $script:StopInfo.message 1024
  } else {
    $evidence.outcome.status = 'error'
    $evidence.outcome.stopReason = 'internal'
    $evidence.outcome.message = Limit-Text ('Harness error: ' + $_.Exception.Message) 1024
  }
} finally {
  try { Stop-Guest } catch { $evidence.cleanup.guestDisposed = $false }
  if ($staging) { Remove-Staging $staging }
  $evidence.endedAt = Get-Now
  $null = New-Item -ItemType Directory -Force -Path $evidenceDir
  $files = [ordered]@{}
  if ($null -ne $script:renderedSandboxBytes) {
    $renderedPath = Join-Path $evidenceDir "$runId.wsb"
    [IO.File]::WriteAllBytes($renderedPath, $script:renderedSandboxBytes)
    $files["$runId.wsb"] = Get-Sha256File $renderedPath
  }
  $evidencePath = Join-Path $evidenceDir "$runId.json"
  [IO.File]::WriteAllText($evidencePath, ($evidence | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
  $files["$runId.json"] = Get-Sha256File $evidencePath
  $manifest = @{ schemaVersion = 1; runId = $runId; files = $files }
  [IO.File]::WriteAllText((Join-Path $evidenceDir "$runId.manifest.json"), ($manifest | ConvertTo-Json -Depth 4))
}

[pscustomobject]@{ status = $evidence.outcome.status; stopReason = $evidence.outcome.stopReason; evidencePath = $evidencePath }
if ($evidence.outcome.status -eq 'completed') { exit 0 } elseif ($evidence.outcome.status -eq 'error') { exit 1 } else { exit 2 }
