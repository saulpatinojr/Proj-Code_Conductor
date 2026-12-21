#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:CredentialName = 'ArchitectCodeConductor.R3.Hello.NoCache.v1'
$script:PublicKeyFormat = [Security.Cryptography.CngKeyBlobFormat]::new('RSAPUBLICBLOB')

function Resolve-R3HelloEnrollmentPath([string]$HarnessRoot) {
  $homePath = $env:CODE_CONDUCTOR_HOME
  if (-not $homePath) {
    $profilePath = $env:USERPROFILE
    if (-not $profilePath) { $profilePath = [Environment]::GetFolderPath('UserProfile') }
    if (-not $profilePath) { throw 'Cannot resolve the owner home directory.' }
    $homePath = Join-Path $profilePath '.code-conductor'
  }
  $cwd = (Get-Location -PSProvider FileSystem).ProviderPath
  $path = [IO.Path]::GetFullPath([IO.Path]::Combine($cwd, $homePath, 'r3-hello-public-key.blob'))
  $repoPrefix = [IO.Path]::GetFullPath([IO.Path]::Combine($HarnessRoot, '..', '..')).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
  if ($path.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Hello enrollment must be outside the repository.' }
  for ($dir = [IO.FileInfo]::new($path).Directory; $null -ne $dir; $dir = $dir.Parent) {
    try { $item = Get-Item -LiteralPath $dir.FullName -Force }
    catch [Management.Automation.ItemNotFoundException] { continue }
    if ($item -isnot [IO.DirectoryInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'Hello enrollment must not traverse a reparse point.'
    }
  }
  $path
}

function Get-R3HelloPublicKeyFingerprint([byte[]]$PublicKey) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { [BitConverter]::ToString($sha.ComputeHash($PublicKey)).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
}

function Read-R3HelloEnrollment([string]$HarnessRoot, [string]$ExpectedFingerprint) {
  if ($ExpectedFingerprint -cnotmatch '\A[a-f0-9]{64}\z') { throw 'An independently recorded Hello fingerprint is required.' }
  $path = Resolve-R3HelloEnrollmentPath $HarnessRoot
  $file = Get-Item -LiteralPath $path -Force
  if ($file -isnot [IO.FileInfo] -or $file.Length -gt 16KB -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Hello enrollment must be a bounded regular file.'
  }
  $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    if ($stream.Length -lt 1 -or $stream.Length -gt 16KB) { throw 'Invalid Hello enrollment size.' }
    $reader = [IO.BinaryReader]::new($stream)
    try { $bytes = $reader.ReadBytes([int]$stream.Length) } finally { $reader.Dispose() }
  } finally { $stream.Dispose() }
  $fingerprint = Get-R3HelloPublicKeyFingerprint $bytes
  if ($fingerprint -cne $ExpectedFingerprint) { throw 'Hello enrollment does not match the reviewed fingerprint.' }
  $key = [Security.Cryptography.CngKey]::Import($bytes, $script:PublicKeyFormat)
  try {
    if ($key.AlgorithmGroup -ne [Security.Cryptography.CngAlgorithmGroup]::Rsa -or $key.KeySize -lt 2048) {
      throw 'The Hello enrollment must contain an RSA public key of at least 2048 bits.'
    }
  } finally { $key.Dispose() }
  @{ publicKey = $bytes; fingerprint = $fingerprint }
}

function New-R3HelloChallenge([string]$Nonce, [string]$BindingSha256, [long]$ExpiresUnixSeconds) {
  if ($Nonce -cnotmatch '\A[a-f0-9]{64}\z' -or $BindingSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or $ExpiresUnixSeconds -le 0) {
    throw 'Invalid Hello approval challenge.'
  }
  $expiry = $ExpiresUnixSeconds.ToString([Globalization.CultureInfo]::InvariantCulture)
  return ,([Text.Encoding]::ASCII.GetBytes("r3-windows-hello-approval-v1|$Nonce|$BindingSha256|$expiry"))
}

function Test-R3HelloSignature([byte[]]$PublicKey, [byte[]]$Signature, [string]$Nonce, [string]$BindingSha256, [long]$ExpiresUnixSeconds) {
  if (-not $Signature -or $ExpiresUnixSeconds -le [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()) { return $false }
  $challenge = New-R3HelloChallenge $Nonce $BindingSha256 $ExpiresUnixSeconds
  $key = [Security.Cryptography.CngKey]::Import($PublicKey, $script:PublicKeyFormat)
  try {
    $rsa = [Security.Cryptography.RSACng]::new($key)
    try {
      $Signature.Length -eq ($rsa.KeySize / 8) -and
        $rsa.VerifyData($challenge, $Signature, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1) -and
        $ExpiresUnixSeconds -gt [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    } finally { $rsa.Dispose() }
  } finally { $key.Dispose() }
}

function Initialize-R3HelloWinRt {
  if ($PSVersionTable.PSEdition -ne 'Desktop') { throw 'Windows Hello requires Windows PowerShell 5.1.' }
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
}

function Wait-R3HelloOperation([object]$Operation, [type]$ResultType, [int]$TimeoutSeconds) {
  $method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
      $_.GetParameters().Length -eq 2 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' -and
      $_.GetParameters()[1].ParameterType -eq [Threading.CancellationToken]
  } | Select-Object -First 1
  if (-not $method) { throw 'The Windows Runtime task bridge is unavailable.' }
  $cancel = [Threading.CancellationTokenSource]::new()
  try {
    $task = $method.MakeGenericMethod($ResultType).Invoke($null, @($Operation, $cancel.Token))
    if (-not $task.Wait([TimeSpan]::FromSeconds($TimeoutSeconds))) {
      $cancel.Cancel()
      throw 'The Windows Hello operation timed out.'
    }
    $task.GetAwaiter().GetResult()
  } finally { $cancel.Dispose() }
}

function New-R3HelloEnrollment([string]$HarnessRoot) {
  $path = Resolve-R3HelloEnrollmentPath $HarnessRoot
  if (Test-Path -LiteralPath $path) { throw 'Hello enrollment already exists; it will not be overwritten.' }
  $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
  $path = Resolve-R3HelloEnrollmentPath $HarnessRoot
  Initialize-R3HelloWinRt
  $manager = [Windows.Security.Credentials.KeyCredentialManager,Windows.Security.Credentials,ContentType=WindowsRuntime]
  if (-not (Wait-R3HelloOperation ($manager::IsSupportedAsync()) ([bool]) 10)) { throw 'Windows Hello is unavailable.' }
  # Never fall back to an overload without an explicit no-cache policy.
  $cache = [Windows.Security.Credentials.KeyCredentialCacheConfiguration,Windows.Security.Credentials,ContentType=WindowsRuntime]::new(
    [Windows.Security.Credentials.KeyCredentialCacheOption,Windows.Security.Credentials,ContentType=WindowsRuntime]::NoCache, [TimeSpan]::Zero, 0)
  $window = [Windows.UI.WindowId,Windows.UI,ContentType=WindowsRuntime]::new()
  $operation = $manager::RequestCreateAsync($script:CredentialName,
    [Windows.Security.Credentials.KeyCredentialCreationOption,Windows.Security.Credentials,ContentType=WindowsRuntime]::FailIfExists,
    'RSA', 'Enroll the Architect Code Conductor R3 synthetic approval key', $cache, $window,
    [Windows.Security.Credentials.ChallengeResponseKind,Windows.Security.Credentials,ContentType=WindowsRuntime]::VirtualizationBasedSecurityEnclave, $null)
  $result = Wait-R3HelloOperation $operation ([Windows.Security.Credentials.KeyCredentialRetrievalResult,Windows.Security.Credentials,ContentType=WindowsRuntime]) 120
  if ($result.Status -ne 'Success') { throw "Windows Hello enrollment did not succeed: $($result.Status)." }
  $buffer = $result.Credential.RetrievePublicKey([Windows.Security.Cryptography.Core.CryptographicPublicKeyBlobType,Windows.Security.Cryptography.Core,ContentType=WindowsRuntime]::BCryptPublicKey)
  $bytes = $null
  [Windows.Security.Cryptography.CryptographicBuffer,Windows.Security.Cryptography,ContentType=WindowsRuntime]::CopyToByteArray($buffer, [ref]$bytes)
  $fingerprint = Get-R3HelloPublicKeyFingerprint $bytes
  if (-not $bytes -or $bytes.Length -gt 16KB) { throw 'Windows Hello returned an invalid public key.' }
  $path = Resolve-R3HelloEnrollmentPath $HarnessRoot
  $stream = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
  (Read-R3HelloEnrollment $HarnessRoot $fingerprint).fingerprint
}

function Invoke-R3HelloSignature([byte[]]$Challenge, [long]$ExpiresUnixSeconds) {
  Initialize-R3HelloWinRt
  $manager = [Windows.Security.Credentials.KeyCredentialManager,Windows.Security.Credentials,ContentType=WindowsRuntime]
  $opened = Wait-R3HelloOperation ($manager::OpenAsync($script:CredentialName)) ([Windows.Security.Credentials.KeyCredentialRetrievalResult,Windows.Security.Credentials,ContentType=WindowsRuntime]) 10
  if ($opened.Status -ne 'Success') { throw 'The enrolled Windows Hello key could not be opened.' }
  $remaining = $ExpiresUnixSeconds - [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  if ($remaining -le 0) { throw 'The Windows Hello challenge expired.' }
  $buffer = [Windows.Security.Cryptography.CryptographicBuffer,Windows.Security.Cryptography,ContentType=WindowsRuntime]::CreateFromByteArray($Challenge)
  $operation = $opened.Credential.RequestSignAsync($buffer)
  $result = Wait-R3HelloOperation $operation ([Windows.Security.Credentials.KeyCredentialOperationResult,Windows.Security.Credentials,ContentType=WindowsRuntime]) $remaining
  if ($result.Status -ne 'Success') { return $null }
  $bytes = $null
  [Windows.Security.Cryptography.CryptographicBuffer,Windows.Security.Cryptography,ContentType=WindowsRuntime]::CopyToByteArray($result.Result, [ref]$bytes)
  return ,$bytes
}

Export-ModuleMember -Function Read-R3HelloEnrollment, New-R3HelloEnrollment, New-R3HelloChallenge, Invoke-R3HelloSignature, Test-R3HelloSignature
