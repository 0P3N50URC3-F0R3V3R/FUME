<#
.SYNOPSIS
Builds the release assets, syncs the GitHub tree and (with -Publish) publishes a GitHub release.

.DESCRIPTION
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release.ps1 -Version 0.2.0 [-Prerelease] [-Notes <file or text>] [-Publish]

Without -Publish nothing is written or sent: the checks run and every step is printed as it would happen.
-Version must be semver 2.0. -Prerelease is required exactly when the version has a pre-release part (0.2.0-rc.1).
With -Publish:
  1. the source tree must be clean; if VERSION differs it is set with scripts\set-version.js and committed as "chore: version <v>"
  2. scripts\package.ps1 builds dist\ (skip with -SkipPackage to reuse the current dist\)
  3. dist\release\<v>\ gets fume-<product>-<v>.zip for client-electron, client-dotnet, server-node, server-dotnet and SHA256SUMS.txt
  4. scripts\sync-github.ps1 mirrors the source into -GhRepo and commits "Release <v>"
  5. the GitHub repo is pushed, tagged v<v>, and `gh release create` uploads the four zips and SHA256SUMS.txt
-AssetsOnly stops after step 3 (needs a clean tree and VERSION already equal to -Version).
gh.exe comes from $env:FUME_GH, else F:\claude\FUME-GH\tools\gh\bin\gh.exe.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Version,
    [switch]$Prerelease,
    [string]$Notes,
    [switch]$Publish,
    [switch]$AssetsOnly,
    [switch]$SkipPackage,
    [string]$GhRepo = 'F:\claude\FUME-GH\FUME'
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$Repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$Dist = Join-Path $Repo 'dist'
$GhSlug = '0P3N50URC3-F0R3V3R/FUME'
$Gh = if ($env:FUME_GH) { $env:FUME_GH } else { 'F:\claude\FUME-GH\tools\gh\bin\gh.exe' }
$Tag = "v$Version"
$OutDir = Join-Path $Dist "release\$Version"
$Real = $Publish -or $AssetsOnly
$Products = @(
    @{ Key = 'client-electron'; Dir = 'client' },
    @{ Key = 'client-dotnet'; Dir = 'client-dotnet' },
    @{ Key = 'server-node'; Dir = 'server' },
    @{ Key = 'server-dotnet'; Dir = 'server-dotnet' }
)

function Step([string]$Text) { Write-Host ($(if ($Real) { '==> ' } else { 'would: ' }) + $Text) }

function Format-Arg([string]$Text) { if ($Text -match '\s') { return '"' + $Text + '"' } return $Text }

function Invoke-Native([string]$Exe, [string[]]$ArgList, [string]$Dir = $Repo) {
    Push-Location $Dir
    try { & $Exe @ArgList; if ($LASTEXITCODE -ne 0) { throw "$Exe $($ArgList -join ' ') failed (exit $LASTEXITCODE)" } } finally { Pop-Location }
}

$SetVersion = Join-Path $PSScriptRoot 'set-version.js'
& node -e "process.exit(require(process.argv[1]).isSemver(process.argv[2]) ? 0 : 1)" $SetVersion $Version
if ($LASTEXITCODE -ne 0) { throw "Not a semver 2.0 version: $Version" }
$hasPre = $Version.Contains('-')
if ($hasPre -and -not $Prerelease) { throw "$Version has a pre-release part; pass -Prerelease" }
if ($Prerelease -and -not $hasPre) { throw "-Prerelease needs a version with a pre-release part such as $Version-rc.1" }
if ($Version.Contains('+')) { throw 'Build metadata (+...) is not allowed in a release version' }

$dirty = @(& git -C $Repo status --porcelain --untracked-files=no)
if ($dirty.Count -gt 0) { throw "The source tree has uncommitted changes:`n$($dirty -join "`n")" }

$current = (Get-Content -LiteralPath (Join-Path $Repo 'VERSION') -Raw).Trim()
if ($current -ne $Version) {
    if ($AssetsOnly) { throw "VERSION is $current, not $Version" }
    Step "node scripts\set-version.js $Version; git commit -m `"chore: version $Version`""
    if ($Real) {
        Invoke-Native 'node' @($SetVersion, $Version)
        Invoke-Native 'git' @('add', '-u')
        Invoke-Native 'git' @('commit', '-q', '-m', "chore: version $Version")
    }
} else {
    Invoke-Native 'node' @($SetVersion)
    $drift = @(& git -C $Repo status --porcelain --untracked-files=no)
    if ($drift.Count -gt 0) {
        Step "commit version fields brought in line with VERSION ($Version)"
        if ($Real) {
            Invoke-Native 'git' @('add', '-u')
            Invoke-Native 'git' @('commit', '-q', '-m', "chore: version $Version")
        } else {
            Invoke-Native 'git' @('checkout', '--', '.')
        }
    }
}

if ($Publish) {
    if (-not (Test-Path -LiteralPath $Gh)) { throw "gh not found: $Gh (set FUME_GH)" }
    if (-not (Test-Path -LiteralPath (Join-Path $GhRepo '.git'))) { throw "Not a git repository: $GhRepo" }
    & git -C $GhRepo rev-parse -q --verify "refs/tags/$Tag" 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { throw "Tag $Tag already exists in $GhRepo" }
}

if ($SkipPackage) { Write-Host 'package.ps1 skipped; using the current dist\' }
else {
    Step 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package.ps1'
    if ($Real) { Invoke-Native 'powershell' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\package.ps1') }
}

# Never in an asset: user data, settings, databases, logs, update scratch. Packages inside node_modules are left alone.
function Get-AssetFiles([string]$Root) {
    $prefix = $Root.TrimEnd('\') + '\'
    foreach ($f in [IO.Directory]::EnumerateFiles($Root, '*', [IO.SearchOption]::AllDirectories)) {
        $rel = $f.Substring($prefix.Length)
        $first = $rel.Split('\')[0]
        if ($first -ieq 'data' -or $first -ieq 'update' -or $rel -ieq 'config.json') { continue }
        if ($rel -match '^tools\\depth\\') { continue }
        if ($rel -notmatch '(^|\\)node_modules\\' -and $rel -match '\.(db|db-wal|db-shm|log)$|\.db\.bak') { continue }
        $rel -replace '\\', '/'
    }
}

$assets = @()
foreach ($p in $Products) {
    $name = "fume-$($p.Key)-$Version.zip"
    $assets += $name
    $src = Join-Path $Dist $p.Dir
    if (-not $Real) {
        Step "zip dist\$($p.Dir) -> dist\release\$Version\$name"
        if (-not (Test-Path -LiteralPath $src)) { Write-Host "  note: dist\$($p.Dir) does not exist yet" }
        continue
    }
    if (-not (Test-Path -LiteralPath $src)) { throw "Missing dist\$($p.Dir); run without -SkipPackage" }
    [void][IO.Directory]::CreateDirectory($OutDir)
    $zip = Join-Path $OutDir $name
    if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
    $list = Join-Path $OutDir "$($p.Key).filelist.tmp"
    $files = @(Get-AssetFiles $src)
    [IO.File]::WriteAllLines($list, [string[]]$files, (New-Object Text.UTF8Encoding($false)))
    Write-Host "==> $name ($($files.Count) files)"
    & (Join-Path $env:SystemRoot 'System32\tar.exe') -a -cf $zip -C $src -T $list
    $code = $LASTEXITCODE
    Remove-Item -LiteralPath $list -Force
    if ($code -ne 0) { throw "tar failed for $name (exit $code)" }
}

if ($Real) {
    $lines = foreach ($name in $assets) {
        $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $OutDir $name)).Hash.ToLowerInvariant()
        "$hash  $name"
    }
    [IO.File]::WriteAllText((Join-Path $OutDir 'SHA256SUMS.txt'), (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))
    $lines | ForEach-Object { Write-Host $_ }
} else {
    Step "write dist\release\$Version\SHA256SUMS.txt"
}

if ($AssetsOnly) { Write-Host "Assets in $OutDir"; return }

$syncArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'sync-github.ps1'), '-Target', $GhRepo)
if ($Publish) {
    Step "sync-github.ps1 -Target $GhRepo -Commit `"Release $Version`" -Push"
    & powershell @($syncArgs + @('-Commit', "Release $Version", '-Push'))
    if ($LASTEXITCODE -ne 0) { throw 'sync-github.ps1 failed' }
} else {
    Step "sync-github.ps1 -Target $GhRepo -Commit `"Release $Version`" -Push (plan below)"
    & powershell @($syncArgs + @('-DryRun', '-AllowDirty', '-Quiet'))
    if ($LASTEXITCODE -ne 0) { throw 'sync-github.ps1 failed' }
}

$release = @('release', 'create', $Tag, '--repo', $GhSlug, '--verify-tag', '--title', "FUME $Version")
if ($Prerelease) { $release += '--prerelease' }
if ($Notes) {
    if (Test-Path -LiteralPath $Notes -PathType Leaf) { $release += @('--notes-file', (Resolve-Path -LiteralPath $Notes).Path) }
    else { $release += @('--notes', $Notes) }
} else { $release += @('--notes', "FUME $Version") }
$release += @($assets | ForEach-Object { Join-Path $OutDir $_ })
$release += (Join-Path $OutDir 'SHA256SUMS.txt')

Step "git -C $GhRepo tag $Tag; git -C $GhRepo push origin $Tag"
Step ("$Gh " + (($release | ForEach-Object { Format-Arg $_ }) -join ' '))
if ($Publish) {
    Invoke-Native 'git' @('tag', $Tag) $GhRepo
    Invoke-Native 'git' @('push', 'origin', $Tag) $GhRepo
    & $Gh @release
    if ($LASTEXITCODE -ne 0) { throw 'gh release create failed' }
    Write-Host "Published $Tag"
} else {
    Write-Host 'Dry run: nothing was written or sent. Add -Publish to release.'
}
