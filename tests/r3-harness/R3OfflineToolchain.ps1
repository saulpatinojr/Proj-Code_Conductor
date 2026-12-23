# Owner-side, fail-closed staging for one offline build or test launch.

function Get-R3OfflineChecksum([string]$Checksums, [string]$FileName) {
  $pattern = '\A([a-f0-9]{64})[ \t]+\*?' + [regex]::Escape($FileName) + '\z'
  $digests = @($Checksums -split '\r?\n' | ForEach-Object { if ($_ -cmatch $pattern) { $Matches[1] } })
  if ($digests.Count -ne 1) { throw "The official checksum source must contain exactly one entry for $FileName." }
  return $digests[0]
}

function Invoke-R3OfflineDownload([string]$Uri, [string]$Destination) {
  if ($Uri -cnotmatch '\Ahttps://') { throw 'Offline toolchain downloads must use HTTPS.' }
  $protocols = [Net.ServicePointManager]::SecurityProtocol
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Uri -UseBasicParsing -MaximumRedirection 5 -TimeoutSec 120 -OutFile $Destination
  } catch {
    throw 'An official offline toolchain archive could not be downloaded over HTTPS.'
  } finally { [Net.ServicePointManager]::SecurityProtocol = $protocols }
  if (-not (Test-Path -LiteralPath $Destination -PathType Leaf) -or (Get-Item -LiteralPath $Destination).Length -gt 128MB) {
    throw 'An official offline toolchain archive is missing or larger than 128 MiB.'
  }
}

function Invoke-R3OfflineTextRequest([string]$Uri, [hashtable]$Headers = @{}) {
  if ($Uri -cnotmatch '\Ahttps://') { throw 'Offline toolchain metadata must be retrieved over HTTPS.' }
  $protocols = [Net.ServicePointManager]::SecurityProtocol
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    return Invoke-WebRequest -Uri $Uri -UseBasicParsing -MaximumRedirection 5 -TimeoutSec 60 -Headers $Headers
  } catch {
    throw 'An official offline toolchain checksum or release record could not be retrieved.'
  } finally { [Net.ServicePointManager]::SecurityProtocol = $protocols }
}

# Reduces npm's stderr to one allowlisted code so a staging failure is diagnosable after scratch is
# deleted, without surfacing log text, URLs, paths, credentials or environment values.
function Get-R3NpmFailureCode([string]$StderrPath) {
  $allowed = @(
    'EUSAGE', 'ECONFIG', 'EINTEGRITY', 'ENOTCACHED', 'ELOCKVERIFY', 'EJSONPARSE', 'EBADENGINE', 'EBADPLATFORM',
    'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPROTO',
    'E401', 'E403', 'E404', 'E407', 'E429', 'E500', 'E502', 'E503',
    'EPERM', 'EACCES', 'EBUSY', 'ENOSPC', 'ENOENT', 'EEXIST',
    'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED')
  if (-not (Test-Path -LiteralPath $StderrPath -PathType Leaf)) { return 'no-stderr' }
  $buffer = New-Object byte[] 65536
  $stream = [IO.File]::OpenRead($StderrPath)
  try { $read = $stream.Read($buffer, 0, $buffer.Length) } finally { $stream.Dispose() }
  $text = [Text.Encoding]::UTF8.GetString($buffer, 0, $read)
  if ($text -cmatch 'double-loading config') { return 'config-double-load' }
  foreach ($match in [regex]::Matches($text, '(?m)^npm (?:error|ERR!) code ([A-Z0-9_]{2,40})\s*$')) {
    if ($allowed -ccontains $match.Groups[1].Value) { return $match.Groups[1].Value }
  }
  return 'unclassified'
}

function New-R3OfflineToolchain {
  param(
    [Parameter(Mandatory)][string]$Repository,
    [Parameter(Mandatory)][string]$ScratchRoot,
    [Parameter(Mandatory)][string]$NodeExecutable
  )

  if (Test-Path -LiteralPath (Join-Path $Repository '.npmrc') -PathType Leaf) {
    throw 'Offline dependency staging refuses a project .npmrc; review its settings and remove credentials before retrying.'
  }
  $nodeRelease = Get-R3NodeRelease $NodeExecutable
  $nodeArch = [string]($nodeRelease.archiveEntry -split '/')[0]
  $nodeVersion = [string]$nodeRelease.version
  $nodeFile = "node-v$nodeVersion-$nodeArch.zip"
  $gitVersionText = (& git --version 2>$null)
  if ($LASTEXITCODE -ne 0 -or $gitVersionText -cnotmatch '\Agit version (\d+\.\d+\.\d+(?:\.\d+)?)\.windows\.(\d+)\z') {
    throw 'The installed Git version cannot be matched to an official Git for Windows MinGit release.'
  }
  $gitVersion = $Matches[1]
  $gitRevision = [int]$Matches[2]
  $gitReleaseTag = "v$gitVersion.windows.$($Matches[2])"
  # Git for Windows names assets with the base version for .windows.1 and appends .N for later revisions.
  $gitAssetVersion = if ($gitRevision -gt 1) { "$gitVersion.$gitRevision" } else { $gitVersion }
  $gitArch = if ($nodeArch -ceq 'win-arm64') { 'arm64' } else { '64-bit' }
  $gitFile = "MinGit-$gitAssetVersion-$gitArch.zip"
  $toolchainRoot = Join-Path $ScratchRoot 'toolchain'
  $downloadRoot = Join-Path $ScratchRoot 'downloads'
  $null = New-Item -ItemType Directory -Path $toolchainRoot, $downloadRoot

  $nodeChecksums = Invoke-R3OfflineTextRequest "https://nodejs.org/dist/v$nodeVersion/SHASUMS256.txt"
  $nodeSha256 = Get-R3OfflineChecksum ([string]$nodeChecksums.Content) $nodeFile
  $nodeZipPath = Join-Path $toolchainRoot $nodeFile
  Invoke-R3OfflineDownload "https://nodejs.org/dist/v$nodeVersion/$nodeFile" $nodeZipPath
  if ((Get-R3Sha256 $nodeZipPath) -cne $nodeSha256) { throw 'The Node.js archive does not match the official SHASUMS256.txt digest.' }

  $headers = @{ 'User-Agent' = 'Architect-Code-Conductor-R3'; 'Accept' = 'application/vnd.github+json' }
  $releaseResponse = Invoke-R3OfflineTextRequest "https://api.github.com/repos/git-for-windows/git/releases/tags/$gitReleaseTag" $headers
  $release = $releaseResponse.Content | ConvertFrom-Json
  $assets = @($release.assets | Where-Object { $_.name -ceq $gitFile })
  if ($assets.Count -ne 1 -or $assets[0].digest -cnotmatch '\Asha256:([a-f0-9]{64})\z') {
    throw 'The Git for Windows release must publish exactly one MinGit asset with a SHA-256 digest.'
  }
  $gitSha256 = $Matches[1]
  $gitUri = [string]$assets[0].browser_download_url
  $expectedPrefix = "https://github.com/git-for-windows/git/releases/download/$gitReleaseTag/"
  if (-not $gitUri.StartsWith($expectedPrefix, [StringComparison]::Ordinal) -or [IO.Path]::GetFileName($gitUri) -cne $gitFile) {
    throw 'The MinGit asset URL does not match its official release and exact pinned filename.'
  }
  $gitZipPath = Join-Path $toolchainRoot $gitFile
  Invoke-R3OfflineDownload $gitUri $gitZipPath
  if ((Get-R3Sha256 $gitZipPath) -cne $gitSha256) { throw 'The MinGit archive does not match the official GitHub release digest.' }

  $nodeExtract = Join-Path $ScratchRoot 'node-runtime'
  Expand-Archive -LiteralPath $nodeZipPath -DestinationPath $nodeExtract
  $nodeDir = Join-Path $nodeExtract ($nodeFile -replace '\.zip\z', '')
  $pinnedNode = Join-Path $nodeDir 'node.exe'
  $npmCli = Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'
  if (-not (Test-Path -LiteralPath $pinnedNode -PathType Leaf) -or -not (Test-Path -LiteralPath $npmCli -PathType Leaf)) {
    throw 'The official Node.js archive is missing node.exe or its bundled npm CLI.'
  }

  $gitExtract = Join-Path $ScratchRoot 'git-runtime'
  Expand-Archive -LiteralPath $gitZipPath -DestinationPath $gitExtract
  $gitCmd = Join-Path $gitExtract 'cmd'
  if (-not (Test-Path -LiteralPath (Join-Path $gitCmd 'git.exe') -PathType Leaf)) { throw 'The official MinGit archive is missing cmd\\git.exe.' }

  $lockPath = Join-Path $Repository 'package-lock.json'
  if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) { throw 'Offline dependency staging requires the committed package-lock.json.' }
  $lockSha256 = Get-R3Sha256 $lockPath
  $npmCacheWork = Join-Path $ScratchRoot 'npm-cache-work'
  $npmCache = Join-Path $toolchainRoot 'npm-cache'
  # npm refuses one file as both user and global config ("double-loading config"), so each gets its own empty file.
  $emptyUserConfig = Join-Path $ScratchRoot 'empty-user.npmrc'
  $emptyGlobalConfig = Join-Path $ScratchRoot 'empty-global.npmrc'
  $emptyGitConfig = Join-Path $ScratchRoot 'empty.gitconfig'
  $temp = Join-Path $ScratchRoot 'temp'
  $stdout = Join-Path $ScratchRoot 'npm-ci.stdout.log'
  $stderr = Join-Path $ScratchRoot 'npm-ci.stderr.log'
  $null = New-Item -ItemType Directory -Path $npmCacheWork, $npmCache, $temp, (Join-Path $ScratchRoot 'profile\AppData\Roaming'), (Join-Path $ScratchRoot 'profile\AppData\Local')
  [IO.File]::WriteAllText($emptyUserConfig, '')
  [IO.File]::WriteAllText($emptyGlobalConfig, '')
  [IO.File]::WriteAllText($emptyGitConfig, '')

  $oldEnvironment = @{}
  Get-ChildItem Env: | ForEach-Object { $oldEnvironment[$_.Name] = $_.Value }
  try {
    Get-ChildItem Env: | ForEach-Object { Remove-Item ("Env:\" + $_.Name) -ErrorAction SilentlyContinue }
    $env:SystemRoot = [Environment]::GetFolderPath('Windows')
    $env:SystemDrive = [IO.Path]::GetPathRoot($env:SystemRoot).TrimEnd('\')
    $env:ComSpec = Join-Path $env:SystemRoot 'System32\cmd.exe'
    $env:PATHEXT = '.COM;.EXE;.BAT;.CMD'
    $env:OS = 'Windows_NT'
    $env:TEMP = $temp; $env:TMP = $temp
    $env:USERPROFILE = Join-Path $ScratchRoot 'profile'
    $env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'
    $env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
    $env:HOME = $env:USERPROFILE
    $env:PATH = @($nodeDir, $gitCmd, (Join-Path $gitExtract 'mingw64\bin'), (Join-Path $gitExtract 'usr\bin'), (Join-Path $env:SystemRoot 'System32'), $env:SystemRoot) -join ';'
    $env:GIT_CONFIG_NOSYSTEM = '1'; $env:GIT_CONFIG_GLOBAL = $emptyGitConfig; $env:GIT_TERMINAL_PROMPT = '0'
    $arguments = '"{0}" ci --ignore-scripts --cache "{1}" --userconfig "{2}" --globalconfig "{3}" --no-audit --no-fund' -f $npmCli, $npmCacheWork, $emptyUserConfig, $emptyGlobalConfig
    $process = Start-Process -FilePath $pinnedNode -ArgumentList $arguments -WorkingDirectory $Repository -NoNewWindow -Wait -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    if ($process.ExitCode -ne 0) {
      throw "npm ci --ignore-scripts failed while staging the lockfile cache (exit $($process.ExitCode), npm code $(Get-R3NpmFailureCode $stderr)); no guest was launched."
    }
  } finally {
    Get-ChildItem Env: | ForEach-Object { Remove-Item ("Env:\" + $_.Name) -ErrorAction SilentlyContinue }
    foreach ($name in $oldEnvironment.Keys) { Set-Item ("Env:\" + $name) $oldEnvironment[$name] }
  }
  if ((Get-R3Sha256 $lockPath) -cne $lockSha256) { throw 'The committed package-lock.json changed while its offline cache was staged.' }

  $cacheSource = Join-Path $npmCacheWork '_cacache'
  if (-not (Test-Path -LiteralPath $cacheSource -PathType Container)) { throw 'npm ci did not produce the expected content cache.' }
  $reparse = @(Get-ChildItem -LiteralPath $cacheSource -Force -Recurse | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })
  if ($reparse.Count) { throw 'The npm content cache contains a reparse point.' }
  Copy-Item -LiteralPath $cacheSource -Destination (Join-Path $npmCache '_cacache') -Recurse
  $manifest = [ordered]@{
    version = 1
    node = @{ version = $nodeVersion; file = $nodeFile; sha256 = $nodeSha256 }
    git = @{ version = $gitAssetVersion; file = $gitFile; sha256 = $gitSha256 }
  }
  [IO.File]::WriteAllText((Join-Path $toolchainRoot 'toolchain.json'), ($manifest | ConvertTo-Json -Depth 4 -Compress), [Text.UTF8Encoding]::new($false))
  return $toolchainRoot
}
