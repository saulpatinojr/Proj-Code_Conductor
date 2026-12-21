#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:CredentialName = 'ArchitectCodeConductor.R3.Hello.Standard.v1'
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
  $operationTypeName = if ($ResultType) { 'IAsyncOperation`1' } else { 'IAsyncAction' }
  $method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -eq ($null -ne $ResultType) -and
      $_.GetParameters().Length -eq 2 -and $_.GetParameters()[0].ParameterType.Name -eq $operationTypeName -and
      $_.GetParameters()[1].ParameterType -eq [Threading.CancellationToken]
  } | Select-Object -First 1
  if (-not $method) { throw 'The Windows Runtime task bridge is unavailable.' }
  if ($ResultType) { $method = $method.MakeGenericMethod($ResultType) }
  $cancel = [Threading.CancellationTokenSource]::new()
  try {
    $task = $method.Invoke($null, @($Operation, $cancel.Token))
    if (-not $task.Wait([TimeSpan]::FromSeconds($TimeoutSeconds))) {
      $cancel.Cancel()
      throw 'The Windows Hello operation timed out.'
    }
    if ($ResultType) { $task.GetAwaiter().GetResult() }
  } finally { $cancel.Dispose() }
}

# Keep WinRT buffers opaque to the PowerShell 5.1 binder. Reflection marshals the IBuffer arguments.
function ConvertFrom-R3HelloBuffer([object]$Buffer, [type]$CryptographicBufferType) {
  $encode = $CryptographicBufferType.GetMethod('EncodeToBase64String')
  return ,([Convert]::FromBase64String($encode.Invoke($null, [object[]]@(,$Buffer))))
}

function Start-R3HelloSignOperation([object]$Credential, [byte[]]$Challenge, [type]$CryptographicBufferType, [type]$CredentialType) {
  $decode = $CryptographicBufferType.GetMethod('DecodeFromBase64String')
  $buffer = $decode.Invoke($null, [object[]]@([Convert]::ToBase64String($Challenge)))
  $sign = $CredentialType.GetMethod('RequestSignAsync', [type[]]@($decode.ReturnType))
  return ,($sign.Invoke($Credential, [object[]]@(,$buffer)))
}

function Invoke-R3HelloKeyDeletion {
  Initialize-R3HelloWinRt
  $manager = [Windows.Security.Credentials.KeyCredentialManager,Windows.Security.Credentials,ContentType=WindowsRuntime]
  Wait-R3HelloOperation ($manager::DeleteAsync($script:CredentialName)) $null 10
}

function Remove-R3HelloOrphanedKey([string]$HarnessRoot) {
  $path = Resolve-R3HelloEnrollmentPath $HarnessRoot
  try { $null = Get-Item -LiteralPath $path -Force -ErrorAction Stop }
  catch [Management.Automation.ItemNotFoundException] {
    Invoke-R3HelloKeyDeletion
    return
  }
  throw 'The Hello public-key blob path exists; the credential will not be deleted.'
}

function New-R3HelloEnrollment([string]$HarnessRoot) {
  $path = Resolve-R3HelloEnrollmentPath $HarnessRoot
  if (Test-Path -LiteralPath $path) { throw 'Hello enrollment already exists; it will not be overwritten.' }
  $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
  $path = Resolve-R3HelloEnrollmentPath $HarnessRoot
  Initialize-R3HelloWinRt
  $manager = [Windows.Security.Credentials.KeyCredentialManager,Windows.Security.Credentials,ContentType=WindowsRuntime]
  if (-not (Wait-R3HelloOperation ($manager::IsSupportedAsync()) ([bool]) 10)) { throw 'Windows Hello is unavailable.' }
  # The extended overload can fail with E_NOINTERFACE in Windows PowerShell 5.1.
  $operation = $manager::RequestCreateAsync($script:CredentialName,
    [Windows.Security.Credentials.KeyCredentialCreationOption,Windows.Security.Credentials,ContentType=WindowsRuntime]::FailIfExists)
  $result = Wait-R3HelloOperation $operation ([Windows.Security.Credentials.KeyCredentialRetrievalResult,Windows.Security.Credentials,ContentType=WindowsRuntime]) 120
  if ($result.Status -ne 'Success') { throw "Windows Hello enrollment did not succeed: $($result.Status)." }
  $buffer = $result.Credential.RetrievePublicKey([Windows.Security.Cryptography.Core.CryptographicPublicKeyBlobType,Windows.Security.Cryptography.Core,ContentType=WindowsRuntime]::BCryptPublicKey)
  $bytes = ConvertFrom-R3HelloBuffer $buffer ([Windows.Security.Cryptography.CryptographicBuffer,Windows.Security.Cryptography,ContentType=WindowsRuntime])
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
  $bufferType = [Windows.Security.Cryptography.CryptographicBuffer,Windows.Security.Cryptography,ContentType=WindowsRuntime]
  $credentialType = [Windows.Security.Credentials.KeyCredential,Windows.Security.Credentials,ContentType=WindowsRuntime]
  $operation = Start-R3HelloSignOperation $opened.Credential $Challenge $bufferType $credentialType
  $result = Wait-R3HelloOperation $operation ([Windows.Security.Credentials.KeyCredentialOperationResult,Windows.Security.Credentials,ContentType=WindowsRuntime]) $remaining
  if ($result.Status -ne 'Success') { return $null }
  ConvertFrom-R3HelloBuffer $result.Result $bufferType
}

Export-ModuleMember -Function Read-R3HelloEnrollment, New-R3HelloEnrollment, New-R3HelloChallenge, Invoke-R3HelloSignature, Test-R3HelloSignature, Remove-R3HelloOrphanedKey
