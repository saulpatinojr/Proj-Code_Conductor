function Get-R3AllowlistPath([string]$HarnessRoot) {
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
  return $path
}

function Read-R3BoundedBytes([IO.FileInfo]$File, [int]$MaxBytes) {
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

function Get-LocalHostAllowlistHmacSha256([string]$Path, [string]$MachineName) {
  $item = Get-Item -LiteralPath $Path -Force
  if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 16KB) {
    throw 'The allowlist must be a bounded regular file.'
  }
  for ($dir = $item.Directory; $null -ne $dir; $dir = $dir.Parent) {
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The allowlist path cannot traverse a reparse point.' }
  }

  $bytes = Read-R3BoundedBytes $item 16KB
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
  $key = Read-R3BoundedBytes $keyFile 32
  try {
    if ($key.Length -ne 32) { throw 'The local allowlist key is not 32 bytes.' }
    $hmac = [Security.Cryptography.HMACSHA256]::new($key)
    try { ([BitConverter]::ToString($hmac.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant() }
    finally { $hmac.Dispose() }
  } finally { [Array]::Clear($key, 0, $key.Length) }
}

function Get-R3NetworkTargets([string]$IPv4Text, [string]$IPv6Text) {
  if (-not $IPv4Text -and -not $IPv6Text) {
    return @{ claim = 'no-network-path-from-guest'; ipv4 = '192.0.2.1'; ipv6 = '2001:db8::1' }
  }
  $ipv4 = $null; $ipv6 = $null
  if (-not [Net.IPAddress]::TryParse($IPv4Text, [ref]$ipv4) -or
      $ipv4.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or
      -not [Net.IPAddress]::TryParse($IPv6Text, [ref]$ipv6) -or
      $ipv6.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetworkV6 -or $ipv6.IsIPv4MappedToIPv6) {
    throw 'Set both owner-authorized TCP peer addresses (IPv4 and native IPv6), or unset both for no-peer probes.'
  }
  return @{ claim = 'known-reachable-peer-test'; ipv4 = $ipv4.ToString(); ipv6 = $ipv6.ToString() }
}

function Assert-R3OwnerSandboxReady([string]$WindowsRoot) {
  if (@(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -like 'WindowsSandbox*' }).Count) {
    throw 'Another Windows Sandbox is running; close it before starting the canary.'
  }
  if (-not $WindowsRoot -or -not (Test-Path -LiteralPath (Join-Path $WindowsRoot 'System32\WindowsSandbox.exe') -PathType Leaf)) {
    throw 'Windows Sandbox is unavailable; verify the optional feature before starting the canary.'
  }
}

function Get-R3ReviewedCommit([string]$RepoRoot) {
  $git = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $git) { throw 'Git is required to verify the reviewed checkout.' }
  $gitArgs = @('--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-C', $RepoRoot)
  $branch = & $git.Source @gitArgs symbolic-ref --quiet --short HEAD
  if ($LASTEXITCODE -ne 0 -or $branch -cne 'main') { throw 'Use a checkout on local main (not a detached HEAD or a feature branch).' }
  $commit = & $git.Source @gitArgs rev-parse --verify HEAD
  if ($LASTEXITCODE -ne 0 -or $commit -isnot [string] -or $commit -cnotmatch '\A[a-f0-9]{40}\z') { throw 'Cannot resolve the reviewed main commit.' }
  $upstream = & $git.Source @gitArgs rev-parse --verify --quiet refs/remotes/origin/main
  if ($LASTEXITCODE -ne 0 -or $upstream -cne $commit) { throw 'Local main must match the fetched origin/main exactly.' }
  $dirty = @(& $git.Source @gitArgs status --porcelain=v1 --untracked-files=normal --ignore-submodules=none)
  if ($LASTEXITCODE -ne 0 -or $dirty.Count) { throw 'Use a clean checkout, including no untracked changes.' }
  return $commit
}

function Get-R3Sha256([string]$Path) {
  (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-R3NodeRelease([string]$Path) {
  # Read PE metadata without executing the binary we are about to verify.
  $version = (Get-Item -LiteralPath $Path).VersionInfo
  if ($version.FileVersion -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z' -or $version.FileMajorPart -lt 22) {
    throw 'Use a stable official Node.js 22 or newer Windows release.'
  }
  $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($Path))
  try {
    if ($reader.BaseStream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5a4d) { throw 'Node must be a Windows PE executable.' }
    $reader.BaseStream.Position = 0x3c
    $offset = $reader.ReadInt32()
    if ($offset -lt 64 -or $offset -gt ($reader.BaseStream.Length - 6)) { throw 'The Node executable has an invalid PE header.' }
    $reader.BaseStream.Position = $offset
    if ($reader.ReadUInt32() -ne 0x4550) { throw 'The Node executable has an invalid PE signature.' }
    $arch = switch ($reader.ReadUInt16()) {
      0x8664 { 'x64' }
      0xaa64 { 'arm64' }
      0x014c { 'x86' }
      default { throw 'The Node executable architecture is not supported.' }
    }
  } finally { $reader.Dispose() }
  @{ version = $version.FileVersion; archiveEntry = "win-$arch/node.exe" }
}

function Get-R3ReleaseNodePin([string]$Checksums, [string]$ArchiveEntry) {
  $pattern = '\A([a-f0-9]{64})[ \t]+\*?' + [regex]::Escape($ArchiveEntry) + '\z'
  $pins = @(foreach ($line in ($Checksums -split '\r?\n')) {
    if ($line -cmatch $pattern) { $Matches[1] }
  })
  if ($pins.Count -ne 1) { throw 'Official Node.js checksums must contain exactly one digest for this Windows executable.' }
  return $pins[0]
}

function Get-R3VerifiedNodePin([string]$Path, [string]$ExpectedPin) {
  $release = Get-R3NodeRelease $Path
  if (-not $ExpectedPin) {
    $uri = "https://nodejs.org/dist/v$($release.version)/SHASUMS256.txt"
    $previousProtocols = [Net.ServicePointManager]::SecurityProtocol
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $response = Invoke-WebRequest -Uri $uri -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30
      if ($response.StatusCode -ne 200) { throw 'Unexpected checksum response.' }
    } catch {
      throw 'Cannot retrieve the official Node.js checksums over HTTPS. Supply an independently verified -NodeSha256 instead.'
    } finally { [Net.ServicePointManager]::SecurityProtocol = $previousProtocols }
    $ExpectedPin = Get-R3ReleaseNodePin ([string]$response.Content) $release.archiveEntry
  }
  if ($ExpectedPin -cnotmatch '\A[a-f0-9]{64}\z' -or (Get-R3Sha256 $Path) -cne $ExpectedPin) {
    throw 'The Node executable does not match the trusted SHA-256 pin.'
  }
  return $ExpectedPin
}

function Get-R3CanaryHelloPin([string]$HarnessRoot, [string]$ExpectedPin) {
  if (-not $ExpectedPin) {
    $masked = Read-Host 'Enter the separately recorded Windows Hello enrollment fingerprint' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($masked)
    try { $ExpectedPin = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
      $masked.Dispose()
    }
  }
  try { $null = Read-R3HelloEnrollment $HarnessRoot $ExpectedPin }
  catch { throw 'Windows Hello enrollment is missing, invalid, or does not match the recorded fingerprint.' }
  return $ExpectedPin
}

function Format-R3Refusal([string]$Message, [string[]]$PrivateValues) {
  foreach ($value in $PrivateValues) {
    if ($value) { $Message = $Message -ireplace [regex]::Escape($value), '[redacted]' }
  }
  $Message = $Message -replace '[\p{C}\p{Zl}\p{Zp}]', ' '
  $Message = $Message.Trim()
  if (-not $Message) { return 'The harness refused without a diagnostic.' }
  return $Message.Substring(0, [Math]::Min($Message.Length, 1024))
}

function Assert-R3CanaryEvidence([object]$Record, [string]$Path, [hashtable]$Expected) {
  function Test-JsonTrue($value) { $value -is [bool] -and $value }
  $r = $Record
  $probes = $r.guest.probes
  $id = $r.runId
  if ($id -cnotmatch '\A[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\z') { throw 'VOID: invalid evidence run ID. Do not retry.' }
  $json = "$id.json"
  $wsb = "$id.wsb"
  $directory = Split-Path -Parent $Path
  try {
    $manifest = [IO.File]::ReadAllText((Join-Path $directory "$id.manifest.json")) | ConvertFrom-Json
    $sandboxHash = Get-R3Sha256 (Join-Path $directory $wsb)
    $filesMatch = (Split-Path -Leaf $Path) -ceq $json -and $manifest.schemaVersion -eq 1 -and
      $manifest.runId -ceq $id -and @($manifest.files.PSObject.Properties).Count -eq 2 -and
      $manifest.files.$json -ceq (Get-R3Sha256 $Path) -and $manifest.files.$wsb -ceq $sandboxHash -and $r.sandbox.renderedSha256 -ceq $sandboxHash
  } catch { throw 'VOID: evidence manifest or retained Sandbox configuration is missing or invalid. Do not retry.' }
  $code = if ($Expected.network -ceq 'no-network-path-from-guest') {
    'blocked:(?:NetworkUnreachable|HostUnreachable)'
  } else { 'blocked:(?:no-adapter|NetworkUnreachable|HostUnreachable|AddressFamilyNotSupported)' }
  $pattern = "\Atcp4/80=$code; tcp4/443=$code; tcp4/22=$code; tcp4/445=$code; tcp4/3389=$code; tcp6/443=$code; udp-dns=$code; proxy=blocked:not-configured\z"
  $checks = [ordered]@{
    scope = ($r.schemaVersion -eq 7 -and $r.outcome.stopReason -ceq 'none' -and $r.mode -ceq 'real' -and $r.backend -ceq 'windows-sandbox' -and
      $r.label -ceq 'SYNTHETIC' -and $r.r3ExecutionEnabled -is [bool] -and -not $r.r3ExecutionEnabled)
    provenance = ($r.repository.commitSha -ceq $Expected.commit -and $r.repository.dirty -is [bool] -and -not $r.repository.dirty -and
      $r.config.sha256 -ceq $Expected.config -and $r.sandbox.templateSha256 -ceq $Expected.template -and $r.sandbox.runnerSha256 -ceq $Expected.runner)
    manifest = $filesMatch
    hostGate = ($r.localAllowlistHmacSha256 -ceq $Expected.allowlist)
    approval = ($r.approval.kind -ceq 'owner-interactive' -and $r.approval.approver -ceq 'interactive-terminal' -and
      (Test-JsonTrue $r.approval.matched) -and (Test-JsonTrue $r.approval.consumed) -and (Test-JsonTrue $r.approval.authenticated) -and
      $r.approval.userPresence -ceq 'windows-hello' -and $r.approval.helloKeyMode -ceq 'standard' -and $r.approval.helloPublicKeySha256 -ceq $Expected.hello -and
      $r.approval.bindingSha256 -ceq $Expected.binding -and $r.approval.nodeSha256 -ceq $Expected.node -and $r.approval.brokerSha256 -ceq $Expected.broker)
    snapshot = ($r.inputs.approvedSnapshotSha256 -ceq $Expected.snapshot -and $r.inputs.timeoutSeconds -eq $Expected.timeout -and $r.inputs.maxOutputBytes -eq $Expected.outputCap -and
      (Test-JsonTrue $r.snapshot.verifiedBeforeImport) -and $r.snapshot.observedSha256 -ceq $Expected.snapshot -and $r.snapshot.stagedCopySha256 -ceq $Expected.snapshot -and
      (Test-JsonTrue $r.guest.resultImported) -and (Test-JsonTrue $r.guest.hashVerified) -and $r.guest.observedSha256 -ceq $Expected.snapshot)
    probes = ($r.isolation.evidence -ceq 'configured' -and $probes.evidence -ceq 'observed' -and $probes.networkClaim -ceq $Expected.network -and
      $probes.network.attempted -eq 8 -and (Test-JsonTrue $probes.network.blocked) -and $probes.network.detail -cmatch $pattern -and
      (Test-JsonTrue $probes.hostShare.blocked) -and (Test-JsonTrue $probes.credentials.blocked))
    guestClock = ($r.guest.startedAt -and $r.guest.endedAt -and [DateTimeOffset]$r.guest.endedAt -ge [DateTimeOffset]$r.guest.startedAt)
    output = ($r.outcome.exitCode -eq 0 -and $r.output.bytes -eq 64 -and $r.output.truncated -is [bool] -and -not $r.output.truncated)
    cleanup = ((Test-JsonTrue $r.cleanup.guestDisposed) -and (Test-JsonTrue $r.cleanup.descendantsStopped) -and (Test-JsonTrue $r.cleanup.stagingRemoved))
  }
  foreach ($check in $checks.GetEnumerator()) {
    if (-not $check.Value) { throw "VOID: evidence check '$($check.Key)' failed. Do not retry." }
  }
}
