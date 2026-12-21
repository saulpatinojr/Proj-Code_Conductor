#Requires -Version 5.1
[CmdletBinding()]
param([switch]$RemoveOrphanedKey)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'R3HelloApproval.psm1') -Scope Local
try {
  if ($RemoveOrphanedKey) {
    Remove-R3HelloOrphanedKey $PSScriptRoot
    'Orphaned Windows Hello key recovery completed. Run enrollment separately to create a new key.'
  } else {
    $fingerprint = New-R3HelloEnrollment $PSScriptRoot
    "Windows Hello public-key SHA-256: $fingerprint"
  }
} catch {
  $cause = $_.Exception.GetBaseException()
  $action = if ($RemoveOrphanedKey) { 'orphaned key recovery' } else { 'enrollment' }
  $detail = 'Windows Hello {0} failed: {1} (HRESULT 0x{2:X8}): {3}' -f $action, $cause.GetType().FullName, $cause.HResult, $cause.Message
  throw [InvalidOperationException]::new($detail, $_.Exception)
}
