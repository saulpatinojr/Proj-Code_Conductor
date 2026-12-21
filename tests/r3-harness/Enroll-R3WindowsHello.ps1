#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'R3HelloApproval.psm1') -Scope Local
try {
  $fingerprint = New-R3HelloEnrollment $PSScriptRoot
  "Windows Hello public-key SHA-256: $fingerprint"
} catch {
  throw 'Windows Hello enrollment failed. Confirm the OS supports no-cache Hello enrollment and that no prior R3 enrollment exists. No fallback is allowed.'
}
