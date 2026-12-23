# Owner flow for one fixed `ccon r3-run` launch (Start-R3Run.ps1). Side effects are passed in as
# $Ops so ordering and fail-closed paths can be tested without a guest or an owner prompt.
# Approval and Windows Hello are never answered here: `ccon r3-run` asks the owner in this console.

$script:R3RunTimeoutSeconds = 300
$script:R3RunOfflineTimeoutSeconds = 1800
$script:R3RunMaxOutputBytes = 65536
$script:R3RunCanary = '{"kind":"synthetic-canary","emitBytes":64,"sleepMilliseconds":0,"exitCode":0}'

function ConvertFrom-R3CconJson([hashtable]$Result, [string]$Step) {
  if ($null -eq $Result -or -not $Result.stdout) { throw "$Step returned no result (exit code $($Result.exitCode))." }
  try { return $Result.stdout | ConvertFrom-Json } catch { throw "$Step returned output that is not JSON." }
}

function Assert-R3Sha256([string]$Value, [string]$Label) {
  if ($Value -cnotmatch '\A[a-f0-9]{64}\z') { throw "$Label must be a full lowercase SHA-256." }
}

function Invoke-R3Git([string]$Repo, [string[]]$Arguments) {
  $output = & git --no-optional-locks -c core.fsmonitor=false -C $Repo @Arguments
  if ($LASTEXITCODE -ne 0) { throw "git $($Arguments[0]) failed in the temporary clone." }
  return $output
}

function Write-R3Utf8File([string]$Path, [string]$Text) {
  [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false))
}

function Get-R3OutcomeProperty($Object, [string]$Name) {
  if ($null -ne $Object) {
    $property = $Object.PSObject.Properties[$Name]
    if ($null -ne $property) { return ,$property.Value }
  }
  return ,$null
}

<#
  $Ops keys (all scriptblocks):
    ReviewedCommit {param($repo)} -> 40-hex commit; refuses a dirty checkout or one that is not origin/main
    SandboxReady   {}             -> throws when Windows Sandbox is missing or another one is running
    ReadHelloPin   {}             -> the owner's separately recorded Hello enrollment fingerprint
    ConfirmControlPlane {param($commit)} -> the owner confirms this exact repository commit may execute on the host
    Build          {param($repo, $toolchain)} -> fixed CLI bootstrap; never runs repository build/test scripts
    StageOfflineToolchain {param($repo, $scratch)} -> pinned archives and lockfile cache
    ReadProfilePin {param($observed)} -> the runner profile digest the owner recorded
    Clone          {param($repo, $destination)} -> a full clone of $repo at $destination
    Ccon           {param([string[]]$arguments)} -> @{ exitCode; stdout }
    Write          {param($text)}
#>
function Invoke-R3OwnerRun {
  param(
    [Parameter(Mandatory)][string]$RepoRoot,
    [Parameter(Mandatory)][string]$StateRoot,
    [Parameter(Mandatory)][hashtable]$Ops,
    [ValidateSet('synthetic-canary', 'build', 'test')][string]$Operation = 'synthetic-canary',
    [string]$ScratchParent = [IO.Path]::GetTempPath()
  )
  $offline = $Operation -ceq 'build' -or $Operation -ceq 'test'
  $timeoutSeconds = if ($offline) { $script:R3RunOfflineTimeoutSeconds } else { $script:R3RunTimeoutSeconds }
  $reviewedCommit = & $Ops.ReviewedCommit $RepoRoot
  if ($reviewedCommit -cnotmatch '\A[a-f0-9]{40}\z') { throw 'Cannot resolve the reviewed main commit.' }
  & $Ops.SandboxReady
  $helloPin = [string](& $Ops.ReadHelloPin)
  Assert-R3Sha256 $helloPin 'The Windows Hello enrollment fingerprint'
  if (-not $Ops.ContainsKey('ConfirmControlPlane')) { throw 'The owner must explicitly trust the exact R3 control-plane commit before any repository JavaScript executes.' }
  & $Ops.ConfirmControlPlane $reviewedCommit

  $scratch = Join-Path $ScratchParent ('r3-run-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $scratch
  try {
    $clone = Join-Path $scratch 'source'
    & $Ops.Clone $RepoRoot $clone
    if ((Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD')) -cne $reviewedCommit) { throw 'The temporary clone is not at the reviewed main commit.' }
    if ((Invoke-R3Git $clone @('rev-parse', '--is-shallow-repository')) -cne 'false') { throw 'The temporary clone is shallow.' }

    $toolchain = $null
    if ($offline) {
      $sourceCommit = [string](Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD'))
      $baseCommit = [string](Invoke-R3Git $clone @('rev-parse', '--verify', "$sourceCommit^"))
      $sourceFiles = @(Invoke-R3Git $clone @('ls-tree', '-r', '--name-only', $sourceCommit))
      if ($sourceFiles -cnotcontains 'package.json' -or $sourceFiles -cnotcontains 'package-lock.json') {
        throw 'The reviewed snapshot must contain package.json and package-lock.json.'
      }
      if ((Get-R3Sha256 (Join-Path $clone 'package-lock.json')) -cne (Get-R3Sha256 (Join-Path $RepoRoot 'package-lock.json'))) {
        throw 'The staged offline dependency cache does not match the reviewed snapshot lockfile.'
      }
      if (-not $Ops.ContainsKey('StageOfflineToolchain')) { throw 'Offline toolchain staging is unavailable; no guest was launched.' }
      $toolchain = [string](& $Ops.StageOfflineToolchain $clone $scratch)
      if (-not $toolchain -or -not (Test-Path -LiteralPath (Join-Path $toolchain 'toolchain.json') -PathType Leaf)) {
        throw 'Offline toolchain staging did not produce toolchain.json; no guest was launched.'
      }
      if ((Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD')) -cne $sourceCommit) {
        throw 'The reviewed snapshot changed while the offline toolchain was staged.'
      }
    }

    & $Ops.Build $clone $toolchain
    if ((& $Ops.ReviewedCommit $RepoRoot) -cne $reviewedCommit) { throw 'The reviewed checkout changed during the CLI bootstrap; nothing was launched.' }
    if ((Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD')) -cne $reviewedCommit) {
      throw 'The temporary source snapshot changed during the CLI bootstrap; nothing was launched.'
    }

    $qualify = & $Ops.Ccon @('r3-run', '--qualify', '--owner-hello-sha256', $helloPin)
    $qualification = ConvertFrom-R3CconJson $qualify 'Windows Sandbox qualification'
    $observedProfile = [string]$qualification.runnerProfile.sha256
    if ($qualify.exitCode -ne 0 -or $qualification.qualified -ne $true) {
      $problems = @($qualification.problems) -join '; '
      throw "Windows Sandbox is not qualified on this host: $problems Nothing was approved or started."
    }
    Assert-R3Sha256 $observedProfile 'The observed runner profile digest'
    & $Ops.Write "Runner profile SHA-256: $observedProfile (record it in a separately controlled place before you continue)."
    $profilePin = [string](& $Ops.ReadProfilePin $observedProfile)
    Assert-R3Sha256 $profilePin 'The recorded runner profile digest'
    if ($profilePin -cne $observedProfile) { throw 'The recorded runner profile differs from the observed one; it is not trusted. Nothing was approved or started.' }

    if ($offline) {
      if ((Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD')) -cne $sourceCommit) {
        throw 'The reviewed snapshot changed after the CLI bootstrap.'
      }
    } else {
      # The synthetic source commit exists only in this temporary clone; no repository file reaches the guest.
      $null = Invoke-R3Git $clone @('read-tree', '--empty')
      Write-R3Utf8File (Join-Path $clone 'canary.json') $script:R3RunCanary
      $null = Invoke-R3Git $clone @('add', '--', 'canary.json')
      $hooks = Join-Path $scratch 'no-hooks'
      $null = New-Item -ItemType Directory -Path $hooks
      $null = Invoke-R3Git $clone @('-c', 'user.name=R3 owner run', '-c', 'user.email=r3-owner-run@localhost.invalid', '-c', 'commit.gpgsign=false', '-c', "core.hooksPath=$hooks",
        'commit', '--quiet', '--no-verify', '-m', 'SYNTHETIC: r3-run canary snapshot')
      $sourceCommit = [string](Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD'))
      $baseCommit = $reviewedCommit
      $files = @(Invoke-R3Git $clone @('ls-tree', '-r', '--name-only', 'HEAD'))
      $parents = @(Invoke-R3Git $clone @('rev-list', '--parents', '-n', '1', 'HEAD')) -join ' '
      if ($files.Count -ne 1 -or $files[0] -cne 'canary.json' -or $parents -cne "$sourceCommit $reviewedCommit") {
        throw 'The synthetic snapshot commit is not exactly canary.json on top of the reviewed commit.'
      }
    }

    $manifest = Join-Path $scratch 'manifest.json'
    Write-R3Utf8File $manifest (@{
      runId = 'r3-owner-run'; assignments = @(); results = @(); gates = @()
      task = @{ id = 'r3-owner-run'; objective = "Owner-authorized R3 $Operation of the exact reviewed snapshot"; acceptanceCriteria = @(); constraints = @(); risk = 'R3'; createdAt = '2026-01-01T00:00:00Z' }
    } | ConvertTo-Json -Depth 5)
    $assignment = Join-Path $scratch 'assignment.json'
    $objective = if ($offline) { "Run the fixed R3 $Operation operation on the exact reviewed snapshot in Windows Sandbox" } else { 'SYNTHETIC: run the inert canary on a synthetic snapshot in Windows Sandbox' }
    $acceptanceCriteria = @(if ($offline) {
      'The guest imports the exact approved snapshot, verifies its offline toolchain and committed lockfile, runs only the approved operation, blocks every probe and confirms disposal'
    } else {
      'The guest imports the exact approved synthetic snapshot, every probe is blocked and disposal is confirmed'
    })
    $constraints = @(if ($offline) {
      'No guest network, credentials, cloud targets or R4 actions', "Only the fixed $Operation operation"
    } else {
      'No network, credentials, cloud targets or R4 actions', 'Only the fixed synthetic-canary operation'
    })
    Write-R3Utf8File $assignment (@{
      objective = $objective
      acceptanceCriteria = $acceptanceCriteria
      constraints = $constraints
      risk = 'R3'; provenance = @{ manifest = $manifest }
      source = @{ repository = $clone; base = $baseCommit; commit = $sourceCommit }
    } | ConvertTo-Json -Depth 5)

    $prepared = & $Ops.Ccon @('prepare-assignment', $assignment)
    $review = ConvertFrom-R3CconJson $prepared 'Assignment review'
    if ($prepared.exitCode -ne 0) { throw 'The synthetic assignment was rejected by review; nothing was approved or started.' }
    $reviewSha256 = [string]$review.sha256
    Assert-R3Sha256 $reviewSha256 'The review digest'
    if ([string]$review.assignment.source.commit -cne $sourceCommit -or [string]$review.assignment.source.base -cne $baseCommit) {
      throw 'The reviewed assignment does not name the exact requested snapshot.'
    }

    & $Ops.Write "Approve only if the prompt shows operation $Operation and runner profile $profilePin; Windows Hello asks next."
    $runArguments = @('r3-run', $assignment, '--verify', $reviewSha256, '--operation', $Operation,
      '--timeout', [string]$timeoutSeconds, '--max-output', [string]$script:R3RunMaxOutputBytes,
      '--runner-profile', $profilePin, '--owner-hello-sha256', $helloPin)
    if ($offline) { $runArguments += @('--toolchain', $toolchain) }
    $run = & $Ops.Ccon $runArguments
    $outcome = $null
    try { $outcome = ConvertFrom-R3CconJson $run 'r3-run' } catch { $outcome = $null }

    $evidenceRoot = Join-Path $StateRoot 'r3-run'
    if (-not (Test-Path -LiteralPath $evidenceRoot)) { $null = New-Item -ItemType Directory -Path $evidenceRoot -Force }
    $evidence = Join-Path $evidenceRoot ([guid]::NewGuid().ToString() + '.json')
    Write-R3Utf8File $evidence ([ordered]@{
      label = $(if ($offline) { 'R3-OFFLINE' } else { 'SYNTHETIC' }); kind = 'r3-run-owner'; recordedAt = [DateTime]::UtcNow.ToString('o')
      reviewedCommit = $reviewedCommit; sourceCommit = $sourceCommit; reviewSha256 = $reviewSha256
      runnerProfileSha256 = $profilePin; operation = $Operation
      offlineToolchain = $(if ($offline) { Get-R3OutcomeProperty $outcome 'offlineToolchain' } else { $null })
      limits = @{ timeoutSeconds = $timeoutSeconds; maxOutputBytes = $script:R3RunMaxOutputBytes }
      cconExitCode = $run.exitCode; outcome = $outcome
    } | ConvertTo-Json -Depth 20)

    $status = if ($outcome -and $outcome.PSObject.Properties['status']) { [string]$outcome.status } else { 'no-result' }
    & $Ops.Write "Evidence file (private): $evidence"
    $bound = $run.exitCode -eq 0 -and $status -ceq 'completed' -and
      [string](Get-R3OutcomeProperty $outcome 'reviewSha256') -ceq $reviewSha256 -and
      [string](Get-R3OutcomeProperty $outcome 'operation') -ceq $Operation
    if ($bound -and $offline) {
      $sandbox = Get-R3OutcomeProperty $outcome 'sandbox'
      $guest = Get-R3OutcomeProperty $sandbox 'guest'
      $offlineResult = Get-R3OutcomeProperty $guest 'offline'
      $bound = (Get-R3OutcomeProperty $offlineResult 'operation') -ceq $Operation -and
        (Get-R3OutcomeProperty $offlineResult 'toolchainVerified') -eq $true -and
        (Get-R3OutcomeProperty $offlineResult 'packageLockVerified') -eq $true
      $launch = Get-R3OutcomeProperty $outcome 'launch'
      if ($null -ne $launch) {
        $audit = Get-R3OutcomeProperty $launch 'audit'
        $bound = $bound -and (Get-R3OutcomeProperty $audit 'exitCode') -eq 0
      }
    }
    if ($bound) {
      if ($offline) { & $Ops.Write "Result: completed ($Operation exited 0 in the offline guest; preserve the evidence for independent review)." }
      else { & $Ops.Write 'Result: completed (candidate synthetic result only; preserve the evidence for independent review).' }
      return [pscustomobject]@{ status = 'completed'; evidencePath = $evidence }
    }
    $blocker = if ($outcome -and $outcome.PSObject.Properties['blocker']) { [string]$outcome.blocker } else { '' }
    $message = Format-R3Refusal $blocker @($helloPin, $RepoRoot, $scratch, $env:USERPROFILE, [Environment]::MachineName)
    & $Ops.Write "Result: $status. $message"
    throw "VOID: r3-run ended '$status'. Preserve the private evidence; a retry needs a new approval and a new Windows Hello signature."
  } finally {
    Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
  }
}
