# Runs scripts\sync-github.ps1 against a temporary git repository and checks the result.
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\test\sync-github.test.ps1
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$Repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$Sync = Join-Path $Repo 'scripts\sync-github.ps1'
$Target = Join-Path ([IO.Path]::GetTempPath()) ('fume-gh-' + [guid]::NewGuid().ToString('N'))
$failed = 0

function Check([string]$Name, [bool]$Ok) {
    if ($Ok) { Write-Host "ok   $Name" } else { Write-Host "FAIL $Name"; $script:failed++ }
}

function Run-Sync([string[]]$More) {
    $ErrorActionPreference = 'Continue'
    & powershell -NoProfile -ExecutionPolicy Bypass -File $Sync -Target $Target @More 2>&1 | Where-Object { $_ -notmatch '^warning:' }
}

try {
    [void][IO.Directory]::CreateDirectory($Target)
    & git -C $Target init -q -b main
    & git -C $Target config user.name 'sync test'
    & git -C $Target config user.email 'sync@example.invalid'
    Set-Content -LiteralPath (Join-Path $Target 'LICENSE') -Value 'GPL'
    Set-Content -LiteralPath (Join-Path $Target 'stale.txt') -Value 'old'
    [void][IO.Directory]::CreateDirectory((Join-Path $Target 'old\deep'))
    Set-Content -LiteralPath (Join-Path $Target 'old\deep\x.txt') -Value 'old'
    & git -C $Target add -A 2>$null
    & git -C $Target commit -q -m init 2>$null

    $out = Run-Sync @('-Commit', 'sync test') | Out-String
    Write-Host ($out -split "`n" | Where-Object { $_ -notmatch '^\s+[+~-] ' } | Out-String)
    Check 'first run removed stale files' ((-not (Test-Path (Join-Path $Target 'stale.txt'))) -and (-not (Test-Path (Join-Path $Target 'old'))))
    Check 'LICENSE kept' (Test-Path (Join-Path $Target 'LICENSE'))
    Check 'committed' ((& git -C $Target log --format=%s -1) -eq 'sync test')

    $again = Run-Sync @('-Commit', 'sync test') | Out-String
    Check 'second run changes nothing' ($again -match 'added 0, changed 0, removed 0' -and $again -match 'Nothing to commit')

    $files = @(Get-ChildItem -LiteralPath $Target -Recurse -File -Force | Where-Object { $_.FullName -notlike (Join-Path $Target '.git\*') })
    $rel = $files | ForEach-Object { $_.FullName.Substring($Target.Length + 1) -replace '\\', '/' }
    $bad = @($rel | Where-Object { $_ -match '(^|/)(gbe_fork|sampleemus|dist|node_modules|data|\.omc|\.remember|\.superpowers|graphify-out)/' -or
        $_ -match '(^|/)(gbe|gbe_fork|sampleemus)/' -or $_ -match '^docs/superpowers/' -or
        $_ -match '\.(exe|dll|rar|pak|log|db)$' -or $_ -in @('.gitmodules', '.graphifyignore', 'claude-full.bat', 'project.txt', 'HANDOFF.md', 'TODO.md') })
    Check "no excluded path present ($($bad -join ', '))" ($bad.Count -eq 0)
    Check 'nothing over 50 MB' (@($files | Where-Object { $_.Length -gt 50MB }).Count -eq 0)
    Check 'README.md copied as is' ((Get-FileHash (Join-Path $Target 'README.md')).Hash -eq (Get-FileHash (Join-Path $Repo 'README.md')).Hash)

    Add-Content -LiteralPath (Join-Path $Target 'VERSION') -Value 'x'
    $drift = Run-Sync @('-DryRun') | Out-String
    Check 'dry run reports changes without writing' ($drift -match 'changed 1' -and (Get-Content (Join-Path $Target 'VERSION') -Raw) -match 'x')
    $null = Run-Sync @()
    Check 'drift is repaired' ((Get-FileHash (Join-Path $Target 'VERSION')).Hash -eq (Get-FileHash (Join-Path $Repo 'VERSION')).Hash)

    $notRepo = Join-Path ([IO.Path]::GetTempPath()) ('fume-nogit-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($notRepo)
    $ErrorActionPreference = 'Continue'
    $refused =     $refused = & powershell powershell -NoProfile -ExecutionPolicy Bypass -File $Sync -Target $notRepo 2>&1 | Out-String
    Check 'refuses a target that is not a git repository' ($refused -match 'not the root of a git repository')
    Remove-Item -LiteralPath $notRepo -Recurse -Force
} finally {
    if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Recurse -Force }
}
if ($failed) { Write-Host "$failed check(s) failed"; exit 1 }
Write-Host 'all checks passed'
