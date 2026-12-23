#Requires -Version 5.1
<#
.SYNOPSIS
  Tier 1 tests for the R3 synthetic harness. -DryRun and real-mode refusal paths only: no
  Windows Sandbox, no Hyper-V, no network, no secrets. Each case runs a copy of the harness in a temporary
  directory with its own config and state. Exit code 0 means every case passed.

  Dependency-free (no Pester) so the same file runs on Windows PowerShell 5.1 and PowerShell 7.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Source = $PSScriptRoot
. (Join-Path $Source 'R3CanaryPreflight.ps1')
. (Join-Path $Source 'R3RunOwner.ps1')
. (Join-Path $Source 'R3OfflineToolchain.ps1')
$Schema = [IO.File]::ReadAllText((Join-Path $Source 'r3-evidence.schema.json')) | ConvertFrom-Json
$script:Failures = New-Object System.Collections.Generic.List[string]
$script:Passed = 0
$script:Temps = New-Object System.Collections.Generic.List[string]

function Assert([bool]$Condition, [string]$Message) { if (-not $Condition) { throw "Assertion failed: $Message" } }

# Minimal draft-07 subset validator: type, required, properties, additionalProperties:false,
# const, enum, pattern, minimum, maxLength and local $ref. Enough for r3-evidence.schema.json.
function Test-SchemaNode([object]$Value, [object]$Node, [string]$Path) {
  $errors = @()
  if ($Node.PSObject.Properties['$ref']) {
    $name = ([string]$Node.'$ref') -replace '^#/definitions/', ''
    return Test-SchemaNode $Value $Schema.definitions.$name $Path
  }
  if ($Node.PSObject.Properties['const']) {
    $c = $Node.const
    $ok = if ($null -eq $c) { $null -eq $Value } elseif ($c -is [bool]) { ($Value -is [bool]) -and ($Value -eq $c) } else { ($null -ne $Value) -and -not ($Value -is [bool]) -and ($Value -ceq $c) }
    if (-not $ok) { $errors += "$Path must equal $c" }
  }
  if ($Node.PSObject.Properties['enum'] -and -not (@($Node.enum | Where-Object { ($null -eq $_ -and $null -eq $Value) -or ($null -ne $_ -and $null -ne $Value -and $_ -ceq $Value) }).Count)) { $errors += "$Path is not an allowed value ($Value)" }
  $isObject = $Value -is [Management.Automation.PSCustomObject]
  if ($Node.PSObject.Properties['type']) {
    $types = @($Node.type)
    # PowerShell 7 turns ISO-8601 strings into [DateTime] while parsing JSON; they are JSON strings.
    $actual = if ($null -eq $Value) { 'null' } elseif ($Value -is [bool]) { 'boolean' } elseif ($Value -is [int] -or $Value -is [long]) { 'integer' } elseif ($Value -is [string] -or $Value -is [DateTime]) { 'string' } elseif ($Value -is [array]) { 'array' } elseif ($isObject) { 'object' } else { 'other' }
    if ($types -notcontains $actual -and -not ($actual -eq 'integer' -and $types -contains 'number')) { $errors += "$Path has type $actual, expected $($types -join '|')" }
  }
  if ($Value -is [string]) {
    if ($Node.PSObject.Properties['pattern'] -and $Value -cnotmatch $Node.pattern) { $errors += "$Path does not match $($Node.pattern)" }
    if ($Node.PSObject.Properties['maxLength'] -and $Value.Length -gt $Node.maxLength) { $errors += "$Path is too long" }
  }
  if (($Value -is [int] -or $Value -is [long]) -and $Node.PSObject.Properties['minimum'] -and $Value -lt $Node.minimum) { $errors += "$Path is below $($Node.minimum)" }
  if ($isObject) {
    $required = if ($Node.PSObject.Properties['required']) { @($Node.required) } else { @() }
    foreach ($key in $required) { if (-not $Value.PSObject.Properties[$key]) { $errors += "$Path.$key is required" } }
    $declared = if ($Node.PSObject.Properties['properties']) { $Node.properties } else { $null }
    foreach ($property in $Value.PSObject.Properties) {
      if ($declared -and $declared.PSObject.Properties[$property.Name]) { $errors += Test-SchemaNode $property.Value $declared.($property.Name) "$Path.$($property.Name)" }
      elseif ($Node.PSObject.Properties['additionalProperties'] -and $Node.additionalProperties -eq $false) { $errors += "$Path.$($property.Name) is not allowed" }
    }
  }
  return $errors
}

function Assert-Evidence([string]$Path) {
  Assert (Test-Path -LiteralPath $Path) "evidence file exists at $Path"
  $text = [IO.File]::ReadAllText($Path)
  $record = $text | ConvertFrom-Json
  $errors = @(Test-SchemaNode $record $Schema '$')
  Assert ($errors.Count -eq 0) ("evidence matches the schema: " + ($errors -join '; '))
  $testJson = Get-Command Test-Json -ErrorAction SilentlyContinue
  if ($testJson -and $testJson.Parameters.ContainsKey('Schema')) { Assert (Test-Json -Json $text -Schema ([IO.File]::ReadAllText((Join-Path $Source 'r3-evidence.schema.json'))) -ErrorAction SilentlyContinue) 'Test-Json accepts the evidence' }
  Assert ($record.label -ceq 'SYNTHETIC') 'evidence is labelled SYNTHETIC'
  Assert ($record.r3ExecutionEnabled -eq $false) 'evidence never claims R3 execution is enabled'
  if ($record.mode -eq 'dry-run') {
    Assert ($record.isolation.evidence -ne 'observed' -and $record.isolation.evidence -ne 'configured' -and $record.guest.probes.evidence -ne 'observed') 'dry-run never reports observed or configured isolation'
    Assert ($null -eq $record.approval.helloKeyMode) 'dry-run never reports a Hello key mode'
    Assert ($null -eq $record.guest.probes.networkClaim) 'dry-run never reports a live network claim'
  }
  return $record
}

function New-Harness([scriptblock]$EditConfig, [switch]$NoConfig) {
  $repo = Join-Path ([IO.Path]::GetTempPath()) ('r3h-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
  $root = Join-Path $repo 'tests/r3-harness'
  $null = New-Item -ItemType Directory -Path $root -Force
  $script:Temps.Add($repo)
  Copy-Item (Join-Path $Source 'Invoke-R3SyntheticTest.ps1'), (Join-Path $Source 'Test-R3GuestIsolation.ps1'), (Join-Path $Source 'R3GuestRunner.ps1'), (Join-Path $Source 'r3-sandbox.wsb.template'), (Join-Path $Source 'R3CanaryPreflight.ps1') $root
  if (-not $NoConfig) {
    $config = [IO.File]::ReadAllText((Join-Path $Source 'r3-harness.config.json')) | ConvertFrom-Json
    if ($EditConfig) { & $EditConfig $config }
    [IO.File]::WriteAllText((Join-Path $root 'r3-harness.config.json'), ($config | ConvertTo-Json -Depth 6))
  }
  foreach ($dir in 'state/snapshots', 'state/approvals') { $null = New-Item -ItemType Directory -Force -Path (Join-Path $root $dir) }
  return $root
}

function New-Snapshot([string]$Root, [hashtable]$Canary, [string]$NameAs) {
  $content = Join-Path $Root ('content-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $content
  [IO.File]::WriteAllText((Join-Path $content 'canary.json'), ($Canary | ConvertTo-Json))
  [IO.File]::WriteAllText((Join-Path $content 'readme.txt'), "inert synthetic snapshot`n")
  $zip = Join-Path $Root ('snapshot-' + [guid]::NewGuid().ToString('N') + '.zip')
  Compress-Archive -Path (Join-Path $content '*') -DestinationPath $zip
  $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
  $name = if ($NameAs) { $NameAs } else { $hash }
  Move-Item -LiteralPath $zip -Destination (Join-Path $Root "state/snapshots/$name.zip")
  return $hash
}

function New-Approval([string]$Root, [string]$Hash, [int]$ExpiresInSeconds = 600) {
  $id = [guid]::NewGuid().ToString()
  $record = [ordered]@{ approvalId = $id; approvedSnapshotSha256 = $Hash; label = 'SYNTHETIC'; expiresAt = (Get-Date).ToUniversalTime().AddSeconds($ExpiresInSeconds).ToString('o') }
  [IO.File]::WriteAllText((Join-Path $Root "state/approvals/$id.json"), ($record | ConvertTo-Json))
  return $id
}

function Invoke-Harness([string]$Root, [string]$Hash, [string]$Id, [int]$Timeout = 30, [int]$MaxOutput = 65536, [switch]$Real) {
  $arguments = @{ ApprovedSnapshotSha256 = $Hash; ApprovalId = $Id; TimeoutSeconds = $Timeout; MaxOutputBytes = $MaxOutput }
  if (-not $Real) { $arguments.DryRun = $true }
  $result = & (Join-Path $Root 'Invoke-R3SyntheticTest.ps1') @arguments
  $record = Assert-Evidence $result.evidencePath
  Assert ($record.outcome.status -eq $result.status) 'returned status matches the evidence'
  Assert ($record.cleanup.stagingRemoved -and $record.cleanup.guestDisposed -and $record.cleanup.descendantsStopped) 'guest and staging were cleaned up'
  return $record
}

$OkCanary = @{ kind = 'synthetic-canary'; emitBytes = 64; sleepMilliseconds = 0; exitCode = 0 }

function Test-Case([string]$Name, [scriptblock]$Body, [switch]$WindowsOnly) {
  if ($WindowsOnly -and $PSVersionTable.PSEdition -ne 'Desktop' -and -not $IsWindows) {
    Write-Host "SKIP  $Name (requires Windows CNG)"
    return
  }

  try { & $Body; $script:Passed += 1; Write-Host "PASS  $Name" }
  catch { $script:Failures.Add("$Name :: $($_.Exception.Message)"); Write-Host "FAIL  $Name :: $($_.Exception.Message)" }
}

function Assert-ThrowsLike([scriptblock]$Action, [string]$MessagePattern) {
  $message = ''
  try { $null = & $Action } catch { $message = $_.Exception.Message }
  Assert ($message -like $MessagePattern) "expected refusal matching '$MessagePattern'; got '$message'"
}

function Test-SandboxProcessCount([bool]$HasProcess) {
  $tokens = $null; $parseErrors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Invoke-R3SyntheticTest.ps1'), [ref]$tokens, [ref]$parseErrors)
  Assert ($parseErrors.Count -eq 0) 'the harness parses'
  # Load only the process helper, cleanup function and pre-launch guard; never run the harness entry point.
  foreach ($name in 'Get-SandboxProcesses', 'Stop-Guest') {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
    Assert ($null -ne $definition) "found $name in the harness"
    . ([scriptblock]::Create($definition.Extent.Text))
  }
  $launch = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-SandboxGuest' }, $false)
  Assert ($null -ne $launch) 'found the sandbox launch function'
  $guard = $launch.Body.Find({
    param($node)
    $node -is [Management.Automation.Language.IfStatementAst] -and $null -ne $node.Clauses[0].Item1.Find({
      param($condition)
      $condition -is [Management.Automation.Language.CommandAst] -and $condition.GetCommandName() -eq 'Get-SandboxProcesses'
    }, $false)
  }, $false)
  Assert ($null -ne $guard) 'found the existing-sandbox guard'

  $fixture = @{ refusal = $null; polls = 0 }
  $mockProcess = [pscustomobject]@{ ProcessName = 'WindowsSandboxMock'; Killed = $false }
  $mockProcess | Add-Member -MemberType ScriptMethod -Name Kill -Value { $this.Killed = $true }
  function Get-Process { if ($HasProcess -and $fixture.polls -eq 0) { $mockProcess } }
  function Start-Sleep { param([int]$Milliseconds) $fixture.polls++ }
  function Stop-Run { param($Status, $Reason, $Message) $fixture.refusal = "$Status/$Reason" }

  & ([scriptblock]::Create($guard.Extent.Text))
  if ($HasProcess) { Assert ($fixture.refusal -eq 'refused/backend') 'one existing sandbox is refused' }
  else { Assert ($null -eq $fixture.refusal) 'no sandbox means no refusal' }

  $guest = @{ sandbox = $true; process = $null; vmName = $null; outputStream = $null }
  $evidence = @{ cleanup = @{ guestDisposed = $false; descendantsStopped = $false } }
  Stop-Guest
  Assert ($mockProcess.Killed -eq $HasProcess -and $fixture.polls -eq [int]$HasProcess) 'cleanup kills and waits only for the mocked process'
  Assert ($evidence.cleanup.guestDisposed -and $evidence.cleanup.descendantsStopped -and -not $guest.sandbox) 'cleanup confirms the process list is empty'
}

function Test-StagingCleanup([int]$LockedAttempts) {
  $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Invoke-R3SyntheticTest.ps1'), [ref]$null, [ref]$null)
  foreach ($name in 'Limit-Text', 'Remove-Staging') {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
    . ([scriptblock]::Create($definition.Extent.Text))
  }
  $fixture = @{ exists = $true; attempts = 0; delays = @() }
  $evidence = @{ cleanup = @{ stagingRemoved = $false }; outcome = @{ message = ('x' * 1024) } }
  $originalMessage = $evidence.outcome.message
  function Test-Path { [CmdletBinding()]param([string]$LiteralPath) $fixture.exists }
  function Remove-Item {
    [CmdletBinding()]param([string]$LiteralPath, [switch]$Recurse, [switch]$Force)
    $fixture.attempts++
    if ($fixture.attempts -le $LockedAttempts) { Write-Error -Exception ([IO.IOException]::new("In use: $LiteralPath")); return }
    $fixture.exists = $false
  }
  function Start-Sleep { param([int]$Milliseconds) $fixture.delays += $Milliseconds }

  Remove-Staging 'private-staging-path'
  if ($LockedAttempts -lt 10) {
    Assert ($evidence.cleanup.stagingRemoved -and -not $fixture.exists -and $fixture.attempts -eq ($LockedAttempts + 1)) 'transient lock is retried and removal is confirmed'
    Assert ($fixture.delays.Count -eq $LockedAttempts -and $evidence.outcome.message -ceq $originalMessage) 'success stops retries and preserves the outcome'
  } else {
    Assert (-not $evidence.cleanup.stagingRemoved -and $fixture.exists -and $fixture.attempts -eq 10) 'persistent lock leaves staging and stops at ten attempts'
    Assert ($fixture.delays.Count -eq 9 -and ($fixture.delays | Measure-Object -Sum).Sum -le 15000) 'backoff is bounded and does not sleep after the last attempt'
    Assert ($evidence.outcome.message.Length -le 1024 -and $evidence.outcome.message -like '*cleanup failed after 10 attempts: IOException.' -and
      $evidence.outcome.message -notlike '*private-staging-path*') 'evidence preserves the exception type without the path'
  }
}

# Loads only the owner-approval functions from the harness and runs $Body in that scope. A stub
# counts launches; no guest, sandbox or VM is ever started. $fixture.answer stands in for the
# owner at the broker's interactive terminal (tests only); -RealBroker keeps the shipped broker
# call, which this non-interactive test process can never approve.
function Invoke-GrantScenario([scriptblock]$Body, [switch]$RealBroker) {
  Import-Module (Join-Path $Source 'R3HelloApproval.psm1') -Scope Local
  $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Invoke-R3SyntheticTest.ps1'), [ref]$null, [ref]$null)
  foreach ($name in 'Get-Prop', 'Get-Sha256Bytes', 'Get-Sha256File', 'Get-Now', 'Limit-Text', 'New-GrantBinding', 'Get-BindingSha256', 'Get-ApprovalBroker', 'Get-BrokerResponseMac', 'Invoke-OwnerApprovalBroker', 'Read-BrokerResponse', 'Initialize-OwnerApprovalLedger', 'Assert-OwnerApprovalPreflight', 'Test-OwnerApprovalResponse', 'Get-HelloApprovalDeadline', 'Format-HelloApprovalFailure', 'Use-OwnerApproval') {
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
    Assert ($null -ne $definition) "found $name in the harness"
    . ([scriptblock]::Create($definition.Extent.Text))
  }
  foreach ($variable in '$GrantOperation', '$MaxBrokerOutputBytes', '$ApprovalPattern', '$Sha256Pattern') {
    $assignment = $ast.Find({ param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq $variable }, $false)
    Assert ($null -ne $assignment) "found $variable"
    . ([scriptblock]::Create($assignment.Extent.Text))
  }
  $HarnessRoot = $Source
  $config = Get-Content -Raw (Join-Path $Source 'r3-harness.config.json') | ConvertFrom-Json
  $evidence = @{ approval = @{ matched = $false; consumed = $false; authenticated = $false; userPresence = $null; helloKeyMode = $null; helloPublicKeySha256 = $null; bindingSha256 = $null; approver = $null; grantId = $null } }
  $fixture = @{ launches = 0; refusal = $null; brokerCalls = 0; answer = $null; available = $true; unsigned = $false; forge = $false; replay = $false; previousEnvelope = $null; helloMode = 'valid'; helloCalls = 0; previousSignature = $null; helloPromptAnswer = 'YES' }
  function Read-Host { return $fixture.helloPromptAnswer }
  $softwareKey = $null
  if ($PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows) {
    $softwareKey = [Security.Cryptography.RSACng]::new(2048)
    $publicBlob = $softwareKey.Key.Export([Security.Cryptography.CngKeyBlobFormat]::new('RSAPUBLICBLOB'))
  } else {
    # Existing broker-flow tests also run on hosts without Windows CNG.
    $publicBlob = [byte[]](1)
    function Test-R3HelloSignature { return $true }
  }
  function Read-R3HelloEnrollment {
    if ($fixture.helloMode -eq 'missing') { throw 'Fixture enrollment unavailable.' }
    @{ publicKey = $publicBlob; fingerprint = Get-Sha256Bytes $publicBlob }
  }
  function Invoke-R3HelloSignature([byte[]]$Challenge, [long]$ExpiresUnixSeconds) {
    $fixture.helloCalls++
    if (-not $softwareKey) { return ,([byte[]](1)) }
    if ($fixture.helloMode -eq 'cancelled') { return $null }
    if ($fixture.helloMode -eq 'replay') { return ,$fixture.previousSignature }
    $hash = [Security.Cryptography.HashAlgorithmName]::SHA256
    $padding = [Security.Cryptography.RSASignaturePadding]::Pkcs1
    if ($fixture.helloMode -eq 'wrong-key') {
      $other = [Security.Cryptography.RSACng]::new(2048)
      try { return ,($other.SignData($Challenge, $hash, $padding)) } finally { $other.Dispose() }
    }
    $signature = $softwareKey.SignData($Challenge, $hash, $padding)
    if ($fixture.helloMode -eq 'forged') { $signature[0] = $signature[0] -bxor 1 }
    $fixture.previousSignature = $signature
    return ,$signature
  }
  $ledger = Join-Path ([IO.Path]::GetTempPath()) ('r3a-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
  $null = New-Item -ItemType Directory -Path $ledger
  $script:Temps.Add($ledger)
  function Stop-Run { param($Status, $Reason, $Message) $fixture.refusal = "$Status/$Reason $Message"; throw 'R3HarnessStop' }
  if (-not $RealBroker) {
    function Get-ApprovalBroker { if ($fixture.available) { @{ node = 'node'; cli = 'stub' } } else { $null } }
    function Invoke-OwnerApprovalBroker {
      param($Broker, $Id, $Binding, $Key, $Nonce)
      $fixture.brokerCalls++
      $answer = & $fixture.answer $Id $Binding
      if ($fixture.replay) { return @{ exitCode = 0; stdout = $fixture.previousEnvelope } }
      if ($answer.stdout -and -not $fixture.unsigned) {
        $mac = Get-BrokerResponseMac $Key $Nonce $answer.stdout
        if ($fixture.forge) { $mac = '0' * 64 }
        $answer.stdout = @{ payload = $answer.stdout; mac = $mac } | ConvertTo-Json -Compress
        $fixture.previousEnvelope = $answer.stdout
      }
      $answer
    }
  } else {
    # The shipped broker and arguments, with piped (never a terminal) stdin so the result does not
    # depend on whether this suite itself was started from an interactive console.
    function Invoke-OwnerApprovalBroker {
      param($Broker, $Id, $Binding, $Key, $Nonce)
      $fixture.brokerCalls++
      $previousHome = $env:CODE_CONDUCTOR_HOME
      $previousKey = $env:R3_BROKER_KEY
      $previousNonce = $env:R3_BROKER_NONCE
      $env:CODE_CONDUCTOR_HOME = Join-Path $ledger 'conductor-home'
      try {
        $env:R3_BROKER_KEY = [BitConverter]::ToString($Key).Replace('-', '').ToLowerInvariant()
        $env:R3_BROKER_NONCE = $Nonce
        $out = '' | & $Broker.node $Broker.cli '--request-id' $Id '--snapshot' $Binding.snapshotSha256 '--operation' $Binding.operation '--timeout' ([string]$Binding.timeoutSeconds) '--max-output' ([string]$Binding.maxOutputBytes) '--runner-profile' $Binding.runnerProfileSha256 2>$null
        $code = $LASTEXITCODE
      } finally {
        $env:CODE_CONDUCTOR_HOME = $previousHome
        $env:R3_BROKER_KEY = $previousKey
        $env:R3_BROKER_NONCE = $previousNonce
      }
      @{ exitCode = $code; stdout = (@($out) -join "`n") }
    }
  }
  function Invoke-Launch([string]$Id, [object]$Binding) {
    $fixture.refusal = $null
    try { Use-OwnerApproval $ledger $Id $Binding; $fixture.launches++ }
    catch { if ($_.Exception.Message -ne 'R3HarnessStop') { throw } }
  }
  # What the broker prints after the owner typed the confirmation code (simulated, tests only).
  function New-OwnerAnswer([string]$Id, [object]$Binding, [hashtable]$Change = @{}, [int]$ExpiresInSeconds = 300) {
    $response = [ordered]@{
      kind = 'r3-owner-approval'; version = 1; approved = $true; consumed = $true; requestId = $Id
      bindingSha256 = (Get-BindingSha256 $Binding); binding = [ordered]@{}; approver = 'interactive-terminal'
      approvalId = [guid]::NewGuid().ToString(); expiresAt = (Get-Date).ToUniversalTime().AddSeconds($ExpiresInSeconds).ToString('o')
    }
    foreach ($key in $Binding.Keys) { $response.binding[$key] = $Binding[$key] }
    foreach ($key in $Change.Keys) { if ($response.binding.Contains($key)) { $response.binding[$key] = $Change[$key] } else { $response[$key] = $Change[$key] } }
    @{ exitCode = 0; stdout = ($response | ConvertTo-Json -Depth 4 -Compress) }
  }
  try { . $Body } finally { if ($softwareKey) { $softwareKey.Dispose() } }
}

try {
  Test-Case 'host observation distinguishes unavailable polling from a recorded handshake' {
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Invoke-R3SyntheticTest.ps1'), [ref]$null, [ref]$null)
    $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Complete-HostNetworkObservation' }, $false)
    . ([scriptblock]::Create($definition.Extent.Text))
    $evidence = @{ hostNetwork = @{ evidence = 'not-run'; samples = 0; outboundSeen = $null } }
    $fixture = @{ samples = @(); disposed = 0 }
    function Receive-Job { [CmdletBinding()]param($Job) $fixture.samples }
    function Remove-Job { [CmdletBinding()]param($Job, [switch]$Force) $fixture.disposed++ }
    Complete-HostNetworkObservation 'empty-job'
    Assert ($evidence.hostNetwork.evidence -ceq 'not-run' -and
      $null -eq $evidence.hostNetwork.outboundSeen) 'no successful sample is not interpreted as no egress'
    $fixture.samples = @($false, $true)
    Complete-HostNetworkObservation 'sampled-job'
    Assert ($evidence.hostNetwork.evidence -ceq 'host-observed' -and
      $evidence.hostNetwork.samples -eq 2 -and $evidence.hostNetwork.outboundSeen -and $fixture.disposed -eq 2) 'a sampled handshake is reported'
  }

  Test-Case 'guest network probe aggregates bounded TCP, DNS, and proxy checks without real egress' {
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'R3GuestRunner.ps1'), [ref]$null, [ref]$null)
    foreach ($name in 'New-Probe', 'Get-LiveNetworkProbe', 'Get-NetworkOutcome', 'Convert-NetworkError') {
      $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
      . ([scriptblock]::Create($definition.Extent.Text))
    }
    $fixture = @{ tcp = @(); dns = 0; dnsTarget = $null; proxy = $false; adapter = $true; tcpTask = $null; udpTask = $null }
    function Test-LiveNetworkAdapter { $fixture.adapter }
    function Get-TcpOutcome {
      param($Address, $Port)
      $fixture.tcp += "$($Address.AddressFamily):$Port"
      if ($fixture.tcpTask -and $Port -eq 80) { Get-NetworkOutcome { $fixture.tcpTask } }
      else { 'blocked:NetworkUnreachable' }
    }
    function Get-UdpDnsOutcome {
      param($Address)
      $fixture.dns++
      $fixture.dnsTarget = $Address.ToString()
      if ($fixture.udpTask) { Get-NetworkOutcome { $fixture.udpTask } -Udp }
      else { 'blocked:HostUnreachable' }
    }
    function Get-ChildItem { param($Path) if ($fixture.proxy) { [pscustomobject]@{ Name = 'HTTPS_PROXY'; Value = 'mock' } } }
    $ipv4 = [Net.IPAddress]::Parse('192.0.2.1'); $ipv6 = [Net.IPAddress]::Parse('2001:db8::1')
    $probe = Get-LiveNetworkProbe $ipv4 $ipv6
    Assert ($probe.blocked -and $probe.attempted -eq 8 -and $fixture.dns -eq 1 -and
      ($fixture.tcp -join ',') -ceq 'InterNetwork:80,InterNetwork:443,InterNetwork:22,InterNetwork:445,InterNetwork:3389,InterNetworkV6:443') 'all expected probes are folded into the network result'
    $fixture.proxy = $true
    Assert (-not (Get-LiveNetworkProbe $ipv4 $ipv6).blocked) 'proxy presence fails the network group'
    $fixture.proxy = $false
    foreach ($case in @(
      @{ field = 'tcpTask'; code = [Net.Sockets.SocketError]::ConnectionRefused; detail = 'tcp4/80=reached:ConnectionRefused' },
      @{ field = 'udpTask'; code = [Net.Sockets.SocketError]::ConnectionReset; detail = 'udp-dns=reached:ConnectionReset' },
      @{ field = 'tcpTask'; code = [Net.Sockets.SocketError]::TimedOut; detail = 'tcp4/80=inconclusive:timeout' },
      @{ field = 'tcpTask'; code = [Net.Sockets.SocketError]::AccessDenied; detail = 'tcp4/80=inconclusive:AccessDenied' }
    )) {
      $source = [Threading.Tasks.TaskCompletionSource[bool]]::new()
      $source.SetException([Net.Sockets.SocketException]::new([int]$case.code))
      $fixture[$case.field] = $source.Task
      $probe = Get-LiveNetworkProbe $ipv4 $ipv6
      Assert (-not $probe.blocked -and $probe.detail.Contains($case.detail)) $case.detail
      $fixture[$case.field] = $null
    }
    $late = [pscustomobject]@{ IsCompleted = $true }
    $late | Add-Member ScriptMethod Wait { $false }
    $late | Add-Member ScriptMethod GetAwaiter { [Threading.Tasks.Task]::FromResult($true).GetAwaiter() }
    $fixture.tcpTask = $late
    $probe = Get-LiveNetworkProbe $ipv4 $ipv6
    Assert (-not $probe.blocked -and $probe.detail.Contains('tcp4/80=reached:completed')) 'connect completing at the wait boundary was reached'
    $fixture.adapter = $false
    $probe = Get-LiveNetworkProbe $ipv4 $ipv6
    Assert ($probe.blocked -and $probe.detail.Contains('tcp4/80=blocked:no-adapter')) 'no active non-loopback adapter is affirmative evidence'
    $probe = Get-LiveNetworkProbe $ipv4 $ipv6 -NoPeer
    Assert (-not $probe.blocked -and $probe.detail.Contains('tcp4/80=reached:completed')) 'no-peer mode cannot skip socket probes when the adapter is absent'
    $fixture.tcpTask = $null
    $probe = Get-LiveNetworkProbe $ipv4 $ipv6 -NoPeer
    Assert ($probe.blocked -and $probe.attempted -eq 8 -and $fixture.dnsTarget -ceq '192.0.2.1') 'only explicit no-route results pass and no-peer DNS also uses a documentation address'
    foreach ($code in 'TimedOut', 'AddressFamilyNotSupported', 'ConnectionRefused') {
      $task = [Threading.Tasks.TaskCompletionSource[bool]]::new()
      $task.SetException([Net.Sockets.SocketException]::new([int][Net.Sockets.SocketError]$code))
      $fixture.tcpTask = $task.Task
      Assert (-not (Get-LiveNetworkProbe $ipv4 $ipv6 -NoPeer).blocked) "no-peer mode rejects $code"
    }
  }

  Test-Case 'guest host-share probe treats only expected denials as blocked and voids on unexpected errors' {
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'R3GuestRunner.ps1'), [ref]$null, [ref]$null)
    foreach ($name in 'New-Probe', 'Get-ShareOutcome', 'Convert-ShareError', 'Get-HostShareProbe') {
      $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
      . ([scriptblock]::Create($definition.Extent.Text))
    }
    $local = 'access-denied', 'write-protected'
    $remote = 'access-denied', 'bad-netpath', 'bad-net-name', 'no-network', 'network-unreachable'
    foreach ($case in @(
      @{ error = [UnauthorizedAccessException]::new('fixture'); expected = $local; outcome = 'blocked:access-denied' },
      @{ error = [IO.IOException]::new('fixture', -2147024877); expected = $local; outcome = 'blocked:write-protected' },
      @{ error = [IO.IOException]::new('fixture', -2147024843); expected = $remote; outcome = 'blocked:bad-netpath' },
      @{ error = [IO.IOException]::new('fixture', -2147024877); expected = $remote; outcome = 'inconclusive:write-protected' },
      @{ error = [IO.IOException]::new('fixture', -2147024864); expected = $remote; outcome = 'inconclusive:IOException' },
      @{ error = [IO.DirectoryNotFoundException]::new('fixture'); expected = $remote; outcome = 'inconclusive:DirectoryNotFoundException' },
      @{ error = [IO.PathTooLongException]::new('fixture'); expected = $local; outcome = 'inconclusive:PathTooLongException' },
      @{ error = [Security.SecurityException]::new('fixture'); expected = $local; outcome = 'inconclusive:SecurityException' }
    )) {
      $thrown = $case.error
      $outcome = Get-ShareOutcome { throw $thrown } $case.expected
      Assert ($outcome -ceq $case.outcome) "$($thrown.GetType().Name) is $($case.outcome), got $outcome"
    }
    Assert ((Get-ShareOutcome { 'fixture' } $local) -ceq 'reached:completed') 'a successful attempt is reached'
    $locked = Join-Path ([IO.Path]::GetTempPath()) ('r3-share-' + [guid]::NewGuid().ToString('N'))
    $handle = [IO.File]::Open($locked, 'CreateNew', 'ReadWrite', 'None')
    try { $outcome = Get-ShareOutcome { [IO.File]::WriteAllText($locked, 'probe') } $local }
    finally { $handle.Dispose(); Remove-Item -LiteralPath $locked }
    Assert ($outcome -ceq 'inconclusive:IOException') "a .NET method failure is unwrapped and an unexpected I/O error is inconclusive, got $outcome"

    $InputRoot = Join-Path ([IO.Path]::GetTempPath()) ('r3-share-in-' + [guid]::NewGuid().ToString('N'))
    $fixture = @{ outcomes = @{}; calls = @(); mapped = @() }
    function Get-ShareOutcome { param($Attempt, $Expected) $fixture.calls += ($Expected -join ','); $fixture.outcomes[$fixture.calls.Count] }
    function Get-PSDrive { param($PSProvider) $fixture.mapped }
    $fixture.outcomes = @{ 1 = 'blocked:write-protected'; 2 = 'blocked:bad-netpath'; 3 = 'blocked:bad-net-name' }
    $probe = Get-HostShareProbe 'fixturehost'
    Assert ($probe.blocked -and $probe.attempted -eq 4 -and $probe.detail -ceq 'input-write=blocked:write-protected; admin-share=blocked:bad-netpath; tsclient=blocked:bad-net-name; mapped-drives=blocked:none' -and
      $fixture.calls[0] -ceq ($local -join ',') -and $fixture.calls[1] -ceq ($remote -join ',')) 'expected denials on every attempt are blocked'
    $fixture.calls = @(); $fixture.outcomes = @{ 1 = 'blocked:access-denied'; 2 = 'inconclusive:DirectoryNotFoundException' }
    $probe = Get-HostShareProbe ''
    Assert (-not $probe.blocked -and $probe.attempted -eq 3 -and $probe.detail.Contains('tsclient=inconclusive:DirectoryNotFoundException') -and -not $probe.detail.Contains('admin-share')) 'one inconclusive attempt is never blocked'
    $fixture.calls = @(); $fixture.outcomes = @{ 1 = 'blocked:access-denied'; 2 = 'blocked:bad-netpath' }; $fixture.mapped = @([pscustomobject]@{ DisplayRoot = '\\fixture\share' })
    Assert (-not (Get-HostShareProbe '').blocked) 'a mapped network drive is reached'
    function Get-PSDrive { throw 'fixture' }
    $probe = Get-HostShareProbe ''
    Assert (-not $probe.blocked -and $probe.detail.Contains('mapped-drives=inconclusive:unexpected-error')) 'a drive enumeration failure is inconclusive'
  }

  Test-Case 'the canary refuses dirty, stale or non-main checkouts' {
    $repo = Split-Path -Parent (Split-Path -Parent (New-Harness -NoConfig))
    & git -C $repo init --quiet --initial-branch=main
    Assert ($LASTEXITCODE -eq 0) 'fixture repository initialized'
    & git -C $repo add --all
    & git -C $repo -c user.name=Fixture -c user.email=fixture@example.invalid commit --quiet -m fixture
    Assert ($LASTEXITCODE -eq 0) 'fixture commit made'
    $headCommit = & git -C $repo rev-parse HEAD
    Assert-ThrowsLike { Get-R3ReviewedCommit $repo } '*must match the fetched origin/main*'
    & git -C $repo update-ref refs/remotes/origin/main $headCommit
    Assert ((Get-R3ReviewedCommit $repo) -ceq $headCommit) 'clean matching main returns its own commit'
    $dirty = Join-Path $repo 'untracked.txt'
    [IO.File]::WriteAllText($dirty, 'fixture')
    Assert-ThrowsLike { Get-R3ReviewedCommit $repo } '*clean checkout*'
    Remove-Item -LiteralPath $dirty
    & git -C $repo symbolic-ref HEAD refs/heads/not-main
    Assert-ThrowsLike { Get-R3ReviewedCommit $repo } '*local main*'
  }

  Test-Case 'owner preflight refuses an existing Sandbox and rejects partial or mapped peer settings' {
    function Get-Process { [CmdletBinding()]param() [pscustomobject]@{ ProcessName = 'WindowsSandboxClient' } }
    Assert-ThrowsLike { Assert-R3OwnerSandboxReady 'unused' } '*Another Windows Sandbox*'
    $targets = Get-R3NetworkTargets '' ''
    Assert ($targets.claim -ceq 'no-network-path-from-guest' -and $targets.ipv4 -ceq '192.0.2.1' -and $targets.ipv6 -ceq '2001:db8::1') 'both unset selects the no-peer targets'
    Assert-ThrowsLike { Get-R3NetworkTargets '192.0.2.1' '' } '*Set both*'
    Assert-ThrowsLike { Get-R3NetworkTargets '192.0.2.1' '::ffff:192.0.2.1' } '*Set both*'
    Assert ((Get-R3NetworkTargets '192.0.2.1' '2001:db8::1').claim -ceq 'known-reachable-peer-test') 'both explicit addresses preserve peer testing'
  }

  Test-Case 'Node preflight requires the exact architecture pin and never substitutes the local digest' {
    function Get-R3NodeRelease { param($Path) @{ version = '22.0.0'; archiveEntry = 'win-arm64/node.exe' } }
    function Get-R3Sha256 { param($Path) 'a' * 64 }
    $fixture = @{ contents = "$('b' * 64)  win-x64/node.exe`r`n$('a' * 64)  win-arm64/node.exe"; fetches = 0 }
    function Invoke-WebRequest {
      param($Uri, [switch]$UseBasicParsing, $MaximumRedirection, $TimeoutSec)
      Assert ($Uri -ceq 'https://nodejs.org/dist/v22.0.0/SHASUMS256.txt' -and $MaximumRedirection -eq 0) 'expected HTTPS release file without redirects'
      $fixture.fetches++
      @{ StatusCode = 200; Content = $fixture.contents }
    }
    Assert ((Get-R3VerifiedNodePin 'synthetic-node.exe' '') -ceq ('a' * 64)) 'uses the exact Windows architecture entry'
    $fixture.contents += "`n$('a' * 64)  win-arm64/node.exe"
    Assert-ThrowsLike { Get-R3VerifiedNodePin 'synthetic-node.exe' '' } '*exactly one digest*'
    Assert-ThrowsLike { Get-R3VerifiedNodePin 'synthetic-node.exe' ('b' * 64) } '*does not match the trusted*'
    Assert ((Get-R3VerifiedNodePin 'synthetic-node.exe' ('a' * 64)) -ceq ('a' * 64) -and $fixture.fetches -eq 2) 'supplied pin bypasses downloads but not verification'
  }

  Test-Case 'Hello fingerprint preflight prompts only for a missing pin and sanitizes refusal text' {
    $fixture = @{ prompts = 0; pin = 'a' * 64 }
    function Read-Host {
      param($Prompt, [switch]$AsSecureString)
      Assert $AsSecureString 'fingerprint entry is masked'
      $fixture.prompts++
      ConvertTo-SecureString $fixture.pin -AsPlainText -Force
    }
    function Read-R3HelloEnrollment {
      param($HarnessRoot, $ExpectedFingerprint)
      if ($ExpectedFingerprint -cne $fixture.pin) { throw 'Fixture mismatch' }
    }
    Assert ((Get-R3CanaryHelloPin 'unused' '') -ceq $fixture.pin -and $fixture.prompts -eq 1) 'unset pin prompts once'
    Assert-ThrowsLike { Get-R3CanaryHelloPin 'unused' ('b' * 64) } '*does not match the recorded fingerprint*'
    Assert ($fixture.prompts -eq 1) 'configured invalid pin fails without fallback'
    Assert ((Format-R3Refusal "Refused`n$($fixture.pin)" @($fixture.pin)) -ceq 'Refused [redacted]') 'one-line refusal redacts the fingerprint'
  }

  Test-Case 'owner evidence verification rejects an inconclusive no-peer code and modified manifest files' {
    $root = New-Harness -NoConfig
    $id = [guid]::NewGuid().ToString()
    $json = Join-Path $root "$id.json"
    $wsb = Join-Path $root "$id.wsb"
    $manifest = Join-Path $root "$id.manifest.json"
    [IO.File]::WriteAllText($wsb, 'inert fixture, not a Sandbox config')
    $pin = 'a' * 64
    $mode = 'no-network-path-from-guest'
    $time = [DateTimeOffset]::UtcNow.ToString('o')
    $record = @{
      runId = $id; schemaVersion = 7; mode = 'real'; backend = 'windows-sandbox'; label = 'SYNTHETIC'; r3ExecutionEnabled = $false
      repository = @{ commitSha = ('b' * 40); dirty = $false }; config = @{ sha256 = $pin }
      sandbox = @{ templateSha256 = $pin; runnerSha256 = $pin; renderedSha256 = Get-R3Sha256 $wsb }
      localAllowlistHmacSha256 = $pin; inputs = @{ approvedSnapshotSha256 = $pin; timeoutSeconds = 120; maxOutputBytes = 65536 }
      approval = @{
        kind = 'owner-interactive'; approver = 'interactive-terminal'; matched = $true; consumed = $true; authenticated = $true
        userPresence = 'windows-hello'; helloKeyMode = 'standard'; helloPublicKeySha256 = $pin; bindingSha256 = $pin; nodeSha256 = $pin; brokerSha256 = $pin
      }
      snapshot = @{ verifiedBeforeImport = $true; observedSha256 = $pin; stagedCopySha256 = $pin }
      guest = @{
        resultImported = $true; hashVerified = $true; observedSha256 = $pin; startedAt = $time; endedAt = $time
        probes = @{ evidence = 'observed'; networkClaim = $mode; network = @{ attempted = 8; blocked = $true }; hostShare = @{ blocked = $true }; credentials = @{ blocked = $true } }
      }
      isolation = @{ evidence = 'configured' }; outcome = @{ stopReason = 'none'; exitCode = 0 }
      output = @{ bytes = 64; truncated = $false }; cleanup = @{ guestDisposed = $true; descendantsStopped = $true; stagingRemoved = $true }
    }
    $expected = @{
      commit = ('b' * 40); config = $pin; template = $pin; runner = $pin; allowlist = $pin; binding = $pin; node = $pin; broker = $pin
      hello = $pin; snapshot = $pin; timeout = 120; outputCap = 65536; network = $mode
    }
    function Write-FixtureEvidence {
      [IO.File]::WriteAllText($json, ($record | ConvertTo-Json -Depth 8))
      $files = @{ "$id.json" = Get-R3Sha256 $json; "$id.wsb" = Get-R3Sha256 $wsb }
      [IO.File]::WriteAllText($manifest, (@{ schemaVersion = 1; runId = $id; files = $files } | ConvertTo-Json -Depth 4))
    }
    $codes = foreach ($key in 'tcp4/80', 'tcp4/443', 'tcp4/22', 'tcp4/445', 'tcp4/3389', 'tcp6/443', 'udp-dns') {
      "$key=blocked:NetworkUnreachable"
    }
    $network = $record.guest.probes.network
    $network.detail = ($codes + 'proxy=blocked:not-configured') -join '; '
    Write-FixtureEvidence
    Assert-R3CanaryEvidence (ConvertFrom-Json ([IO.File]::ReadAllText($json))) $json $expected
    [IO.File]::AppendAllText($wsb, ' modified')
    Assert-ThrowsLike { Assert-R3CanaryEvidence (ConvertFrom-Json ([IO.File]::ReadAllText($json))) $json $expected } "*check 'manifest' failed*"
    [IO.File]::WriteAllText($wsb, 'inert fixture, not a Sandbox config')
    $network.detail = $network.detail.Replace('tcp6/443=blocked:NetworkUnreachable', 'tcp6/443=inconclusive:timeout')
    Write-FixtureEvidence
    Assert-ThrowsLike { Assert-R3CanaryEvidence (ConvertFrom-Json ([IO.File]::ReadAllText($json))) $json $expected } "*check 'probes' failed*"
  }

  Test-Case 'owner approval: a self-issued file, matching hash or approval id alone launches nothing' {
    Invoke-GrantScenario {
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $id = [guid]::NewGuid().ToString()
      # Self-issued records in the ledger: an old-style protected grant and a plain record with a matching hash.
      [IO.File]::WriteAllText((Join-Path $ledger "$id.json"), (@{ kind = 'r3-protected-grant'; version = 1; approvalId = $id; binding = $binding; bindingSha256 = (Get-BindingSha256 $binding); approvedSnapshotSha256 = ('1' * 64); label = 'SYNTHETIC'; expiresAt = (Get-Date).ToUniversalTime().AddMinutes(10).ToString('o') } | ConvertTo-Json -Depth 4))
      $fixture.answer = { param($Id, $Binding) @{ exitCode = 3; stdout = '{"kind":"r3-owner-approval","version":1,"approved":false,"consumed":false,"blocker":"no interactive approver was available"}' } }
      Invoke-Launch $id $binding
      Assert ($fixture.launches -eq 0 -and $fixture.refusal -like '*owner did not approve*no interactive approver*') "file plus non-interactive broker refused ($($fixture.refusal))"
      Assert ($fixture.helloCalls -eq 0) 'typed broker denial cannot reach the Hello signer'
      $id2 = [guid]::NewGuid().ToString()
      $fixture.answer = { param($Id, $Binding) $a = New-OwnerAnswer $Id $Binding; $a.exitCode = 3; $a }
      Invoke-Launch $id2 $binding
      Assert ($fixture.launches -eq 0 -and $fixture.refusal -like '*gave no approval*') 'an approval-shaped answer without a zero broker exit is not approval'
      $id3 = [guid]::NewGuid().ToString()
      $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding @{ approver = 'file' } }
      Invoke-Launch $id3 $binding
      Assert ($fixture.launches -eq 0 -and $fixture.refusal -like '*interactive terminal*') 'an approval not given at an interactive terminal is refused'
      $fixture.available = $false
      $id4 = [guid]::NewGuid().ToString()
      Invoke-Launch $id4 $binding
      Assert ($fixture.launches -eq 0 -and $fixture.refusal -like '*broker*not available*' -and $fixture.brokerCalls -eq 3) 'no broker means no approval'
    }
  }

  Test-Case 'owner approval: the shipped broker cannot approve from a non-interactive process' {
    Invoke-GrantScenario -RealBroker {
      $config = Get-Content -Raw (Join-Path $Source 'r3-harness.config.json') | ConvertFrom-Json
      $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Invoke-R3SyntheticTest.ps1'), [ref]$null, [ref]$null)
      . ([scriptblock]::Create($ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-RunnerProfileSha256' }, $false).Extent.Text))
      $binding = New-GrantBinding ('1' * 64) 120 65536 (Get-RunnerProfileSha256 'windows-sandbox' $config.realMode)
      $id = [guid]::NewGuid().ToString()
      $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
      $previousPin = $env:R3_CANARY_NODE_SHA256
      try {
        # Test fixture only: this check proves the non-interactive refusal, not release provenance.
        if ($node) { $env:R3_CANARY_NODE_SHA256 = Get-Sha256File $node.Source }
        $available = [bool](Get-ApprovalBroker)
        Invoke-Launch $id $binding
      } finally { $env:R3_CANARY_NODE_SHA256 = $previousPin }
      if ($available) {
        Assert ($fixture.launches -eq 0 -and $fixture.refusal -like '*owner did not approve*no interactive approver*') "real broker refused without a terminal ($($fixture.refusal))"
      } else {
        Assert ($fixture.launches -eq 0 -and $fixture.refusal -like '*broker*not available*') "no built broker refused ($($fixture.refusal))"
        Write-Host '    (broker bundle not built: the real broker path was not exercised)'
      }
    }
  }

  Test-Case 'owner approval: unsigned, forged and replayed authentication never launches' {
    Invoke-GrantScenario {
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding }
      foreach ($variant in 'unsigned', 'forge') {
        $fixture[$variant] = $true
        Invoke-Launch ([guid]::NewGuid().ToString()) $binding
        Assert ($fixture.launches -eq 0 -and -not $evidence.approval.authenticated -and
          $fixture.refusal -like '*no authenticated answer*') "$variant response refused"
        $fixture[$variant] = $false
      }
      $fixture.answer = { param($Id, $Binding) $a = New-OwnerAnswer $Id $Binding; $a.exitCode = 3; $a }
      Invoke-Launch ([guid]::NewGuid().ToString()) $binding
      Assert ($fixture.refusal -like '*gave no approval*') 'first response authenticated but did not grant approval'
      $fixture.replay = $true
      Invoke-Launch ([guid]::NewGuid().ToString()) $binding
      Assert ($fixture.launches -eq 0 -and -not $evidence.approval.authenticated -and
        $fixture.refusal -like '*no authenticated answer*') 'prior authenticated envelope refused under new challenge'
    }
  }

  Test-Case 'Hello approval requires an enrolled key and rejects cancelled, forged, wrong-key and replayed signatures' {
    Invoke-GrantScenario {
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding }
      foreach ($mode in 'missing', 'cancelled', 'forged', 'wrong-key') {
        $fixture.helloMode = $mode
        $before = $fixture.brokerCalls
        Invoke-Launch ([guid]::NewGuid().ToString()) $binding
        Assert ($fixture.refusal -like 'refused/approval*Windows Hello*' -and -not $evidence.approval.authenticated -and
          $null -eq $evidence.approval.userPresence -and $fixture.launches -eq 0) "$mode cannot launch"
        if ($mode -eq 'missing') { Assert ($fixture.brokerCalls -eq $before) 'missing enrollment stops before the broker' }
      }
      $fixture.helloMode = 'valid'
      $fixture.helloPromptAnswer = ''
      Invoke-Launch ([guid]::NewGuid().ToString()) $binding
      Assert ($fixture.launches -eq 0 -and $fixture.refusal -like 'refused/approval*fresh Windows Hello prompt*' -and
        -not $evidence.approval.authenticated -and $null -eq $evidence.approval.helloKeyMode) 'a valid signature cannot launch if the owner did not see the prompt'
      $fixture.helloPromptAnswer = 'YES'
      Invoke-Launch ([guid]::NewGuid().ToString()) $binding
      Assert ($fixture.launches -eq 1 -and $evidence.approval.authenticated -and $evidence.approval.userPresence -ceq 'windows-hello' -and
        $evidence.approval.helloKeyMode -ceq 'standard' -and
        $evidence.approval.helloPublicKeySha256 -ceq (Get-Sha256Bytes $publicBlob)) 'verified approval records the standard key mode'
      $fixture.helloMode = 'replay'
      Invoke-Launch ([guid]::NewGuid().ToString()) $binding
      Assert ($fixture.launches -eq 1 -and $fixture.refusal -like 'refused/approval*signature verification*') 'a signed answer is not reusable with a new run nonce'
    }
  } -WindowsOnly

  foreach ($faultStep in 'expiry parse', 'challenge', 'sign', 'verify', 'confirm') {
    Test-Case "Hello $faultStep exception refuses and records only safe diagnostics" {
      Invoke-GrantScenario {
        $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
        $id = [guid]::NewGuid().ToString()
        $privateDetail = " token=$id`r`n" + $ledger + ('x' * 2048)
        $errorMessage = if ($faultStep -eq 'sign') { "The Windows Hello operation timed out.$privateDetail" } else { $privateDetail }
        function Throw-HelloFixtureFailure([string]$Step) {
          if ($faultStep -eq $Step) {
            throw [InvalidOperationException]::new('Fixture wrapper', [TimeoutException]::new($errorMessage))
          }
        }
        function Get-HelloApprovalDeadline { Throw-HelloFixtureFailure 'expiry parse'; [DateTimeOffset]::UtcNow.AddMinutes(2).ToUnixTimeSeconds() }
        function New-R3HelloChallenge { Throw-HelloFixtureFailure 'challenge'; return ,([byte[]](1)) }
        function Invoke-R3HelloSignature { Throw-HelloFixtureFailure 'sign'; return ,([byte[]](2)) }
        function Test-R3HelloSignature { Throw-HelloFixtureFailure 'verify'; return $true }
        function Read-Host { Throw-HelloFixtureFailure 'confirm'; return 'YES' }
        $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding }

        Invoke-Launch $id $binding
        $record = Get-Content -Raw (Join-Path $ledger "$id.owner-approval.json") | ConvertFrom-Json
        $safeMessage = if ($faultStep -eq 'sign') { 'The Windows Hello operation timed out. [remainder redacted]' } else { '[message redacted]' }
        $expected = "Windows Hello approval failed at ${faultStep}: System.TimeoutException (HRESULT 0x80131505): $safeMessage No fallback is allowed."
        Assert ($record.reason -ceq $expected) 'ledger records only bounded, safe diagnostic text'
        Assert ($fixture.refusal -ceq "refused/approval $expected Nothing was launched.") 'evidence refusal receives the same diagnostic'
        Assert ($record.response.approved -and $record.response.consumed -and -not $record.accepted -and
          -not $evidence.approval.authenticated -and $fixture.launches -eq 0) 'authenticated broker approval alone cannot launch'
      }
    }
  }

  Test-Case 'Hello verification rejects an expired signed challenge' {
    Import-Module (Join-Path $Source 'R3HelloApproval.psm1') -Scope Local
    $key = [Security.Cryptography.RSACng]::new(2048)
    try {
      $nonce = 'a' * 64; $binding = 'b' * 64
      $expiry = [DateTimeOffset]::UtcNow.AddSeconds(-1).ToUnixTimeSeconds()
      $challenge = New-R3HelloChallenge $nonce $binding $expiry
      $signature = $key.SignData($challenge, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
      $publicKey = $key.Key.Export([Security.Cryptography.CngKeyBlobFormat]::new('RSAPUBLICBLOB'))
      Assert (-not (Test-R3HelloSignature $publicKey $signature $nonce $binding $expiry)) 'a correctly signed but expired challenge fails'
    } finally { $key.Dispose() }
  } -WindowsOnly

  Test-Case 'Hello uses only the standard WinRT creation overload' {
    $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'R3HelloApproval.psm1'), [ref]$null, [ref]$parseErrors)
    Assert ($parseErrors.Count -eq 0) 'the Hello module parses without invoking WinRT'
    $create = @($ast.FindAll({
      param($node)
      $node -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $node.Member.Value -ceq 'RequestCreateAsync'
    }, $true))
    Assert ($create.Count -eq 1 -and $create[0].Arguments.Count -eq 2 -and
      $create[0].Arguments[1].Member.Value -ceq 'FailIfExists') 'enrollment calls only the two-argument overload without overwriting a key'
  }

  Test-Case 'Hello buffer reflection preserves bytes and calls the typed one-argument signer' {
    Add-Type -TypeDefinition @'
namespace R3HelloFixture {
  public interface IBuffer { byte[] Bytes { get; } }
  public sealed class Buffer : IBuffer {
    public Buffer(byte[] bytes) { Bytes = bytes; }
    public byte[] Bytes { get; private set; }
  }
  public static class Codec {
    public static IBuffer DecodeFromBase64String(string input) { return new Buffer(System.Convert.FromBase64String(input)); }
    public static string EncodeToBase64String(IBuffer input) { return System.Convert.ToBase64String(input.Bytes); }
  }
  public sealed class Credential {
    public IBuffer RequestSignAsync(IBuffer input) { return input; }
    public IBuffer RequestSignAsync(IBuffer input, bool other) { throw new System.InvalidOperationException(); }
  }
}
'@
    $module = Import-Module (Join-Path $Source 'R3HelloApproval.psm1') -Scope Local -PassThru
    $actual = & $module {
      $challenge = [byte[]]@(0, 255, 128, 37)
      $operation = Start-R3HelloSignOperation ([R3HelloFixture.Credential]::new()) $challenge ([R3HelloFixture.Codec]) ([R3HelloFixture.Credential])
      ConvertFrom-R3HelloBuffer $operation ([R3HelloFixture.Codec])
    }
    Assert ($actual -is [byte[]] -and [Convert]::ToBase64String($actual) -ceq 'AP+AJQ==') 'opaque buffer arguments round-trip as one byte array'
  }

  Test-Case 'Hello enrollment surfaces the exception type, HRESULT, and message' {
    $root = New-Harness -NoConfig
    Copy-Item -LiteralPath (Join-Path $Source 'Enroll-R3WindowsHello.ps1') -Destination $root
    [IO.File]::WriteAllText((Join-Path $root 'R3HelloApproval.psm1'), @'
function New-R3HelloEnrollment {
  throw [InvalidOperationException]::new('Mock call wrapper.', [InvalidCastException]::new('Mock WinRT interface failure.'))
}
Export-ModuleMember -Function New-R3HelloEnrollment
'@)
    $failure = $null
    try { $null = & (Join-Path $root 'Enroll-R3WindowsHello.ps1') } catch { $failure = $_.Exception.Message }
    Assert ($failure -like '*System.InvalidCastException (HRESULT 0x80004002): Mock WinRT interface failure.*') 'the entry point reports the underlying failure without calling Hello'
  }

  Test-Case 'Explicit Hello orphan recovery deletes only when the blob path is absent' {
    $root = New-Harness -NoConfig
    Copy-Item -LiteralPath (Join-Path $Source 'Enroll-R3WindowsHello.ps1'), (Join-Path $Source 'R3HelloApproval.psm1') -Destination $root
    Add-Content -LiteralPath (Join-Path $root 'R3HelloApproval.psm1') -Value @'

function Invoke-R3HelloKeyDeletion {
  [IO.File]::AppendAllText((Join-Path $env:CODE_CONDUCTOR_HOME 'mock-delete'), 'delete')
}
function New-R3HelloEnrollment { throw 'Mock enrollment must not be called during recovery.' }
'@
    $previousHome = $env:CODE_CONDUCTOR_HOME
    $homeDir = Join-Path ([IO.Path]::GetTempPath()) ('r3-hello-recovery-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $homeDir
    $script:Temps.Add($homeDir)
    $env:CODE_CONDUCTOR_HOME = $homeDir
    try {
      $entryPoint = Join-Path $root 'Enroll-R3WindowsHello.ps1'
      $blob = Join-Path $homeDir 'r3-hello-public-key.blob'
      $marker = Join-Path $homeDir 'mock-delete'
      [IO.File]::WriteAllText($blob, 'synthetic public-key placeholder')
      $failure = $null
      try { $null = & $entryPoint -RemoveOrphanedKey } catch { $failure = $_.Exception.Message }
      Assert ($failure -like '*blob path exists*will not be deleted*' -and -not (Test-Path -LiteralPath $marker)) 'an existing blob blocks deletion'
      Remove-Item -LiteralPath $blob
      $null = & $entryPoint -RemoveOrphanedKey
      Assert ((Get-Content -LiteralPath $marker -Raw) -ceq 'delete' -and -not (Test-Path -LiteralPath $blob)) 'absence allows one deletion without reenrollment'
    } finally { $env:CODE_CONDUCTOR_HOME = $previousHome }
  }

  Test-Case 'Hello enrollment loads only a bounded public key matching the reviewed fingerprint' {
    Import-Module (Join-Path $Source 'R3HelloApproval.psm1') -Scope Local
    $previousHome = $env:CODE_CONDUCTOR_HOME
    $homeDir = Join-Path ([IO.Path]::GetTempPath()) ('r3-hello-enrollment-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $homeDir
    $script:Temps.Add($homeDir)
    $env:CODE_CONDUCTOR_HOME = $homeDir
    $key = [Security.Cryptography.RSACng]::new(2048)
    try {
      $blob = $key.Key.Export([Security.Cryptography.CngKeyBlobFormat]::new('RSAPUBLICBLOB'))
      $sha = [Security.Cryptography.SHA256]::Create()
      try { $pin = [BitConverter]::ToString($sha.ComputeHash($blob)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
      $path = Join-Path $homeDir 'r3-hello-public-key.blob'
      $missingRefused = $false
      try { $null = Read-R3HelloEnrollment $Source $pin } catch [Management.Automation.ItemNotFoundException] { $missingRefused = $true }
      Assert $missingRefused 'missing public key is refused'
      [IO.File]::WriteAllBytes($path, $blob)
      Assert ((Read-R3HelloEnrollment $Source $pin).fingerprint -ceq $pin) 'the reviewed public key is accepted'
      foreach ($case in 'wrong-pin', 'oversized') {
        $checkPin = $pin
        if ($case -eq 'wrong-pin') { $checkPin = '0' * 64 }
        else { [IO.File]::WriteAllBytes($path, [byte[]]::new((16KB + 1))) }
        $refused = $false
        try { $null = Read-R3HelloEnrollment $Source $checkPin } catch { $refused = $true }
        Assert $refused "$case enrollment is refused"
      }
    } finally { $key.Dispose(); $env:CODE_CONDUCTOR_HOME = $previousHome }
  } -WindowsOnly

  Test-Case 'owner approval: wrong Node or broker pin refuses before reservation' {
    Invoke-GrantScenario -RealBroker {
      function Get-Command { [CmdletBinding()]param($Name, $CommandType) @{ Source = (Join-Path $ledger 'node.exe') } }
      function Test-Path { param($LiteralPath, $PathType) $PathType -eq 'Leaf' }
      function Get-Sha256File { param($Path) if ($Path -like '*node.exe') { '1' * 64 } else { '2' * 64 } }
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $previousPin = $env:R3_CANARY_NODE_SHA256
      try {
        $env:R3_CANARY_NODE_SHA256 = '3' * 64
        Invoke-Launch ([guid]::NewGuid().ToString()) $binding
        Assert ($fixture.refusal -like 'refused/approval*owner-reviewed SHA-256 pin*') 'Node pin mismatch'
        $env:R3_CANARY_NODE_SHA256 = '1' * 64
        Invoke-Launch ([guid]::NewGuid().ToString()) $binding
        Assert ($fixture.refusal -like 'refused/approval*tracked SHA-256 pin*') 'broker bundle pin mismatch'
        Assert ($fixture.brokerCalls -eq 0 -and $fixture.launches -eq 0 -and
          -not $evidence.approval.authenticated -and @(Get-ChildItem -LiteralPath $ledger).Count -eq 0) 'neither mismatch reserves an id or calls the broker'
      } finally { $env:R3_CANARY_NODE_SHA256 = $previousPin }
    }
  }

  Test-Case 'owner approval: any binding mismatch (snapshot, operation, limits, profile, digest, request) launches nothing' {
    Invoke-GrantScenario {
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $variants = @(
        @{ snapshotSha256 = ('3' * 64) }, @{ operation = 'r3-other-operation' }, @{ timeoutSeconds = 121 }, @{ maxOutputBytes = 65537 },
        @{ runnerProfileSha256 = ('4' * 64) }, @{ bindingSha256 = ('5' * 64) }, @{ requestId = [guid]::NewGuid().ToString() }
      )
      foreach ($variant in $variants) {
        $id = [guid]::NewGuid().ToString()
        $script:variant = $variant
        $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding $script:variant }
        Invoke-Launch $id $binding
        $field = @($variant.Keys)[0]
        Assert ($fixture.launches -eq 0 -and $fixture.refusal -like 'refused/approval*') "$field mismatch refused ($($fixture.refusal))"
        Assert ((Get-Content -Raw (Join-Path $ledger "$id.owner-approval.json") | ConvertFrom-Json).accepted -eq $false) "$field refusal recorded and spends the id"
      }
      Assert (-not $evidence.approval.consumed) 'no mismatched approval was used'
    }
  }

  Test-Case 'owner approval: an expired approval launches nothing' {
    Invoke-GrantScenario {
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding -ExpiresInSeconds -1 }
      Invoke-Launch ([guid]::NewGuid().ToString()) $binding
      Assert ($fixture.launches -eq 0 -and $fixture.refusal -like '*expired*') "expired approval refused ($($fixture.refusal))"
    }
  }

  Test-Case 'owner approval: approves once, then a reused approval id launches nothing and asks no one' {
    Invoke-GrantScenario {
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $id = [guid]::NewGuid().ToString()
      $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding }
      Invoke-Launch $id $binding
      $record = Get-Content -Raw (Join-Path $ledger "$id.owner-approval.json") | ConvertFrom-Json
      Assert ($fixture.launches -eq 1 -and $evidence.approval.consumed -and $evidence.approval.authenticated -and $evidence.approval.approver -eq 'interactive-terminal' -and $evidence.approval.grantId -match '^[a-f0-9-]{36}$' -and $evidence.approval.bindingSha256 -eq (Get-BindingSha256 $binding)) 'owner approval launched once with evidence'
      Assert ($record.accepted -eq $true -and $record.response.approved -eq $true) 'decision recorded'
      Invoke-Launch $id $binding
      Assert ($fixture.launches -eq 1 -and $fixture.refusal -like '*already been used*' -and $fixture.brokerCalls -eq 1) "reused id refused without asking ($($fixture.refusal))"
      $denied = [guid]::NewGuid().ToString()
      $fixture.answer = { param($Id, $Binding) @{ exitCode = 3; stdout = '{"kind":"r3-owner-approval","version":1,"approved":false,"consumed":false,"blocker":"denied"}' } }
      Invoke-Launch $denied $binding
      $fixture.answer = { param($Id, $Binding) New-OwnerAnswer $Id $Binding }
      Invoke-Launch $denied $binding
      Assert ($fixture.launches -eq 1 -and $fixture.refusal -like '*already been used*' -and $fixture.brokerCalls -eq 2) 'a refused id cannot be retried; a retry needs a fresh approval'
    }
  }

  Test-Case 'owner approval: a fresh ledger reaches the broker, but a used id cannot' {
    Invoke-GrantScenario {
      $ledger = Join-Path $ledger 'state/approvals'
      Assert (-not (Test-Path -LiteralPath $ledger)) 'fixture starts with a missing ledger'
      Initialize-OwnerApprovalLedger $ledger
      $id = [guid]::NewGuid().ToString()
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      $fixture.answer = { @{ exitCode = 3; stdout = '' } }
      Invoke-Launch $id $binding
      $path = Join-Path $ledger "$id.owner-approval.json"
      Assert ($fixture.brokerCalls -eq 1 -and $fixture.launches -eq 0 -and
        (Test-Path -LiteralPath $path -PathType Leaf)) 'new ledger reserves the id and reaches only the mocked broker'
      Invoke-Launch $id $binding
      Assert ($fixture.brokerCalls -eq 1 -and $fixture.refusal -like '*already been used*') 'existing reservation refuses before broker'
    }
  }

  Test-Case 'owner approval: reservation I/O errors are not mistaken for a competing claim' {
    Invoke-GrantScenario {
      $ledger = Join-Path $ledger 'missing'
      $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
      Invoke-Launch ([guid]::NewGuid().ToString()) $binding
      Assert ($fixture.brokerCalls -eq 0 -and $fixture.refusal -ceq
        'refused/approval Could not reserve the approval id: DirectoryNotFoundException.') 'reservation failure reports only its type'
    }
  }

  Test-Case 'owner approval: Windows CreateNew refuses a reservation won after preflight' {
    if ($PSVersionTable.PSEdition -eq 'Desktop' -or $IsWindows) {
      Invoke-GrantScenario {
        $id = [guid]::NewGuid().ToString()
        $path = Join-Path $ledger "$id.owner-approval.json"
        function Get-ApprovalBroker {
          [IO.File]::WriteAllText($path, 'competing reservation')
          @{ node = 'node'; cli = 'stub' }
        }
        $binding = New-GrantBinding ('1' * 64) 120 65536 ('2' * 64)
        Invoke-Launch $id $binding
        Assert ($fixture.brokerCalls -eq 0 -and $fixture.refusal -like '*claimed by another run*' -and
          [IO.File]::ReadAllText($path) -ceq 'competing reservation') 'CreateNew refuses without replacing the winning reservation'
      }
    }
  }

  Test-Case 'real mode asks the owner immediately before launch and never uses the dry-run ledger' {
    $text = [IO.File]::ReadAllText((Join-Path $Source 'Invoke-R3SyntheticTest.ps1'))
    Assert ($text -match '(?s)if \(-not \$DryRun\) \{\s+\$evidence\.approval\.kind = ''owner-interactive''.*?\s+Initialize-OwnerApprovalLedger \$ledger\s+\$null = Assert-OwnerApprovalPreflight') 'real-mode preflight prepares the ledger first'
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Invoke-R3SyntheticTest.ps1'), [ref]$null, [ref]$null)
    foreach ($pair in @(@{ fn = 'Invoke-SandboxGuest'; launch = 'Start-Process' }, @{ fn = 'Invoke-RealGuest'; launch = 'Start-VM' })) {
      $body = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $pair.fn }, $false).Body.Extent.Text
      $claim = $body.IndexOf('Use-OwnerApproval'); $launch = $body.IndexOf($pair.launch)
      Assert ($claim -gt 0 -and $launch -gt $claim -and ($body.Substring($claim, $launch - $claim) -split "`n").Count -le 5) "$($pair.fn) asks the owner right before $($pair.launch)"
      $deadline = $body.LastIndexOf('$deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)')
      Assert ($deadline -gt $claim -and $deadline -lt $launch) "$($pair.fn) starts the timeout after the owner answers and before $($pair.launch)"
      $grace = $body.IndexOf('$graceUntil = ')
      Assert ($grace -lt 0 -or $grace -gt $claim) "$($pair.fn) starts the grace period after the owner answers"
    }
    Assert ($text -match '(?s)if \(-not \$DryRun\) \{\s+\$evidence\.approval\.kind = ''owner-interactive''.*?Assert-OwnerApprovalPreflight') 'real-mode preflight checks owner approval without asking yet'
    Assert ($text -match '(?s)if \(\$DryRun\) \{\s+try \{ \[IO\.File\]::Move\(\$approvalPath') 'the plain ledger is consumed only in dry runs'
    Assert ($text -notmatch 'Read-BoundedJson \$path \$MaxRecordBytes[^\n]*grant') 'real mode reads no grant file'
  }
  Test-Case 'sandbox process guard and cleanup accept zero mocked processes under StrictMode' {
    Test-SandboxProcessCount $false
  }

  Test-Case 'sandbox process guard refuses one mocked process and cleanup waits under StrictMode' {
    Test-SandboxProcessCount $true
  }

  Test-Case 'staging cleanup recovers when a mapped-folder lock clears' {
    Test-StagingCleanup 3
  }

  Test-Case 'staging cleanup stops retrying a persistent lock and records only its type' {
    Test-StagingCleanup 10
  }

  Test-Case 'shipped config lists no real-mode host and only the synthetic workload' {
    $config = [IO.File]::ReadAllText((Join-Path $Source 'r3-harness.config.json')) | ConvertFrom-Json
    Assert (@($config.realMode.allowedHosts).Count -eq 0) 'allowedHosts is empty'
    Assert ($config.workload.kind -ceq 'synthetic' -and $config.label -ceq 'SYNTHETIC') 'synthetic only'
    Assert ($config.realMode.backend -ceq 'windows-sandbox') 'one backend, Windows Sandbox'
    Assert ((Get-FileHash (Join-Path $Source 'r3-sandbox.wsb.template') -Algorithm SHA256).Hash.ToLowerInvariant() -ceq $config.realMode.windowsSandbox.templateSha256) 'template pin matches the shipped file'
    Assert ((Get-FileHash (Join-Path $Source 'R3GuestRunner.ps1') -Algorithm SHA256).Hash.ToLowerInvariant() -ceq $config.realMode.windowsSandbox.runnerSha256) 'runner pin matches the shipped file'
  }

  Test-Case 'dry run completes a synthetic canary, consumes the approval once and refuses replay' {
    $root = New-Harness
    $hash = New-Snapshot $root $OkCanary
    $id = New-Approval $root $hash
    $first = Invoke-Harness $root $hash $id
    Assert ($first.outcome.status -eq 'completed' -and $first.outcome.stopReason -eq 'none') 'completed'
    Assert ($first.approval.consumed -and $first.snapshot.verifiedBeforeImport -and $first.snapshot.stagedCopySha256 -eq $hash) 'approval consumed and bytes verified'
    Assert ($first.isolation.evidence -eq 'mocked' -and $first.output.bytes -eq 64 -and -not $first.output.truncated) 'mocked isolation and bounded output'
    Assert ($first.backend -eq 'windows-sandbox' -and $first.guest.resultImported -and $first.guest.hashVerified -and $first.guest.observedSha256 -eq $hash) 'guest re-verified the approved bytes'
    Assert ($first.guest.startedAt -and $first.guest.endedAt -and
      ([DateTime]$first.guest.startedAt) -le ([DateTime]$first.guest.endedAt)) 'guest reports ordered start and end times'
    Assert ($null -eq $first.repository.commitSha -and $null -eq $first.repository.dirty) 'copied fixture does not claim Git provenance'
    Assert ($first.hostNetwork.evidence -ceq 'not-run' -and $first.hostNetwork.samples -eq 0 -and
      $null -eq $first.hostNetwork.outboundSeen) 'dry run never claims host network observation'
    $rendered = Join-Path $root "state/evidence/$($first.runId).wsb"
    Assert ((Get-FileHash -LiteralPath $rendered -Algorithm SHA256).Hash.ToLowerInvariant() -ceq
      $first.sandbox.renderedSha256) 'retained rendered settings match the recorded digest after staging cleanup'
    $dir = Split-Path -Parent $rendered
    $manifest = Get-Content -Raw -LiteralPath (Join-Path $dir "$($first.runId).manifest.json") | ConvertFrom-Json
    Assert ($manifest.runId -ceq $first.runId -and @($manifest.files.PSObject.Properties).Count -eq 2) 'manifest covers both evidence files'
    foreach ($extension in 'json', 'wsb') {
      $name = "$($first.runId).$extension"
      Assert ($manifest.files.$name -ceq (Get-FileHash -LiteralPath (Join-Path $dir $name)).Hash.ToLowerInvariant()) 'manifest digest matches the stored bytes'
    }
    Assert ($first.guest.probes.evidence -eq 'mocked' -and $first.guest.probes.network.blocked -and $first.guest.probes.network.attempted -eq 0) 'probes mocked, none attempted'
    Assert ($null -ne $first.sandbox.renderedSha256 -and $first.isolation.noNetwork.passed -and $first.isolation.noSharedMounts.passed -and $first.isolation.noHostControlInterfaces.passed) 'rendered sandbox config passed its checks'
    # PowerShell 7 ConvertFrom-Json yields [DateTime] for ISO strings and [long] for integers; the schema check must accept both.
    $first.startedAt = [DateTime]::UtcNow; $first.endedAt = [DateTime]::UtcNow; $first.output.bytes = [long]$first.output.bytes
    $pwsh7Errors = @(Test-SchemaNode $first $Schema '$')
    Assert ($pwsh7Errors.Count -eq 0) ('PowerShell 7 value types match the schema: ' + ($pwsh7Errors -join '; '))
    $replay = Invoke-Harness $root $hash $id
    Assert ($replay.outcome.stopReason -eq 'approval' -and $replay.outcome.status -eq 'refused' -and -not $replay.approval.consumed) 'replay refused'
  }

  Test-Case 'hash mismatch stops before import and leaves the approval unspent' {
    $root = New-Harness
    $approved = 'a' * 64
    $null = New-Snapshot $root $OkCanary -NameAs $approved
    $id = New-Approval $root $approved
    $record = Invoke-Harness $root $approved $id
    Assert ($record.outcome.status -eq 'stopped' -and $record.outcome.stopReason -eq 'hash-mismatch') 'hash-mismatch stop'
    Assert (-not $record.snapshot.verifiedBeforeImport -and $null -eq $record.snapshot.stagedCopySha256 -and -not $record.approval.consumed) 'nothing imported, approval unspent'
    Assert (Test-Path (Join-Path $root "state/approvals/$id.json")) 'approval record still present'
  }

  Test-Case 'timeout stops and disposes the guest' {
    $root = New-Harness
    $hash = New-Snapshot $root @{ kind = 'synthetic-canary'; emitBytes = 16; sleepMilliseconds = 60000; exitCode = 0 }
    $id = New-Approval $root $hash
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $record = Invoke-Harness $root $hash $id -Timeout 2
    $watch.Stop()
    Assert ($record.outcome.stopReason -eq 'timeout' -and $record.limits.timeoutEnforced) 'timeout stop'
    Assert ($watch.Elapsed.TotalSeconds -lt 30) "stopped promptly ($([int]$watch.Elapsed.TotalSeconds)s)"
  }

  Test-Case 'output cap stops the guest while it runs and keeps only the capped bytes' {
    $root = New-Harness
    $hash = New-Snapshot $root @{ kind = 'synthetic-canary'; emitBytes = 2000000; sleepMilliseconds = 0; exitCode = 0 }
    $id = New-Approval $root $hash
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $record = Invoke-Harness $root $hash $id -MaxOutput 1024
    $watch.Stop()
    Assert ($record.outcome.stopReason -eq 'output-cap' -and $record.output.truncated -and $record.limits.outputCapEnforced) 'output-cap stop'
    Assert ($record.output.bytes -gt 1024 -and $record.output.bytes -le (1024 + 8192)) "guest stopped within one read of the cap ($($record.output.bytes) bytes)"
    Assert ($watch.Elapsed.TotalSeconds -lt 15) "stopped while running ($([int]$watch.Elapsed.TotalSeconds)s)"
    $expected = [Text.Encoding]::ASCII.GetBytes(('R3-SYNTHETIC-CANARY ' * 52).Substring(0, 1024))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $expectedHash = ([BitConverter]::ToString($sha.ComputeHash($expected)) -replace '-', '').ToLowerInvariant() } finally { $sha.Dispose() }
    Assert ($record.output.sha256 -eq $expectedHash) 'evidence hashes exactly the first MaxOutputBytes bytes'
  }

  Test-Case 'failed mock isolation stops before the workload runs (hyper-v backend)' {
    $root = New-Harness { param($c) $c.realMode.backend = 'hyper-v'; $c.dryRun.mockGuest.networkAdapters = 1; $c.dryRun.mockGuest.hostControlInterfaces = @('Guest Service Interface') }
    $hash = New-Snapshot $root $OkCanary
    $id = New-Approval $root $hash
    $record = Invoke-Harness $root $hash $id
    Assert ($record.outcome.stopReason -eq 'isolation' -and $record.isolation.noNetwork.passed -eq $false -and $record.isolation.noHostControlInterfaces.passed -eq $false) 'isolation stop'
    Assert ($record.output.bytes -eq 0 -and -not $record.limits.timeoutEnforced) 'workload never started'
  }

  Test-Case 'expired, missing and mismatched approvals are refused' {
    $root = New-Harness
    $hash = New-Snapshot $root $OkCanary
    $expired = New-Approval $root $hash -ExpiresInSeconds -1
    Assert ((Invoke-Harness $root $hash $expired).outcome.stopReason -eq 'approval') 'expired refused'
    Assert ((Invoke-Harness $root $hash ([guid]::NewGuid().ToString())).outcome.stopReason -eq 'approval') 'missing refused'
    $other = New-Approval $root ('b' * 64)
    Assert ((Invoke-Harness $root $hash $other).outcome.stopReason -eq 'approval') 'other snapshot refused'
  }

  Test-Case 'non-synthetic or out-of-bounds workloads are refused without spending the approval' {
    $root = New-Harness
    $hash = New-Snapshot $root @{ kind = 'shell'; emitBytes = 1; sleepMilliseconds = 0; exitCode = 0 }
    $id = New-Approval $root $hash
    $record = Invoke-Harness $root $hash $id
    Assert ($record.outcome.stopReason -eq 'workload-failed' -and -not $record.approval.consumed) 'refused'
    $big = New-Snapshot $root @{ kind = 'synthetic-canary'; emitBytes = 999999999; sleepMilliseconds = 0; exitCode = 0 }
    Assert ((Invoke-Harness $root $big (New-Approval $root $big)).outcome.stopReason -eq 'workload-failed') 'bounds refused'
  }

  Test-Case 'a failing synthetic workload is reported as stopped' {
    $root = New-Harness
    $hash = New-Snapshot $root @{ kind = 'synthetic-canary'; emitBytes = 8; sleepMilliseconds = 0; exitCode = 3 }
    $record = Invoke-Harness $root $hash (New-Approval $root $hash)
    Assert ($record.outcome.stopReason -eq 'workload-failed' -and $record.outcome.exitCode -eq 3) 'exit code recorded'
  }

  Test-Case 'invalid inputs are refused and not echoed' {
    $root = New-Harness
    $record = Invoke-Harness $root 'NOT-A-HASH' 'not-an-id'
    Assert ($record.outcome.stopReason -eq 'invalid-input' -and $null -eq $record.inputs.approvedSnapshotSha256 -and $null -eq $record.inputs.approvalId) 'invalid input'
    Assert ((Invoke-Harness $root ('c' * 64) ([guid]::NewGuid().ToString()) -Timeout 0).outcome.stopReason -eq 'invalid-input') 'timeout range'
    Assert ((Invoke-Harness $root ('c' * 64) ([guid]::NewGuid().ToString()) -MaxOutput 2000000).outcome.stopReason -eq 'invalid-input') 'output range'
  }

  Test-Case 'missing config refuses in dry-run and real mode' {
    $root = New-Harness -NoConfig
    Assert ((Invoke-Harness $root ('d' * 64) ([guid]::NewGuid().ToString())).outcome.stopReason -eq 'config') 'dry-run refused'
    Assert ((Invoke-Harness $root ('d' * 64) ([guid]::NewGuid().ToString()) -Real).outcome.stopReason -eq 'config') 'real refused'
  }

  Test-Case 'real mode refuses missing or invalid owner-local allowlists before approval' {
    $root = New-Harness
    $ownerHome = New-Harness -NoConfig
    $path = Join-Path $ownerHome 'r3-allowed-hosts.json'
    $previousHome = $env:CODE_CONDUCTOR_HOME
    $env:CODE_CONDUCTOR_HOME = $ownerHome
    try {
      $hash = New-Snapshot $root $OkCanary
      $id = New-Approval $root $hash
      $other = if ([Environment]::MachineName -ceq 'R3-TEST-HOST') { 'R3-OTHER-HOST' } else { 'R3-TEST-HOST' }
      foreach ($case in @(
        @{ name = 'missing'; text = $null },
        @{ name = 'different host'; text = ('{"allowedHosts":["' + $other + '"]}') },
        @{ name = 'malformed JSON'; text = '{' },
        @{ name = 'empty list'; text = '{"allowedHosts":[]}' },
        @{ name = 'scalar'; text = '{"allowedHosts":"R3-TEST-HOST"}' },
        @{ name = 'two entries'; text = '{"allowedHosts":["R3-TEST-HOST","R3-OTHER-HOST"]}' },
        @{ name = 'oversized'; text = ('{"allowedHosts":["R3-TEST-HOST"]}' + (' ' * 16KB)) }
      )) {
        if ($null -ne $case.text) { [IO.File]::WriteAllText($path, $case.text) }
        $record = Invoke-Harness $root $hash $id -Real
        Assert ($record.outcome.stopReason -eq 'host-not-allowed' -and $record.mode -eq 'real') "$($case.name) refused"
        Assert ($null -eq $record.localAllowlistHmacSha256 -and $null -eq $record.approval.kind -and
          (Test-Path (Join-Path $root "state/approvals/$id.json"))) "$($case.name): approval untouched"
      }
      $mock = Invoke-Harness $root $hash $id
      Assert ($mock.outcome.status -eq 'completed' -and $null -eq $mock.localAllowlistHmacSha256) 'dry run ignores the oversized local file'
    } finally { $env:CODE_CONDUCTOR_HOME = $previousHome }
  }

  Test-Case 'the isolated host gate matches case exactly and authenticates the accepted bytes with a private key' {
    $previousHome = $env:CODE_CONDUCTOR_HOME
    $env:CODE_CONDUCTOR_HOME = New-Harness -NoConfig
    try {
      $path = Get-R3AllowlistPath $Source
      [IO.File]::WriteAllText($path, ('{"allowedHosts":["R3-TEST-HOST"]}' + "`r`n"))
      $missing = $false
      try { $null = Get-LocalHostAllowlistHmacSha256 $path 'R3-TEST-HOST' } catch { $missing = $true }
      Assert $missing 'a matching allowlist without a key is refused'
      $key = [byte[]](0..31)
      [IO.File]::WriteAllBytes((Join-Path $env:CODE_CONDUCTOR_HOME 'r3-allowed-hosts.hmac-key'), $key)
      $hmac = [Security.Cryptography.HMACSHA256]::new($key)
      try { $digest = ([BitConverter]::ToString($hmac.ComputeHash([IO.File]::ReadAllBytes($path))) -replace '-', '').ToLowerInvariant() }
      finally { $hmac.Dispose() }
      Assert ((Get-LocalHostAllowlistHmacSha256 $path 'R3-TEST-HOST') -ceq $digest) 'matching host authenticates the exact bytes'
      foreach ($case in @(
        @{ name = 'different casing'; hostName = 'r3-test-host'; text = '{"allowedHosts":["R3-TEST-HOST"]}' },
        @{ name = 'two entries including this host'; hostName = 'R3-TEST-HOST'; text = '{"allowedHosts":["R3-TEST-HOST","R3-OTHER-HOST"]}' },
        @{ name = 'oversized with this host'; hostName = 'R3-TEST-HOST'; text = ('{"allowedHosts":["R3-TEST-HOST"]}' + (' ' * 16KB)) }
      )) {
        [IO.File]::WriteAllText($path, $case.text)
        $refused = $false
        try { $null = Get-LocalHostAllowlistHmacSha256 $path $case.hostName }
        catch { $refused = $true }
        Assert $refused "$($case.name) refused"
      }
    } finally { $env:CODE_CONDUCTOR_HOME = $previousHome }
  }

  Test-Case 'config paths cannot escape the harness directory' {
    $root = New-Harness { param($c) $c.paths.workRoot = '../outside' }
    Assert ((Invoke-Harness $root ('e' * 64) ([guid]::NewGuid().ToString())).outcome.stopReason -eq 'config') 'escape refused'
  }

  Test-Case 'hyper-v backend dry run also stops the guest at the output cap while it runs' {
    $root = New-Harness { param($c) $c.realMode.backend = 'hyper-v' }
    $hash = New-Snapshot $root @{ kind = 'synthetic-canary'; emitBytes = 2000000; sleepMilliseconds = 0; exitCode = 0 }
    $record = Invoke-Harness $root $hash (New-Approval $root $hash) -MaxOutput 1024
    Assert ($record.backend -eq 'hyper-v' -and $record.outcome.stopReason -eq 'output-cap' -and $record.output.bytes -le (1024 + 8192)) 'stdout channel capped'
  }

  Test-Case 'an in-guest probe that is not blocked voids the run before the workload' {
    $root = New-Harness { param($c) $c.dryRun.mockProbes.networkBlocked = $false }
    $hash = New-Snapshot $root $OkCanary
    $record = Invoke-Harness $root $hash (New-Approval $root $hash)
    Assert ($record.outcome.status -eq 'stopped' -and $record.outcome.stopReason -eq 'isolation' -and $record.outcome.message -like 'Run void*network*') 'kill rule'
    Assert ($record.guest.probes.network.blocked -eq $false -and $record.guest.probes.hostShare.blocked -and $record.output.bytes -eq 0) 'workload never ran'
  }

  Test-Case 'a sandbox template or guest runner that differs from its pin is refused before the approval is touched' {
    foreach ($file in 'r3-sandbox.wsb.template', 'R3GuestRunner.ps1') {
      $root = New-Harness
      [IO.File]::AppendAllText((Join-Path $root $file), "`n")
      $hash = New-Snapshot $root $OkCanary
      $id = New-Approval $root $hash
      $record = Invoke-Harness $root $hash $id
      Assert ($record.outcome.stopReason -eq 'config' -and -not $record.approval.matched -and (Test-Path (Join-Path $root "state/approvals/$id.json"))) "$file pin enforced"
    }
  }

  Test-Case 'the sandbox config check fails networking, extra folders, redirections and a changed logon command' {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('r3w-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
    $null = New-Item -ItemType Directory -Path $dir
    $script:Temps.Add($dir)
    $in = Join-Path $dir 'in'; $out = Join-Path $dir 'out'
    $template = [IO.File]::ReadAllText((Join-Path $Source 'r3-sandbox.wsb.template')).Replace('__R3_INPUT__', $in).Replace('__R3_OUTPUT__', $out)
    $check = {
      param([string]$Xml)
      $path = Join-Path $dir ([guid]::NewGuid().ToString('N') + '.wsb')
      [IO.File]::WriteAllText($path, $Xml)
      & (Join-Path $Source 'Test-R3GuestIsolation.ps1') -SandboxConfigPath $path -ExpectedInputFolder $in -ExpectedOutputFolder $out
    }
    $good = & $check $template
    Assert ($good.evidence -eq 'configured' -and $good.noNetwork.passed -and $good.noSharedMounts.passed -and $good.noCredentials.passed -and $good.noHostControlInterfaces.passed) 'pinned template passes'
    Assert (-not (& $check $template.Replace('<Networking>Disable', '<Networking>Default')).noNetwork.passed) 'networking on fails'
    $extra = $template.Replace('</MappedFolders>', "<MappedFolder><HostFolder>C:\Users</HostFolder><ReadOnly>true</ReadOnly></MappedFolder></MappedFolders>")
    $extraResult = & $check $extra
    Assert (-not $extraResult.noSharedMounts.passed -and -not $extraResult.noCredentials.passed) 'extra mapped folder fails'
    Assert (-not (& $check $template.Replace('<ReadOnly>true</ReadOnly>', '<ReadOnly>false</ReadOnly>')).noSharedMounts.passed) 'writable input fails'
    Assert (-not (& $check $template.Replace('<ClipboardRedirection>Disable', '<ClipboardRedirection>Enable')).noHostControlInterfaces.passed) 'clipboard fails'
    Assert (-not (& $check $template.Replace('R3GuestRunner.ps1</Command>', 'other.ps1</Command>')).noHostControlInterfaces.passed) 'changed logon command fails'
  }

  Test-Case 'the guest runner refuses to run when the bytes it sees differ from the approved digest' {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('r3g-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
    $in = Join-Path $dir 'in'; $out = Join-Path $dir 'out'
    $null = New-Item -ItemType Directory -Path $in, $out
    $script:Temps.Add($dir)
    $root = New-Harness
    $hash = New-Snapshot $root $OkCanary
    Copy-Item (Join-Path $root "state/snapshots/$hash.zip") (Join-Path $in 'snapshot.zip')
    $run = [ordered]@{ runId = [guid]::NewGuid().ToString(); label = 'SYNTHETIC'; snapshotSha256 = ('f' * 64); maxEmitBytes = 1024; maxSleepMilliseconds = 1000; probeMode = 'mock'; mockProbes = @{ networkBlocked = $true; hostShareBlocked = $true; credentialsBlocked = $true } }
    [IO.File]::WriteAllText((Join-Path $in 'r3-run.json'), ($run | ConvertTo-Json))
    $null = & (Join-Path $Source 'R3GuestRunner.ps1') -InputRoot $in -OutputRoot $out -NoShutdown
    $result = [IO.File]::ReadAllText((Join-Path $out 'result.json')) | ConvertFrom-Json
    Assert ($result.hashVerified -eq $false -and $result.observedSha256 -eq $hash -and -not $result.workloadRan -and $null -eq $result.probes) 'nothing probed or run'
    Assert (-not (Test-Path (Join-Path $out 'output.bin'))) 'no output written'
  }

  # ---- Start-R3Run.ps1 owner flow (mocked build, prompts, clone and ccon; real Git) ----

  function New-R3OwnerFixture([hashtable]$Overrides = @{}) {
    $base = Join-Path ([IO.Path]::GetTempPath()) ('r3o-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
    $script:Temps.Add($base)
    $f = @{ repo = (Join-Path $base 'repo'); state = (Join-Path $base 'state'); scratch = (Join-Path $base 'scratch')
      calls = New-Object System.Collections.Generic.List[string]; cconArgs = New-Object System.Collections.Generic.List[object]
      hello = ('a' * 64); profile = ('b' * 64); typedProfile = ('b' * 64); review = ('c' * 64); qualified = $true; runStatus = 'completed'; runExit = 0; operation = 'synthetic-canary'; output = New-Object System.Collections.Generic.List[string] }
    foreach ($key in $Overrides.Keys) { $f[$key] = $Overrides[$key] }
    $null = New-Item -ItemType Directory -Path $f.repo, $f.state, $f.scratch
    [IO.File]::WriteAllText((Join-Path $f.repo 'readme.txt'), 'fixture')
    [IO.File]::WriteAllText((Join-Path $f.repo 'package.json'), '{"name":"r3-fixture","scripts":{"build":"node build.js","test":"node test.js"}}')
    [IO.File]::WriteAllText((Join-Path $f.repo 'package-lock.json'), '{"name":"r3-fixture","lockfileVersion":3,"packages":{}}')
    & git -C $f.repo init --quiet --initial-branch=main
    & git -C $f.repo add --all
    & git -C $f.repo -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit --quiet -m fixture
    [IO.File]::AppendAllText((Join-Path $f.repo 'readme.txt'), "`nreviewed main")
    & git -C $f.repo add --all
    & git -C $f.repo -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit --quiet -m reviewed-main
    $f.head = [string](& git -C $f.repo rev-parse HEAD)
    & git -C $f.repo update-ref refs/remotes/origin/main $f.head
    $reviewedCommitFunction = ${function:Get-R3ReviewedCommit}
    $f.ops = @{
      ReviewedCommit = { param($root) $f.calls.Add('reviewed'); & $reviewedCommitFunction $root }.GetNewClosure()
      SandboxReady = { $f.calls.Add('sandbox') }.GetNewClosure()
      ReadHelloPin = { $f.calls.Add('hello'); $f.hello }.GetNewClosure()
      ConfirmControlPlane = { param($commit) $f.calls.Add('trust-control-plane'); if ($commit -cne $f.head) { throw 'untrusted control plane' } }.GetNewClosure()
      Build = { param($root) $f.calls.Add('build') }.GetNewClosure()
      ReadProfilePin = { param($observed) $f.calls.Add('profile'); $f.typedProfile }.GetNewClosure()
      Clone = { param($root, $destination) $f.calls.Add('clone'); Copy-Item -LiteralPath $root -Destination $destination -Recurse }.GetNewClosure()
      StageOfflineToolchain = {
        param($root, $scratch)
        $f.calls.Add('stage')
        $path = Join-Path $scratch 'toolchain'
        $null = New-Item -ItemType Directory -Path $path
        [IO.File]::WriteAllText((Join-Path $path 'toolchain.json'), '{"version":1,"node":{},"git":{}}')
        return $path
      }.GetNewClosure()
      Ccon = {
        param([string[]]$arguments)
        $f.cconArgs.Add($arguments)
        if ($arguments[1] -ceq '--qualify') {
          $f.calls.Add('qualify')
          return @{ exitCode = $(if ($f.qualified) { 0 } else { 1 }); stdout = (@{ qualified = $f.qualified; runnerProfile = @{ sha256 = $f.profile }; problems = @($(if ($f.qualified) { } else { 'networking is not disabled' })) } | ConvertTo-Json -Depth 5) }
        }
        if ($arguments[0] -ceq 'prepare-assignment') {
          $f.calls.Add('prepare')
          $f.assignment = [IO.File]::ReadAllText($arguments[1]) | ConvertFrom-Json
          $f.cloneFiles = @(& git -C $f.assignment.source.repository ls-tree -r --name-only $f.assignment.source.commit)
          $f.cloneParent = [string](& git -C $f.assignment.source.repository rev-parse "$($f.assignment.source.commit)^")
          return @{ exitCode = 0; stdout = (@{ sha256 = $f.review; assignment = @{ source = $f.assignment.source } } | ConvertTo-Json -Depth 5) }
        }
        $f.calls.Add('run')
        if ($f.runStatus -ceq 'refused') {
          return @{ exitCode = $f.runExit; stdout = '{"status":"refused","blocker":"fixture blocker"}' }
        }
        $offline = if ($f.operation -ceq 'build' -or $f.operation -ceq 'test') {
          @{ operation = $f.operation; toolchainVerified = $true; packageLockVerified = $true; steps = @(@{ name = 'install'; exitCode = 0; timedOut = $false }) }
        } else { $null }
        @{ exitCode = $f.runExit; stdout = (@{
          status = $f.runStatus; reviewSha256 = $f.review; operation = $f.operation; blocker = 'fixture blocker'
          offlineToolchain = $(if ($offline) { @{ npmCacheSha256 = ('d' * 64); packageLockSha256 = ('e' * 64) } } else { $null })
          sandbox = @{ guest = @{ offline = $offline } }
          launch = @{ audit = @{ exitCode = 0 } }
        } | ConvertTo-Json -Depth 8) }
      }.GetNewClosure()
      Write = { param($text) $f.output.Add([string]$text) }.GetNewClosure()
    }
    return $f
  }

  function Invoke-R3OwnerFixture([hashtable]$f, [string]$Operation = 'synthetic-canary') { $f.operation = $Operation; Invoke-R3OwnerRun -RepoRoot $f.repo -StateRoot $f.state -Ops $f.ops -ScratchParent $f.scratch -Operation $Operation }

  function Assert-R3AssignmentArrays($Assignment, [string]$Operation) {
    foreach ($field in 'acceptanceCriteria', 'constraints') {
      $entries = $Assignment.$field
      Assert ($entries -is [array] -and $entries.Count -ge 1 -and $entries.Count -le 100) "$Operation assignment.json $field is an array with 1 to 100 entries"
    }
  }

  Test-Case 'owner CLI bootstrap verifies Node and does not invoke repository build or test scripts' {
    $wrapper = [IO.File]::ReadAllText((Join-Path $Source 'Start-R3Run.ps1'))
    $bundleScript = [IO.File]::ReadAllText((Join-Path $Source '..\..\scripts\build-r3-broker.mjs'))
    Assert ($wrapper -match 'Get-R3VerifiedNodePin') 'host Node must be verified before use'
    Assert ($wrapper -match 'ci --ignore-scripts') 'host dependency installation must disable lifecycle scripts'
    Assert ($wrapper -match 'typescript\\bin\\tsc') 'the bootstrap must invoke the pinned compiler directly'
    Assert ($wrapper -match 'function Resolve-R3TsConfigPath') 'TypeScript project paths must be confined to the reviewed tree'
    Assert ($wrapper -match 'function Assert-R3TsConfigExtends') 'inherited TypeScript configs must be checked recursively'
    Assert ($wrapper -match 'function Assert-R3CompilerOutputDirectories') 'project references and effective output paths must be validated'
    Assert ($wrapper -match '--showConfig --project') 'effective compiler config must be inspected before compilation'
    Assert ($wrapper -match 'TypeScript project graph or config inheritance escapes the reviewed repository') 'external project references must be rejected'
    Assert ($wrapper -match 'A TypeScript project output escapes its reviewed dist directory') 'external compiler outputs must be rejected'
    Assert ($wrapper -match 'A TypeScript output directory contains a reparse point') 'compiler output reparse points must be rejected'
    Assert ($wrapper -match 'scripts/build-r3-broker\.mjs') 'the broker bundle must use the fixed build script'
    Assert ($wrapper -match 'brokerBundleSha256') 'the generated broker must match its pin before the CLI runs'
    Assert ($wrapper -match 'Push-Location -LiteralPath \$root') 'the fixed bundle build must run from the exact clone root'
    Assert ($wrapper -match 'Type the full reviewed commit SHA to trust this host control plane') 'the owner must explicitly trust the exact commit before repository JavaScript runs'
    Assert ($wrapper -notmatch 'npm\s+run\s+build|npm\s+test|scripts/package-defaults\.mjs') 'repository-owned build, test and defaults scripts must not run on the host'
    Assert ($bundleScript -match 'dirname\(fileURLToPath\(import\.meta\.url\)\)') 'the bundle script roots itself at its own file, not caller cwd'
    Assert ($bundleScript -match 'createRequire\(pathToFileURL\(resolve\(root, .package\.json.\)\)\)') 'the bundle script resolves dependencies from the locked repository'
    Assert ($bundleScript -match 'absWorkingDir: root' -and $bundleScript -match 'entryPoints: \[entryPoint\]') 'the bundler receives explicit root-bound paths'
    Assert ($bundleScript -match 'entry\.isSymbolicLink\(\)' -and $bundleScript -match 'opened\.ino !== entry\.ino') 'an existing linked or swapped broker output is refused'
    Assert ($bundleScript -match 'Buffer\.compare\(await existing\.readFile\(\), contents\)') 'an unchanged regular broker output is verified through its open handle without writing'
    Assert ($bundleScript -match 'existing broker output differs; remove the generated file before rebuilding') 'a stale broker output is never overwritten implicitly'
    Assert ($bundleScript -match 'constants\.O_CREAT \| constants\.O_EXCL') 'the output is created exclusively, not followed through an existing link'
  }

  Test-Case 'owner offline staging resolves the wrapper helper and selected host Node' {
    $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Source 'Start-R3Run.ps1'), [ref]$null, [ref]$parseErrors)
    Assert ($parseErrors.Count -eq 0) 'the owner wrapper parses'
    $assignment = $ast.Find({
      param($item)
      $item -is [Management.Automation.Language.AssignmentStatementAst] -and $item.Left.Extent.Text -ceq '$ops'
    }, $false)
    Assert ($null -ne $assignment) 'the wrapper defines its production operations'

    $node = @{ Source = 'selected-host-node.exe' }
    function New-R3OfflineToolchain($Repository, $ScratchRoot, $NodeExecutable) {
      Assert ($Repository -ceq 'reviewed-clone') 'staging receives the reviewed clone'
      Assert ($ScratchRoot -ceq 'isolated-scratch') 'staging receives the owner run scratch root'
      Assert ($NodeExecutable -ceq 'selected-host-node.exe') 'staging receives the selected host Node path'
      'staged-toolchain'
    }
    function Invoke-StagingOperation($Ops) { & $Ops.StageOfflineToolchain 'reviewed-clone' 'isolated-scratch' }

    # Load only the callback definitions, not the wrapper preflight or owner prompts.
    . ([scriptblock]::Create($assignment.Extent.Text))
    Assert ((Invoke-StagingOperation $ops) -ceq 'staged-toolchain') 'the production callback returns the staging helper result'
  }

  # Mocks are scoped to each helper invocation, leaving real Git available to later fixtures.
  function Invoke-MinGitSelection([string]$GitVersionText, [string]$NodeArch, [object[]]$Assets) {
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ('r3-mingit-' + [guid]::NewGuid().ToString('N'))
    $repoDir = Join-Path $scratch 'repo'
    $null = New-Item -ItemType Directory -Path $repoDir
    $script:Temps.Add($scratch)
    $nodeFile = "node-v22.0.0-$NodeArch.zip"
    $nodeDigest = 'a' * 64
    $gitDigest = 'b' * 64
    $calls = @{ requests = New-Object System.Collections.Generic.List[string]; downloads = New-Object System.Collections.Generic.List[string] }

    function git { $global:LASTEXITCODE = 0; $GitVersionText }
    function Get-R3NodeRelease($Path) { [pscustomobject]@{ version = '22.0.0'; archiveEntry = "$NodeArch/node.exe" } }
    function Invoke-R3OfflineTextRequest($Uri, $Headers) {
      $calls.requests.Add($Uri)
      if ($Uri -clike 'https://nodejs.org/*') { return [pscustomobject]@{ Content = "$nodeDigest  $nodeFile" } }
      [pscustomobject]@{ Content = (@{ assets = $Assets } | ConvertTo-Json -Depth 4) }
    }
    function Invoke-R3OfflineDownload($Uri, $Destination) { $calls.downloads.Add($Uri) }
    function Get-R3Sha256($Path) { if ([IO.Path]::GetFileName($Path) -ceq $nodeFile) { $nodeDigest } else { $gitDigest } }
    function Expand-Archive { throw 'mock-stop-after-mingit-verification' }

    $message = ''
    try { $null = New-R3OfflineToolchain -Repository $repoDir -ScratchRoot $scratch -NodeExecutable 'host-node.exe' }
    catch { $message = $_.Exception.Message }
    [pscustomobject]@{ message = $message; requests = @($calls.requests); downloads = @($calls.downloads); gitDigest = $gitDigest; scratch = $scratch }
  }

  function New-MinGitAsset([string]$Tag, [string]$Name, [object]$Digest) {
    @{ name = $Name; digest = $Digest; browser_download_url = "https://github.com/git-for-windows/git/releases/download/$Tag/$Name" }
  }

  Test-Case 'owner offline staging derives the exact MinGit asset name for each Git for Windows revision' {
    $tag1 = 'v2.56.1.windows.1'
    $first = Invoke-MinGitSelection 'git version 2.56.1.windows.1' 'win-x64' @(
      (New-MinGitAsset $tag1 'MinGit-2.56.1-64-bit.zip' ('sha256:' + 'b' * 64)),
      (New-MinGitAsset $tag1 'MinGit-2.56.1-arm64.zip' ('sha256:' + 'c' * 64)))
    Assert ($first.message -ceq 'mock-stop-after-mingit-verification') "a .windows.1 release verifies its MinGit asset; got '$($first.message)'"
    Assert ($first.requests -ccontains "https://api.github.com/repos/git-for-windows/git/releases/tags/$tag1") 'the .windows.1 release record is requested by its exact tag'
    Assert ($first.downloads -ccontains "https://github.com/git-for-windows/git/releases/download/$tag1/MinGit-2.56.1-64-bit.zip") 'a .windows.1 release uses the base version in the asset name'

    $tag2 = 'v2.56.1.windows.2'
    $second = Invoke-MinGitSelection 'git version 2.56.1.windows.2' 'win-arm64' @(
      (New-MinGitAsset $tag2 'MinGit-2.56.1.2-64-bit.zip' ('sha256:' + 'c' * 64)),
      (New-MinGitAsset $tag2 'MinGit-2.56.1.2-arm64.zip' ('sha256:' + 'b' * 64)))
    Assert ($second.message -ceq 'mock-stop-after-mingit-verification') "a .windows.2 release verifies its MinGit asset; got '$($second.message)'"
    Assert ($second.downloads -ccontains "https://github.com/git-for-windows/git/releases/download/$tag2/MinGit-2.56.1.2-arm64.zip") 'a .windows.2 release appends the revision to the asset name'
  }

  Test-Case 'owner offline staging refuses a release without the exact MinGit asset or its digest' {
    $tag = 'v2.56.1.windows.2'
    $refusal = '*must publish exactly one MinGit asset with a SHA-256 digest*'
    $baseNameOnly = Invoke-MinGitSelection 'git version 2.56.1.windows.2' 'win-arm64' @(
      (New-MinGitAsset $tag 'MinGit-2.56.1-arm64.zip' ('sha256:' + 'b' * 64)))
    Assert ($baseNameOnly.message -like $refusal) "a .windows.2 release does not fall back to the base-version name; got '$($baseNameOnly.message)'"
    Assert ($baseNameOnly.downloads.Count -eq 1) 'only the Node archive is downloaded before the MinGit refusal'

    $noDigest = Invoke-MinGitSelection 'git version 2.56.1.windows.2' 'win-arm64' @(
      (New-MinGitAsset $tag 'MinGit-2.56.1.2-arm64.zip' $null))
    Assert ($noDigest.message -like $refusal) "an exact asset without a SHA-256 digest is refused; got '$($noDigest.message)'"

    $duplicate = Invoke-MinGitSelection 'git version 2.56.1.windows.2' 'win-arm64' @(
      (New-MinGitAsset $tag 'MinGit-2.56.1.2-arm64.zip' ('sha256:' + 'b' * 64)),
      (New-MinGitAsset $tag 'MinGit-2.56.1.2-arm64.zip' ('sha256:' + 'b' * 64)))
    Assert ($duplicate.message -like $refusal) "duplicate exact assets are refused; got '$($duplicate.message)'"
  }

  # Runs the real staging function through npm ci with archives, hashing and the npm process mocked.
  function Invoke-NpmStaging([int]$ExitCode, [string]$StderrText, [switch]$RevisedGit) {
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ('r3-npm-' + [guid]::NewGuid().ToString('N'))
    $repoDir = Join-Path $scratch 'repo'
    $null = New-Item -ItemType Directory -Path $repoDir
    $script:Temps.Add($scratch)
    [IO.File]::WriteAllText((Join-Path $repoDir 'package-lock.json'), '{"lockfileVersion":3}')
    $nodeArch = if ($RevisedGit) { 'win-arm64' } else { 'win-x64' }
    $nodeDirName = "node-v22.0.0-$nodeArch"
    $nodeFile = "$nodeDirName.zip"
    $gitTag = if ($RevisedGit) { 'v2.56.1.windows.2' } else { 'v2.56.1.windows.1' }
    $gitFile = if ($RevisedGit) { 'MinGit-2.56.1.2-arm64.zip' } else { 'MinGit-2.56.1-64-bit.zip' }
    $seen = @{}

    function git { $global:LASTEXITCODE = 0; "git version $($gitTag.Substring(1))" }
    function Get-R3NodeRelease($Path) { [pscustomobject]@{ version = '22.0.0'; archiveEntry = "$nodeArch/node.exe" } }
    function Invoke-R3OfflineTextRequest($Uri, $Headers) {
      if ($Uri -clike 'https://nodejs.org/*') { return [pscustomobject]@{ Content = ('a' * 64) + "  $nodeFile" } }
      [pscustomobject]@{ Content = (@{ assets = @((New-MinGitAsset $gitTag $gitFile ('sha256:' + ('b' * 64)))) } | ConvertTo-Json -Depth 4) }
    }
    function Invoke-R3OfflineDownload($Uri, $Destination) { }
    function Get-R3Sha256($Path) {
      $name = [IO.Path]::GetFileName($Path)
      if ($name -ceq $nodeFile) { 'a' * 64 } elseif ($name -clike 'MinGit-*') { 'b' * 64 } else { 'c' * 64 }
    }
    function Expand-Archive($LiteralPath, $DestinationPath) {
      if ($LiteralPath -clike "*$nodeFile") {
        $dir = Join-Path $DestinationPath $nodeDirName
        $null = New-Item -ItemType Directory -Path (Join-Path $dir 'node_modules\npm\bin') -Force
        [IO.File]::WriteAllText((Join-Path $dir 'node.exe'), ''); [IO.File]::WriteAllText((Join-Path $dir 'node_modules\npm\bin\npm-cli.js'), '')
      } else {
        $null = New-Item -ItemType Directory -Path (Join-Path $DestinationPath 'cmd') -Force
        [IO.File]::WriteAllText((Join-Path $DestinationPath 'cmd\git.exe'), '')
      }
    }
    function Start-Process($FilePath, $ArgumentList, $WorkingDirectory, [switch]$NoNewWindow, [switch]$Wait, [switch]$PassThru, $RedirectStandardOutput, $RedirectStandardError) {
      Assert ($ArgumentList -cmatch '--cache "([^"]+)" --userconfig "([^"]+)" --globalconfig "([^"]+)"') 'npm ci receives explicit cache, user and global config paths'
      $seen.cache = $Matches[1]; $seen.user = $Matches[2]; $seen.global = $Matches[3]
      foreach ($key in 'user', 'global') {
        $seen["$key-empty"] = (Test-Path -LiteralPath $seen[$key] -PathType Leaf) -and (Get-Item -LiteralPath $seen[$key]).Length -eq 0
      }
      $seen.userconfigEnv = [Environment]::GetEnvironmentVariable('npm_config_userconfig')
      [IO.File]::WriteAllText($RedirectStandardError, $StderrText)
      if ($ExitCode -eq 0) { $null = New-Item -ItemType Directory -Path (Join-Path $seen.cache '_cacache\index-v5') -Force }
      [pscustomobject]@{ ExitCode = $ExitCode }
    }

    $message = ''; $result = $null
    $previousMarker = $env:R3_TIER1_ENV_MARKER
    $previousNpmUserConfig = $env:npm_config_userconfig
    # This Tier 1 runner is a disposable process; avoid restoring an inherited empty GIT_CONFIG_VALUE_n
    # through PowerShell's environment provider, which removes empty values and leaves Git config incomplete.
    Get-ChildItem Env: | Where-Object { $_.Name -match '^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$' } | ForEach-Object {
      Remove-Item ("Env:\" + $_.Name) -ErrorAction SilentlyContinue
    }
    $env:GIT_CONFIG_COUNT = '0'
    $env:R3_TIER1_ENV_MARKER = 'host-value'
    $env:npm_config_userconfig = 'host-userconfig.npmrc'
    try {
      try { $result = New-R3OfflineToolchain -Repository $repoDir -ScratchRoot $scratch -NodeExecutable 'host-node.exe' }
      catch { $message = $_.Exception.Message }
      $restored = $env:R3_TIER1_ENV_MARKER -ceq 'host-value' -and $env:npm_config_userconfig -ceq 'host-userconfig.npmrc'
    } finally {
      if ($null -eq $previousMarker) { Remove-Item Env:\R3_TIER1_ENV_MARKER -ErrorAction SilentlyContinue } else { $env:R3_TIER1_ENV_MARKER = $previousMarker }
      if ($null -eq $previousNpmUserConfig) { Remove-Item Env:\npm_config_userconfig -ErrorAction SilentlyContinue } else { $env:npm_config_userconfig = $previousNpmUserConfig }
    }
    $result = [pscustomobject]@{ message = $message; result = $result; seen = $seen; scratch = $scratch; restored = $restored }
    $script:Temps.Add($result.scratch)
    $result
  }

  Test-Case 'owner offline staging gives npm distinct empty user and global configs inside scratch' {
    $run = Invoke-NpmStaging 0 ''
    Assert ($run.message -ceq '') "staging completes with the mocked npm ci; got '$($run.message)'"
    Assert ($run.seen.user -cne $run.seen.global) 'npm user and global configs are different files, so npm does not refuse a double-loaded config'
    $scratchPrefix = $run.scratch.TrimEnd('\') + '\'
    foreach ($key in 'user', 'global') {
      Assert ($run.seen[$key].StartsWith($scratchPrefix, [StringComparison]::OrdinalIgnoreCase)) "the npm $key config is inside the owner run scratch root"
      Assert $run.seen["$key-empty"] "the npm $key config is an empty file when npm ci starts"
    }
    Assert ($null -eq $run.seen.userconfigEnv) 'a host npm_config_userconfig value is not inherited by npm ci'
    Assert $run.restored 'the host environment is restored after staging'
    Assert (Test-Path -LiteralPath (Join-Path $run.result 'npm-cache\_cacache') -PathType Container) 'the staged content cache is copied into the toolchain'
  } -WindowsOnly

  Test-Case 'owner offline staging records the revised MinGit asset version in toolchain.json' {
    $run = Invoke-NpmStaging 0 '' -RevisedGit
    Assert ($run.message -ceq '') "staging completes with revised MinGit; got '$($run.message)'"
    $manifest = [IO.File]::ReadAllText((Join-Path $run.result 'toolchain.json')) | ConvertFrom-Json
    Assert ($manifest.git.file -ceq 'MinGit-2.56.1.2-arm64.zip' -and $manifest.git.version -ceq '2.56.1.2') 'manifest version matches the revised MinGit archive name required by sealing'
  } -WindowsOnly

  Test-Case 'owner offline staging reports only an allowlisted npm failure code' {
    $hostile = "npm error code EINTEGRITY`nnpm error sha512 mismatch for https://user:secret@registry.example/pkg.tgz`nnpm error C:\Users\owner\token.txt`n"
    $integrity = Invoke-NpmStaging 1 $hostile
    Assert ($integrity.message -like '*failed while staging the lockfile cache (exit 1, npm code EINTEGRITY); no guest was launched.') "an allowlisted npm code is surfaced; got '$($integrity.message)'"
    Assert ($integrity.message -notmatch 'secret|registry\.example|token\.txt|https?:') 'npm log text, URLs and paths are not surfaced'
    Assert $integrity.restored 'the host environment is restored after a failed npm ci'

    $doubleLoad = Invoke-NpmStaging 1 "Exit prior to config file resolving`ncause`ndouble-loading config `"C:\scratch\empty.npmrc`" as `"global`", previously loaded as `"user`"`n"
    Assert ($doubleLoad.message -like '*npm code config-double-load*') "a double-loaded npm config is identified; got '$($doubleLoad.message)'"
    Assert ($doubleLoad.message -notmatch 'scratch|empty\.npmrc') 'the double-loaded config path is not surfaced'

    $unknown = Invoke-NpmStaging 1 "npm error code EVIL_INJECTED_VALUE`nnpm error code A;rm -rf`n"
    Assert ($unknown.message -like '*npm code unclassified*') "a code outside the allowlist is reported as unclassified; got '$($unknown.message)'"
    Assert ($unknown.message -notmatch 'EVIL|rm -rf') 'an unlisted npm code is not echoed'
  } -WindowsOnly

  Test-Case 'owner TypeScript bootstrap confines project configs and compiler outputs' {
    $startPath = Join-Path $Source 'Start-R3Run.ps1'
    $tokens = $null; $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($startPath, [ref]$tokens, [ref]$parseErrors)
    Assert ($parseErrors.Count -eq 0) 'the owner wrapper parses before its boundary helpers are loaded'
    foreach ($name in 'Resolve-R3TsConfigPath', 'Assert-R3TsConfigExtends', 'Assert-R3CompilerOutputDirectories') {
      $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name }, $true)
      Assert ($null -ne $definition) "the wrapper defines $name"
      Invoke-Expression $definition.Extent.Text
    }

    $repoRoot = [IO.Path]::GetFullPath((Join-Path (Join-Path $Source '..') '..'))
    $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $tsc = [IO.Path]::Combine($repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
    Assert (Test-Path -LiteralPath $tsc -PathType Leaf) 'the pinned TypeScript CLI is present for boundary tests'
    $root = Join-Path ([IO.Path]::GetTempPath()) ('r3-ts-' + [guid]::NewGuid().ToString('N'))
    $project = [IO.Path]::Combine($root, 'packages', 'core')
    New-Item -ItemType Directory -Path (Join-Path $project 'src') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $root 'tsconfig.json'), '{"files":[],"references":[{"path":"./packages/core"}]}')
    [IO.File]::WriteAllText((Join-Path $project 'tsconfig.json'), '{"compilerOptions":{"composite":true,"outDir":"dist","rootDir":"src"},"files":["src/index.ts"]}')
    [IO.File]::WriteAllText([IO.Path]::Combine($project, 'src', 'index.ts'), 'export const value = 1;')
    try {
      Assert-R3CompilerOutputDirectories $root $node $tsc
      [IO.File]::WriteAllText((Join-Path $project 'tsconfig.json'), '{"compilerOptions":{"composite":true,"outDir":"dist","rootDir":"src","tsBuildInfoFile":"tsconfig.tsbuildinfo"},"files":["src/index.ts"]}')
      Assert-R3CompilerOutputDirectories $root $node $tsc

      [IO.File]::WriteAllText((Join-Path $root 'tsconfig.json'), '{"files":[],"references":[{"path":"../outside"}]}')
      Assert-ThrowsLike { Assert-R3CompilerOutputDirectories $root $node $tsc } '*project graph or config inheritance escapes the reviewed repository*'
      [IO.File]::WriteAllText((Join-Path $root 'tsconfig.json'), '{"files":[],"references":[{"path":"./packages/core"}]}')
      [IO.File]::WriteAllText((Join-Path $project 'tsconfig.json'), '{"compilerOptions":{"composite":true,"outDir":"../escape","rootDir":"src"},"files":["src/index.ts"]}')
      Assert-ThrowsLike { Assert-R3CompilerOutputDirectories $root $node $tsc } '*output escapes its reviewed dist directory*'
      [IO.File]::WriteAllText((Join-Path $project 'tsconfig.json'), '{"compilerOptions":{"composite":true,"outDir":"dist","rootDir":"src","tsBuildInfoFile":"../escape.tsbuildinfo"},"files":["src/index.ts"]}')
      Assert-ThrowsLike { Assert-R3CompilerOutputDirectories $root $node $tsc } '*tsBuildInfoFile escapes its reviewed dist directory*'
      [IO.File]::WriteAllText((Join-Path $project 'tsconfig.json'), '{"extends":"../../../outside/base.json","compilerOptions":{"composite":true,"outDir":"dist","rootDir":"src"},"files":["src/index.ts"]}')
      Assert-ThrowsLike { Assert-R3CompilerOutputDirectories $root $node $tsc } '*project graph or config inheritance escapes the reviewed repository*'
    } finally {
      Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  Test-Case 'r3-run owner flow builds, qualifies, commits a canary-only snapshot in a temp clone and runs the fixed operation' {
    $f = New-R3OwnerFixture
    $result = Invoke-R3OwnerFixture $f
    Assert-R3AssignmentArrays $f.assignment 'synthetic-canary'
    Assert (($f.calls -join ',') -ceq 'reviewed,sandbox,hello,trust-control-plane,clone,build,reviewed,qualify,profile,prepare,run') ("ordered steps: " + ($f.calls -join ','))
    Assert ($f.cloneFiles.Count -eq 1 -and $f.cloneFiles[0] -ceq 'canary.json' -and $f.cloneParent -ceq $f.head) 'the snapshot is canary.json alone on top of the reviewed commit'
    Assert ($f.assignment.source.base -ceq $f.head -and $f.assignment.risk -ceq 'R3' -and $f.assignment.source.repository -like "$($f.scratch)*") 'the assignment names the temporary clone and reviewed base'
    $run = $f.cconArgs[$f.cconArgs.Count - 1]
    $expected = @('r3-run', $run[1], '--verify', $f.review, '--operation', 'synthetic-canary', '--timeout', '300', '--max-output', '65536', '--runner-profile', $f.profile, '--owner-hello-sha256', $f.hello)
    Assert (($run -join '|') -ceq ($expected -join '|')) ("exact r3-run arguments: " + ($run -join ' '))
    Assert ((@($f.cconArgs | ForEach-Object { $_ -join ' ' }) -join ' ') -notmatch '--yes|--approve|--approval-id|--signature') 'no approval or Hello answer is ever passed'
    Assert ([string](& git -C $f.repo rev-parse HEAD) -ceq $f.head -and -not @(& git -C $f.repo status --porcelain).Count) "the owner's checkout gained no commit or file"
    Assert (-not @(Get-ChildItem -LiteralPath $f.scratch -Force).Count) 'the temporary clone and assignment were removed'
    $record = [IO.File]::ReadAllText($result.evidencePath) | ConvertFrom-Json
    Assert ($record.limits.timeoutSeconds -eq 300) 'synthetic evidence records the fixed 300-second timeout'
    Assert ($result.status -ceq 'completed' -and $record.label -ceq 'SYNTHETIC' -and $record.outcome.status -ceq 'completed' -and $record.reviewSha256 -ceq $f.review -and $record.sourceCommit -ceq $f.assignment.source.commit) 'evidence records the bound result'
    Assert ($f.output.Count -eq 4 -and $f.output[0].Contains($f.profile) -and $f.output[2] -ceq "Evidence file (private): $($result.evidencePath)" -and $f.output[3].StartsWith('Result: completed')) ("printed: " + ($f.output -join ' / '))
  }

  Test-Case 'r3-run build and test use the exact committed tree, stage offline inputs, and bind the selected operation' {
    foreach ($operation in 'build', 'test') {
      $f = New-R3OwnerFixture
      $result = Invoke-R3OwnerFixture $f $operation
      Assert-R3AssignmentArrays $f.assignment $operation
      Assert (($f.calls -join ',') -ceq 'reviewed,sandbox,hello,trust-control-plane,clone,stage,build,reviewed,qualify,profile,prepare,run') "$operation ordering: $($f.calls -join ',')"
      Assert ($f.cloneFiles -contains 'package.json' -and $f.cloneFiles -contains 'package-lock.json' -and $f.cloneFiles.Count -eq 3) "$operation snapshot retains the committed package and lock files"
      Assert ($f.assignment.source.commit -ceq $f.head -and $f.assignment.source.base -ceq ([string](& git -C $f.repo rev-parse "$($f.head)^"))) "$operation assignment binds the exact committed snapshot"
      $run = $f.cconArgs[$f.cconArgs.Count - 1]
      $expected = @('r3-run', $run[1], '--verify', $f.review, '--operation', $operation, '--timeout', '1800', '--max-output', '65536', '--runner-profile', $f.profile, '--owner-hello-sha256', $f.hello, '--toolchain', $run[-1])
      Assert (($run -join '|') -ceq ($expected -join '|') -and $run[-1] -like '*toolchain') "$operation receives the fixed offline timeout and staged toolchain"
      $record = [IO.File]::ReadAllText($result.evidencePath) | ConvertFrom-Json
      Assert ($record.limits.timeoutSeconds -eq 1800) "$operation evidence records the fixed 1800-second timeout"
      Assert ($result.status -ceq 'completed' -and $record.label -ceq 'R3-OFFLINE' -and $record.operation -ceq $operation -and $record.outcome.offlineToolchain.npmCacheSha256 -ceq ('d' * 64)) "$operation evidence binds its offline result"
      Assert (-not @(Get-ChildItem -LiteralPath $f.scratch -Force).Count) "$operation temporary source and toolchain were removed"
    }
  }

  Test-Case 'r3-run owner flow refuses a dirty or stale checkout before building or prompting' {
    $f = New-R3OwnerFixture
    [IO.File]::WriteAllText((Join-Path $f.repo 'untracked.txt'), 'dirty')
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f } '*clean checkout*'
    Assert (($f.calls -join ',') -ceq 'reviewed') 'nothing ran after the refusal'
    $f = New-R3OwnerFixture
    [IO.File]::WriteAllText((Join-Path $f.repo 'readme.txt'), 'changed')
    & git -C $f.repo -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit --quiet -am ahead
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f } '*must match the fetched origin/main*'
    Assert (($f.calls -join ',') -ceq 'reviewed' -and -not $f.cconArgs.Count) 'a checkout ahead of origin/main runs nothing'
  }

  Test-Case 'r3-run owner flow refuses repository JavaScript before explicit trust of the reviewed control-plane commit' {
    $f = New-R3OwnerFixture
    $f.ops.ConfirmControlPlane = { param($commit) $f.calls.Add('trust-control-plane'); throw 'owner declined trust' }.GetNewClosure()
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f } '*owner declined trust*'
    Assert (($f.calls -join ',') -ceq 'reviewed,sandbox,hello,trust-control-plane') 'no clone, dependency bootstrap, qualification or repository CLI code runs without explicit commit trust'
    Assert (-not $f.cconArgs.Count) 'the protected CLI is never called before explicit control-plane trust'
  }

  Test-Case 'r3-run owner flow fails closed on a bad fingerprint, an unqualified host or a different recorded profile' {
    $f = New-R3OwnerFixture @{ hello = 'not-a-digest' }
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f } '*Hello enrollment fingerprint must be*'
    Assert (-not $f.calls.Contains('build')) 'nothing is built for a malformed fingerprint'
    $f = New-R3OwnerFixture @{ qualified = $false }
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f } '*not qualified*networking is not disabled*'
    Assert (-not $f.calls.Contains('profile') -and $f.calls.Contains('clone') -and $f.calls.Contains('build')) 'an unqualified host refuses before profile or launch'
    $f = New-R3OwnerFixture @{ typedProfile = ('d' * 64) }
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f } '*differs from the observed one*'
    Assert ($f.calls.Contains('clone') -and $f.calls.Contains('build') -and -not $f.calls.Contains('run')) 'an unknown profile is never approved or run'
  }

  Test-Case 'r3-run owner flow preserves a pre-launch offline refusal and cleans up' {
    $f = New-R3OwnerFixture @{ runStatus = 'refused'; runExit = 1 }
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f 'build' } "VOID: r3-run ended 'refused'*"
    $evidence = @(Get-ChildItem -LiteralPath (Join-Path $f.state 'r3-run') -Filter '*.json')
    Assert ($evidence.Count -eq 1) 'the refusal creates one private evidence record'
    $record = [IO.File]::ReadAllText($evidence[0].FullName) | ConvertFrom-Json
    Assert ($record.outcome.status -ceq 'refused' -and $record.outcome.blocker -ceq 'fixture blocker' -and $null -eq $record.offlineToolchain) 'evidence preserves the refusal without inventing a toolchain binding'
    Assert ($f.output[-1] -ceq 'Result: refused. fixture blocker') 'the owner sees the refusal blocker'
    Assert (-not @(Get-ChildItem -LiteralPath $f.scratch -Force).Count) 'scratch is removed after refusal'
  }

  Test-Case 'r3-run owner flow records a refused or ambiguous launch as VOID and cleans up' {
    $f = New-R3OwnerFixture @{ runStatus = 'ambiguous'; runExit = 1 }
    Assert-ThrowsLike { Invoke-R3OwnerFixture $f } "VOID: r3-run ended 'ambiguous'*"
    $evidence = @(Get-ChildItem -LiteralPath (Join-Path $f.state 'r3-run') -Filter '*.json')
    Assert ($evidence.Count -eq 1 -and ([IO.File]::ReadAllText($evidence[0].FullName) | ConvertFrom-Json).outcome.status -ceq 'ambiguous') 'the ambiguous outcome is preserved as evidence'
    Assert ($f.output[$f.output.Count - 1] -ceq 'Result: ambiguous. fixture blocker') ("printed: " + ($f.output -join ' / '))
    Assert (-not @(Get-ChildItem -LiteralPath $f.scratch -Force).Count) 'the temporary clone was removed after a failed run'
  }
} finally {
  foreach ($temp in $script:Temps) { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host ("Tier 1: {0} passed, {1} failed (PowerShell {2} {3})" -f $script:Passed, $script:Failures.Count, $PSVersionTable.PSVersion, $PSVersionTable.PSEdition)
if ($script:Failures.Count) { exit 1 }
exit 0
