# Owner flow for one synthetic `ccon r3-run` launch (Start-R3Run.ps1). Side effects are passed in
# as $Ops so the ordering and fail-closed paths can be tested without a guest, a build or a prompt.
# Approval and Windows Hello are never answered here: `ccon r3-run` asks the owner in this console.

$script:R3RunTimeoutSeconds = 300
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

<#
  $Ops keys (all scriptblocks):
    ReviewedCommit {param($repo)} -> 40-hex commit; refuses a dirty checkout or one that is not origin/main
    SandboxReady   {}             -> throws when Windows Sandbox is missing or another one is running
    ReadHelloPin   {}             -> the owner's separately recorded Hello enrollment fingerprint
    Build          {param($repo)} -> npm ci --ignore-scripts and npm run build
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
    [string]$ScratchParent = [IO.Path]::GetTempPath()
  )
  $reviewedCommit = & $Ops.ReviewedCommit $RepoRoot
  if ($reviewedCommit -cnotmatch '\A[a-f0-9]{40}\z') { throw 'Cannot resolve the reviewed main commit.' }
  & $Ops.SandboxReady
  $helloPin = [string](& $Ops.ReadHelloPin)
  Assert-R3Sha256 $helloPin 'The Windows Hello enrollment fingerprint'

  & $Ops.Build $RepoRoot
  if ((& $Ops.ReviewedCommit $RepoRoot) -cne $reviewedCommit) { throw 'The reviewed checkout changed during the build; nothing was launched.' }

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

  $scratch = Join-Path $ScratchParent ('r3-run-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $scratch
  try {
    # The synthetic source commit exists only in this temporary clone: its parent is the reviewed
    # main commit and its tree holds only canary.json, so no repository file reaches the guest.
    $clone = Join-Path $scratch 'source'
    & $Ops.Clone $RepoRoot $clone
    if ((Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD')) -cne $reviewedCommit) { throw 'The temporary clone is not at the reviewed main commit.' }
    if ((Invoke-R3Git $clone @('rev-parse', '--is-shallow-repository')) -cne 'false') { throw 'The temporary clone is shallow.' }
    $null = Invoke-R3Git $clone @('read-tree', '--empty')
    Write-R3Utf8File (Join-Path $clone 'canary.json') $script:R3RunCanary
    $null = Invoke-R3Git $clone @('add', '--', 'canary.json')
    $hooks = Join-Path $scratch 'no-hooks'
    $null = New-Item -ItemType Directory -Path $hooks
    $null = Invoke-R3Git $clone @('-c', 'user.name=R3 owner run', '-c', 'user.email=r3-owner-run@localhost.invalid', '-c', 'commit.gpgsign=false', '-c', "core.hooksPath=$hooks",
      'commit', '--quiet', '--no-verify', '-m', 'SYNTHETIC: r3-run canary snapshot')
    $sourceCommit = [string](Invoke-R3Git $clone @('rev-parse', '--verify', 'HEAD'))
    $files = @(Invoke-R3Git $clone @('ls-tree', '-r', '--name-only', 'HEAD'))
    $parents = @(Invoke-R3Git $clone @('rev-list', '--parents', '-n', '1', 'HEAD')) -join ' '
    if ($files.Count -ne 1 -or $files[0] -cne 'canary.json' -or $parents -cne "$sourceCommit $reviewedCommit") {
      throw 'The synthetic snapshot commit is not exactly canary.json on top of the reviewed commit.'
    }

    $manifest = Join-Path $scratch 'manifest.json'
    Write-R3Utf8File $manifest (@{
      runId = 'r3-owner-run'; assignments = @(); results = @(); gates = @()
      task = @{ id = 'r3-owner-run'; objective = 'SYNTHETIC provenance for an owner r3-run canary'; acceptanceCriteria = @(); constraints = @(); risk = 'R3'; createdAt = '2026-01-01T00:00:00Z' }
    } | ConvertTo-Json -Depth 5)
    $assignment = Join-Path $scratch 'assignment.json'
    Write-R3Utf8File $assignment (@{
      objective = 'SYNTHETIC: run the inert synthetic canary on the exact reviewed snapshot in Windows Sandbox'
      acceptanceCriteria = @('The guest imports the exact approved snapshot, every probe is blocked and disposal is confirmed')
      constraints = @('No network, credentials, cloud targets or R4 actions', 'Only the fixed synthetic-canary operation')
      risk = 'R3'; provenance = @{ manifest = $manifest }
      source = @{ repository = $clone; base = $reviewedCommit; commit = $sourceCommit }
    } | ConvertTo-Json -Depth 5)

    $prepared = & $Ops.Ccon @('prepare-assignment', $assignment)
    $review = ConvertFrom-R3CconJson $prepared 'Assignment review'
    if ($prepared.exitCode -ne 0) { throw 'The synthetic assignment was rejected by review; nothing was approved or started.' }
    $reviewSha256 = [string]$review.sha256
    Assert-R3Sha256 $reviewSha256 'The review digest'
    if ([string]$review.assignment.source.commit -cne $sourceCommit -or [string]$review.assignment.source.base -cne $reviewedCommit) {
      throw 'The reviewed assignment does not name the synthetic snapshot commit.'
    }

    & $Ops.Write "Approve only if the prompt shows operation synthetic-canary and runner profile $profilePin; Windows Hello asks next."
    $run = & $Ops.Ccon @('r3-run', $assignment, '--verify', $reviewSha256, '--operation', 'synthetic-canary',
      '--timeout', [string]$script:R3RunTimeoutSeconds, '--max-output', [string]$script:R3RunMaxOutputBytes,
      '--runner-profile', $profilePin, '--owner-hello-sha256', $helloPin)
    $outcome = $null
    try { $outcome = ConvertFrom-R3CconJson $run 'r3-run' } catch { $outcome = $null }

    $evidenceRoot = Join-Path $StateRoot 'r3-run'
    if (-not (Test-Path -LiteralPath $evidenceRoot)) { $null = New-Item -ItemType Directory -Path $evidenceRoot -Force }
    $evidence = Join-Path $evidenceRoot ([guid]::NewGuid().ToString() + '.json')
    Write-R3Utf8File $evidence ([ordered]@{
      label = 'SYNTHETIC'; kind = 'r3-run-owner'; recordedAt = [DateTime]::UtcNow.ToString('o')
      reviewedCommit = $reviewedCommit; sourceCommit = $sourceCommit; reviewSha256 = $reviewSha256
      runnerProfileSha256 = $profilePin; operation = 'synthetic-canary'
      limits = @{ timeoutSeconds = $script:R3RunTimeoutSeconds; maxOutputBytes = $script:R3RunMaxOutputBytes }
      cconExitCode = $run.exitCode; outcome = $outcome
    } | ConvertTo-Json -Depth 20)

    $status = if ($outcome -and $outcome.PSObject.Properties['status']) { [string]$outcome.status } else { 'no-result' }
    & $Ops.Write "Evidence file (private): $evidence"
    $bound = $outcome -and [string]$outcome.reviewSha256 -ceq $reviewSha256 -and [string]$outcome.operation -ceq 'synthetic-canary'
    if ($run.exitCode -eq 0 -and $status -ceq 'completed' -and $bound) {
      & $Ops.Write 'Result: completed (candidate synthetic result only; preserve the evidence for independent review).'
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
