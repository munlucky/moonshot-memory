param(
  [Parameter(Mandatory)][string]$VersionRoot,
  [ValidateSet('User','Process')][string]$Scope='User',
  [string]$Apply,
  [string]$Restore
)
$ErrorActionPreference = 'Stop'
if ($Apply -and $Restore) { throw 'Choose one action' }
$version = (Resolve-Path -LiteralPath $VersionRoot).Path
$receipt = Get-Content -LiteralPath (Join-Path $version 'installed.json') -Raw | ConvertFrom-Json
$bin = Join-Path $version 'node_modules/.bin'
if ($receipt.target -ne $version -or $bin.Contains(';') -or !(Test-Path -LiteralPath (Join-Path $bin 'moonmem.cmd'))) { throw 'Invalid installation' }
$current = [Environment]::GetEnvironmentVariable('Path',$Scope)
function Get-PathDigest([string]$Value) {
  $bytes = [Text.Encoding]::UTF8.GetBytes("$Scope`n$bin`n$Value")
  return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
}
$prefix = "$bin;"
$status = 'preview'
$digest = Get-PathDigest $current
if ($Restore) {
  if (!$current.StartsWith($prefix) -or (Get-PathDigest $current.Substring($prefix.Length)) -ne $Restore) { throw 'PATH conflict' }
  [Environment]::SetEnvironmentVariable('Path',$current.Substring($prefix.Length),$Scope)
  $status = 'restored'
} elseif (($current -split ';').TrimEnd('\') -contains $bin) {
  $status = 'present'
} elseif ($Apply) {
  if ($Apply -ne $digest) { throw 'PATH conflict' }
  [Environment]::SetEnvironmentVariable('Path',($prefix+$current),$Scope)
  $status = 'applied'
}
[pscustomobject]@{status=$status;scope=$Scope;bin=$bin;digest=$digest}
