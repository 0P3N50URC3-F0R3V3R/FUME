<#
.SYNOPSIS
Mirrors the publishable part of this repository into a GitHub working tree.

.DESCRIPTION
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sync-github.ps1 -Target F:\claude\FUME-GH\FUME [-Commit "message"] [-Push] [-AllowDirty] [-DryRun] [-Quiet]

The file list is `git ls-files` of this repository, so ignored and untracked files never travel, minus the
patterns in scripts\github-exclude.txt. Files in the target that are no longer in the list are removed. The
target's .git folder, LICENSE and .github folder are never touched. A file over 50 MB stops the run before
anything is written. The target must be the root of a git repository; this repository must have no
uncommitted changes to tracked files unless -AllowDirty is given. A second run changes nothing.

-Commit commits the result with the target repository's own configured identity (git config is never
changed). -Push then runs `git push origin main` in the target. -DryRun reports what would change and writes nothing.

github-exclude.txt, one pattern per line; blank lines and lines starting with # are ignored. Paths are
repository-relative with forward slashes, matched case-insensitively:
  name/        a directory with this name; with a / inside the pattern it is anchored at the repository root
  dir/name     anchored at the repository root
  name         a file or directory with this name at any depth
  *  ?         within one path segment
  **           across segments
Everything under a matched directory is excluded.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Target,
    [string]$Commit,
    [switch]$Push,
    [switch]$AllowDirty,
    [switch]$DryRun,
    [switch]$Quiet
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$Repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$MaxBytes = 50MB
$Protected = @('.git', 'LICENSE', '.github')

function Invoke-Git([string]$Dir, [string[]]$GitArgs) {
    $out = & git -C $Dir -c core.quotepath=off @GitArgs
    if ($LASTEXITCODE -ne 0) { throw "git $($GitArgs -join ' ') failed in $Dir (exit $LASTEXITCODE)" }
    return $out
}

function ConvertTo-ExcludeRegex([string]$Pattern) {
    $p = $Pattern.Trim()
    $dirOnly = $p.EndsWith('/')
    $p = $p.TrimEnd('/')
    $anchored = $p.StartsWith('/') -or $p.Contains('/')
    $p = $p.TrimStart('/')
    $sb = New-Object Text.StringBuilder
    for ($i = 0; $i -lt $p.Length; $i++) {
        $c = $p[$i]
        if ($c -eq '*') {
            if ($i + 1 -lt $p.Length -and $p[$i + 1] -eq '*') { [void]$sb.Append('.*'); $i++ } else { [void]$sb.Append('[^/]*') }
        } elseif ($c -eq '?') { [void]$sb.Append('[^/]') }
        else { [void]$sb.Append([regex]::Escape([string]$c)) }
    }
    $head = if ($anchored) { '^' } else { '(^|/)' }
    $tail = if ($dirOnly) { '/' } else { '(/|$)' }
    return [regex]::new($head + $sb.ToString() + $tail, 'IgnoreCase')
}

if (-not (Test-Path -LiteralPath $Target -PathType Container)) { throw "Target folder does not exist: $Target" }
$Target = [IO.Path]::GetFullPath($Target).TrimEnd('\')
$ErrorActionPreference = 'Continue'
$top = & git -C $Target rev-parse --show-toplevel 2>$null
$ErrorActionPreference = 'Stop'
if ($LASTEXITCODE -ne 0 -or [IO.Path]::GetFullPath(($top | Select-Object -First 1)).TrimEnd('\') -ine $Target) { throw "Target is not the root of a git repository: $Target" }
if ($Target -ieq $Repo.TrimEnd('\')) { throw 'Target is the source repository itself' }

if (-not $AllowDirty) {
    $dirty = @(Invoke-Git $Repo @('status', '--porcelain', '--untracked-files=no'))
    if ($dirty.Count -gt 0) { throw "Source tree has uncommitted changes (use -AllowDirty to override):`n$($dirty -join "`n")" }
}

$rules = @(Get-Content -LiteralPath (Join-Path $PSScriptRoot 'github-exclude.txt') | ForEach-Object { $_.Trim() } |
    Where-Object { $_ -and -not $_.StartsWith('#') } | ForEach-Object { ConvertTo-ExcludeRegex $_ })

$tracked = @(Invoke-Git $Repo @('ls-files') | Where-Object { $_ })
$include = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
$excluded = 0
foreach ($rel in $tracked) {
    $skip = $false
    foreach ($r in $rules) { if ($r.IsMatch($rel)) { $skip = $true; break } }
    if ($skip -or $Protected -contains $rel) { $excluded++; continue }
    $src = Join-Path $Repo ($rel -replace '/', '\')
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { Write-Warning "Tracked but not a file, skipped: $rel"; continue }
    $include[$rel] = $src
}

$tooBig = @($include.Keys | Where-Object { (Get-Item -LiteralPath $include[$_]).Length -gt $MaxBytes })
if ($tooBig.Count -gt 0) { throw "Refusing files over 50 MB:`n$($tooBig -join "`n")" }

function Get-Digest([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)) } finally { $stream.Dispose(); $sha.Dispose() }
}

$added = @(); $changed = @(); $removed = @(); $same = 0
foreach ($rel in $include.Keys) {
    $dst = Join-Path $Target ($rel -replace '/', '\')
    if (-not (Test-Path -LiteralPath $dst -PathType Leaf)) { $added += $rel; continue }
    $a = Get-Item -LiteralPath $include[$rel]; $b = Get-Item -LiteralPath $dst
    if ($a.Length -ne $b.Length -or (Get-Digest $a.FullName) -ne (Get-Digest $b.FullName)) { $changed += $rel } else { $same++ }
}

$existing = New-Object Collections.Generic.List[string]
foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($Target)) {
    $name = [IO.Path]::GetFileName($entry)
    if ($Protected -contains $name) { continue }
    if ([IO.Directory]::Exists($entry)) {
        foreach ($f in [IO.Directory]::EnumerateFiles($entry, '*', [IO.SearchOption]::AllDirectories)) { $existing.Add($f) }
    } else { $existing.Add($entry) }
}
foreach ($f in $existing) {
    $rel = $f.Substring($Target.Length + 1) -replace '\\', '/'
    if (-not $include.ContainsKey($rel)) { $removed += $rel }
}

if (-not $DryRun) {
    foreach ($rel in @($added) + @($changed)) {
        $dst = Join-Path $Target ($rel -replace '/', '\')
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dst))
        [IO.File]::Copy($include[$rel], $dst, $true)
    }
    foreach ($rel in $removed) { [IO.File]::Delete((Join-Path $Target ($rel -replace '/', '\'))) }
    foreach ($entry in [IO.Directory]::GetDirectories($Target)) {
        if ($Protected -contains [IO.Path]::GetFileName($entry)) { continue }
        $dirs = @([IO.Directory]::GetDirectories($entry, '*', [IO.SearchOption]::AllDirectories)) | Sort-Object Length -Descending
        foreach ($d in @($dirs) + @($entry)) {
            if (-not [IO.Directory]::EnumerateFileSystemEntries($d).GetEnumerator().MoveNext()) { [IO.Directory]::Delete($d) }
        }
    }
}

$verb = if ($DryRun) { 'would be' } else { 'were' }
Write-Host "Sync to ${Target}: added $($added.Count), changed $($changed.Count), removed $($removed.Count), unchanged $same, excluded $excluded ($verb applied)"
if (-not $Quiet) {
    foreach ($x in $added) { Write-Host "  + $x" }
    foreach ($x in $changed) { Write-Host "  ~ $x" }
    foreach ($x in $removed) { Write-Host "  - $x" }
}

if ($DryRun) {
    if ($Commit) { Write-Host "Dry run: would commit `"$Commit`"" }
    if ($Push) { Write-Host 'Dry run: would push origin main' }
    return
}

if ($Commit) {
    Invoke-Git $Target @('add', '-A') | Out-Null
    $pending = @(Invoke-Git $Target @('status', '--porcelain'))
    if ($pending.Count -eq 0) {
        Write-Host 'Nothing to commit'
    } else {
        foreach ($key in 'user.name', 'user.email') {
            & git -C $Target config --get $key | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "The target repository has no $key configured; set it there first" }
        }
        Invoke-Git $Target @('commit', '-q', '-m', $Commit) | Out-Null
        Write-Host ("Committed " + (Invoke-Git $Target @('rev-parse', '--short', 'HEAD')))
    }
}
if ($Push) {
    Invoke-Git $Target @('push', 'origin', 'main') | Out-Null
    Write-Host 'Pushed origin main'
}
