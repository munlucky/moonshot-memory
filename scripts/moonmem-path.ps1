param(
  [Parameter(Mandatory)][string]$VersionRoot,
  [ValidateSet('User','Process')][string]$Scope='User',
  [string]$Apply,
  [string]$Restore
)
# Puts one fixed folder on PATH. Its moonmem always runs the current release, so an update never changes PATH again.
$ErrorActionPreference = 'Stop'
if ($Apply -and $Restore) { throw 'Choose one action' }
$version = (Resolve-Path -LiteralPath $VersionRoot).Path
$receipt = Get-Content -LiteralPath (Join-Path $version 'installed.json') -Raw | ConvertFrom-Json
$release = Join-Path $version 'node_modules/.bin/moonmem.cmd'
$memory = if ($env:MOONSHOT_MEMORY_HOME) { [IO.Path]::GetFullPath($env:MOONSHOT_MEMORY_HOME) } else { Join-Path $env:USERPROFILE '.moonshot-memory' }
$bin = Join-Path $memory 'bin'
$saved = Join-Path $memory 'path-before.txt'
if ($receipt.target -ne $version -or $bin.Contains(';') -or !(Test-Path -LiteralPath $release)) { throw 'Invalid installation' }
$current = [string][Environment]::GetEnvironmentVariable('Path',$Scope)
function Get-PathDigest([string]$Value) {
  $bytes = [Text.Encoding]::UTF8.GetBytes("$Scope`n$bin`n$Value")
  return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}
# Earlier updates each added their own folder. Only folders of that exact shape are taken out.
$old = [regex]::Escape((Split-Path $version -Parent)) + '[\\/][0-9a-f]{40}[\\/]node_modules[\\/]\.bin[\\/]?$'
function Get-NewPath([string]$Value) {
  $keep = @($Value -split ';' | Where-Object { $_ -notmatch $old -and $_.TrimEnd('\') -ne $bin })
  return (@($bin) + $keep) -join ';'
}
$next = Get-NewPath $current
$status = 'preview'
$digest = Get-PathDigest $current
if ($Restore) {
  $before = if (Test-Path -LiteralPath $saved) { [IO.File]::ReadAllText($saved) } else { $null }
  if ($null -eq $before -or (Get-PathDigest $before) -ne $Restore -or $current -cne (Get-NewPath $before)) { throw 'PATH conflict' }
  [Environment]::SetEnvironmentVariable('Path',$before,$Scope)
  $status = 'restored'
} elseif ($current -ceq $next) {
  $status = 'present'
} elseif ($Apply) {
  if ($Apply -ne $digest) { throw 'PATH conflict' }
  if (!(Test-Path -LiteralPath (Join-Path $bin 'moonmem.cmd'))) {
    # No agent is set up yet, so this release writes its own launcher.
    $dist = Join-Path $version 'node_modules/moonshot-memory/dist'
    $code = 'const [dist,cli]=process.argv.slice(1);const {pathToFileURL}=await import("node:url");(await import(pathToFileURL(dist+"/store/session-extract-bridge.js"))).installLauncher(cli)'
    & node --input-type=module -e $code -- $dist (Join-Path $dist 'cli/main.js')
    if ($LASTEXITCODE -or !(Test-Path -LiteralPath (Join-Path $bin 'moonmem.cmd'))) { throw 'Launcher missing' }
  }
  [IO.File]::WriteAllText($saved,$current)
  [Environment]::SetEnvironmentVariable('Path',$next,$Scope)
  $status = 'applied'
}
[pscustomobject]@{status=$status;scope=$Scope;bin=$bin;digest=$digest;removed=@($current -split ';' | Where-Object { $_ -match $old }).Count}
