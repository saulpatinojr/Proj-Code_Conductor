#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'R3HelloApproval.psm1') -Scope Local
try {
  $fingerprint = New-R3HelloEnrollment $PSScriptRoot
  "Windows Hello public-key SHA-256: $fingerprint"
} catch {
  $cause = $_.Exception.GetBaseException()
  $detail = 'Windows Hello enrollment failed: {0} (HRESULT 0x{1:X8}): {2}' -f $cause.GetType().FullName, $cause.HResult, $cause.Message
  throw [InvalidOperationException]::new($detail, $_.Exception)
}
