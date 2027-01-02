# Builds the portable dist\server, dist\client, dist\server-dotnet and dist\client-dotnet folders from this checkout.
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package.ps1
# Only ever deletes inside <repo>\dist. A data\ folder in either output is never touched.
[CmdletBinding()]
param()

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'

$Repo      = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$Dist      = Join-Path $Repo 'dist'
$ServerSrc = Join-Path $Repo 'server-node'
$ClientSrc = Join-Path $Repo 'client-electron'
$ServerOut = Join-Path $Dist 'server'
$ClientOut = Join-Path $Dist 'client'
$ServerNetOut = Join-Path $Dist 'server-dotnet'
$ClientNetOut = Join-Path $Dist 'client-dotnet'
$AppOut    = Join-Path $ClientOut 'resources\app'
$Electron  = Join-Path $ClientSrc 'node_modules\electron\dist'
$Sqlite    = 'node_modules\better-sqlite3'

$ServerItems = @('server.js', 'package.json', 'src', 'tools\lib', 'tools\extract-depot.js', 'tools\extract-depot.bat', 'tools\verify-depots.js', 'tools\verify-depots.bat', 'tools\depth-LICENSES.txt')
$ToolExes = @(@('fume-extract.exe', 'build-extract-exe.js'), @('fume-verify.exe', 'build-verify-exe.js'))
$ClientItems = @('main.js', 'preload.js', 'package.json', 'net.proto',
    'Logo.png', 'Tray.png', 'Tray_OK.png', 'Tray_warning.png', 'Tray_busy.png',
    'Tray_dot.png', 'Tray_OK_dot.png', 'Tray_warning_dot.png', 'Tray_busy_dot.png',
    'api', 'core', 'game', 'net', 'pages', 'www', 'gbe', 'tools\UnRAR.exe', 'tools\7za.exe', 'tools\7-Zip-License.txt')

# Never allowed in the output (outside a preserved data\ folder).
# Fetched by server-node\tools\fetch-depth-model.js (gitignored).
$DepthModel = Join-Path $ServerSrc 'tools\out\depth-model.onnx'
# ONNX Runtime needs the Visual C++ runtime, which a fresh server may not have; this PC's copies ship beside fume-depth.exe.
$VcRuntime = @('msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')
$VcMinimum = [Version]'14.40'

$Forbidden = @('config.json', '*.db', '*.db-wal', '*.db-shm', '*.db.bak*', '*.log', 'Rar.exe', 'RarExt*', '.git', '.superpowers', '_old_php')

function Assert-Input([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { throw "Missing input: $Path" }
}

function Test-Link($Item) {
    return [bool]($Item.Attributes -band [IO.FileAttributes]::ReparsePoint)
}

function Assert-InDist([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if (-not $full.StartsWith($Dist + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to delete outside ${Dist}: $full"
    }
    return $full
}

# Deletes a file or tree. A junction or symlink is removed itself and never followed: Remove-Item -Recurse
# can delete the target's files, and [IO.Directory]::Delete($path, $true) fails on a junction.
function Remove-Tree($Item) {
    $full = Assert-InDist $Item.FullName
    if ($Item.PSIsContainer) {
        if (-not (Test-Link $Item)) {
            foreach ($child in @(Get-ChildItem -LiteralPath $full -Force)) { Remove-Tree $child }
        }
        [IO.Directory]::Delete($full, $false)
    } else {
        [IO.File]::Delete($full)
    }
}

# Empties an output folder, keeping data\.
function Clear-Output([string]$Dir) {
    if (-not (Test-Path -LiteralPath $Dir)) { return }
    foreach ($item in @(Get-ChildItem -LiteralPath $Dir -Force)) {
        if ($item.Name -ine 'data') { Remove-Tree $item }
    }
}

# Copies <From>\<Relative> (file or folder) to <To>\<Relative>.
function Copy-Entry([string]$From, [string]$To, [string]$Relative) {
    $source = Join-Path $From $Relative
    $target = Join-Path $To $Relative
    Assert-Input $source
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $target))
    Copy-Item -LiteralPath $source -Destination $target -Recurse -Force
}

# The native addon better-sqlite3 will load: a local build (versions up to 12, or after a rebuild),
# otherwise the prebuilt binary that version 13 ships.
function Get-SqliteAddon([string]$Root) {
    foreach ($relative in @("$Sqlite\build\Release\better_sqlite3.node", "$Sqlite\prebuilds\win32-x64.node")) {
        if (Test-Path -LiteralPath (Join-Path $Root $relative)) { return $relative }
    }
    throw "Missing input: no better-sqlite3 native addon under $Root"
}

# The exes of the depot tools are gitignored build outputs. One older than any source under server-node\tools (an extract exe
# from before --ndjson would take --ndjson for its target folder) is rebuilt, never shipped; a failed build stops the packaging.
function Update-ToolExes {
    $toolsDir = Join-Path $ServerSrc 'tools'
    $outDir = Join-Path $toolsDir 'out'
    $newest = (Get-ChildItem -LiteralPath $toolsDir -Recurse -File -Force |
        Where-Object { -not $_.FullName.StartsWith($outDir + '\', [StringComparison]::OrdinalIgnoreCase) } |
        Measure-Object -Property LastWriteTimeUtc -Maximum).Maximum
    foreach ($tool in $ToolExes) {
        $exe = Join-Path $outDir $tool[0]
        if ((Test-Path -LiteralPath $exe) -and (Get-Item -LiteralPath $exe).LastWriteTimeUtc -ge $newest) { continue }
        Write-Host "Building $($tool[0])"
        & $Node (Join-Path $toolsDir $tool[1]) | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "$($tool[0]) is missing or older than its sources and could not be rebuilt (needs: npm i --no-save postject in server-node)" }
        Assert-Input $exe
    }
}

function Get-ProdModules([string]$AppDir) {
    $list = @(& $Node (Join-Path $PSScriptRoot 'prod-modules.js') $AppDir)
    if ($LASTEXITCODE -ne 0) { throw "Could not list the production dependencies of $AppDir" }
    return $list
}

function Copy-ProdModules([string]$From, [string]$To) {
    foreach ($module in (Get-ProdModules $From)) {
        if ($module -ieq $Sqlite) {
            # Only the runtime: the build folder also holds tens of MB of compiler output.
            foreach ($part in @('package.json', 'LICENSE', 'lib')) { Copy-Entry $From $To "$module\$part" }
            Copy-Entry $From $To (Get-SqliteAddon $From)
            continue
        }
        $source = Join-Path $From $module
        $target = Join-Path $To $module
        [void][IO.Directory]::CreateDirectory($target)
        # Nested node_modules are listed on their own when they are needed.
        foreach ($item in @(Get-ChildItem -LiteralPath $source -Force | Where-Object { $_.Name -ne 'node_modules' })) {
            Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $target $item.Name) -Recurse -Force
        }
    }
}

function Assert-Clean([string]$Out) {
    $pending = New-Object System.Collections.Stack
    foreach ($item in @(Get-ChildItem -LiteralPath $Out -Force | Where-Object { $_.Name -ine 'data' })) { $pending.Push($item) }
    while ($pending.Count) {
        $item = $pending.Pop()
        foreach ($pattern in $Forbidden) {
            if ($item.Name -like $pattern) { throw "Forbidden item in the output: $($item.FullName)" }
        }
        if ($item.PSIsContainer) {
            foreach ($child in @(Get-ChildItem -LiteralPath $item.FullName -Force)) { $pending.Push($child) }
        }
    }
}

# Loads the copied native module with the copied runtime, so an ABI mismatch fails the build.
function Assert-SqliteLoads([string]$Runtime, [string]$AppDir, [string]$Label) {
    $probe = "const D=require(process.argv[1]); new D(':memory:').close()"
    $previous = $env:ELECTRON_RUN_AS_NODE
    $env:ELECTRON_RUN_AS_NODE = '1'
    try {
        # FUME.exe is a GUI program: PowerShell only waits for it (and sets the exit code) when its output is piped.
        & $Runtime -e $probe (Join-Path $AppDir $Sqlite) | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "$Label cannot load better-sqlite3 (exit $LASTEXITCODE)" }
    } finally {
        $env:ELECTRON_RUN_AS_NODE = $previous
    }
}

function Get-SizeMB([string]$Dir) {
    $sum = (Get-ChildItem -LiteralPath $Dir -Force | Where-Object { $_.Name -ine 'data' } |
        ForEach-Object { if ($_.PSIsContainer) { Get-ChildItem -LiteralPath $_.FullName -Recurse -Force -File } else { $_ } } |
        Measure-Object -Property Length -Sum).Sum
    return [Math]::Round($sum / 1MB, 1)
}

# Puts Logo.png into the exe's icon resource (RT_ICON 3, RT_GROUP_ICON 14), so Explorer, the taskbar and shortcuts show it.
function Set-ExeIcon([string]$Exe, [string]$Png) {
    Add-Type -AssemblyName System.Drawing
    Add-Type -Namespace Fume -Name Res -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr BeginUpdateResource(string file, bool deleteExisting);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool UpdateResource(IntPtr h, IntPtr type, IntPtr name, ushort lang, byte[] data, int size);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool EndUpdateResource(IntPtr h, bool discard);
'@
    $source = [Drawing.Image]::FromFile($Png)
    $images = @(foreach ($size in 16, 24, 32, 48, 64, 256) {
        $bitmap = New-Object Drawing.Bitmap $size, $size
        $g = [Drawing.Graphics]::FromImage($bitmap)
        $g.InterpolationMode = 'HighQualityBicubic'
        $g.DrawImage($source, 0, 0, $size, $size)
        $stream = New-Object IO.MemoryStream
        $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
        $g.Dispose(); $bitmap.Dispose()
        , @($size, $stream.ToArray())
    })
    $source.Dispose()

    $group = New-Object IO.MemoryStream
    $w = New-Object IO.BinaryWriter $group
    $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$images.Count)
    $id = 0
    foreach ($image in $images) {
        $id++
        $side = [byte]($image[0] % 256)
        $w.Write($side); $w.Write($side); $w.Write([byte]0); $w.Write([byte]0)
        $w.Write([uint16]1); $w.Write([uint16]32); $w.Write([uint32]$image[1].Length); $w.Write([uint16]$id)
    }
    $w.Flush()

    $h = [Fume.Res]::BeginUpdateResource($Exe, $false)
    if ($h -eq [IntPtr]::Zero) { throw "Cannot open $Exe for its icon" }
    $ok = $true
    $id = 0
    foreach ($image in $images) {
        $id++
        $ok = $ok -and [Fume.Res]::UpdateResource($h, [IntPtr]3, [IntPtr]$id, 1033, $image[1], $image[1].Length)
    }
    $data = $group.ToArray()
    $ok = $ok -and [Fume.Res]::UpdateResource($h, [IntPtr]14, [IntPtr]1, 1033, $data, $data.Length)
    if (-not [Fume.Res]::EndUpdateResource($h, -not $ok) -or -not $ok) { throw "Cannot write the icon into $Exe" }
}

try {
    $command = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { throw 'Missing input: node is not on PATH' }
    # Ask node for its real path: a PATH entry may be a shim.
    $Node = (& $command.Source -p 'process.execPath')
    if ($LASTEXITCODE -ne 0) { throw 'node did not run' }
    Assert-Input $Node
    & $Node -e "process.exit(typeof require('zlib').zstdDecompress === 'function' ? 0 : 1)"
    if ($LASTEXITCODE -ne 0) { throw "$Node has no zstd: the server needs Node.js 22.15 or later (23.8 or later on 23.x)" }

    # Everything is checked before anything is deleted.
    foreach ($item in ($ServerItems + (Get-SqliteAddon $ServerSrc))) { Assert-Input (Join-Path $ServerSrc $item) }
    foreach ($item in ($ClientItems + (Get-SqliteAddon $ClientSrc))) { Assert-Input (Join-Path $ClientSrc $item) }
    foreach ($item in @('gbe\win32\steam_api.dll', 'gbe\win64\steam_api64.dll', 'gbe\steam_settings_template\configs.overlay.ini')) {
        Assert-Input (Join-Path $ClientSrc $item)
    }
    if (-not (Test-Path -LiteralPath $DepthModel)) { throw "Missing input: $DepthModel (run: node server-node/tools/fetch-depth-model.js)" }
    foreach ($name in $VcRuntime) {
        $dll = Join-Path $env:SystemRoot "System32\$name"
        Assert-Input $dll
        $info = (Get-Item -LiteralPath $dll).VersionInfo
        if ((New-Object Version $info.FileMajorPart, $info.FileMinorPart) -lt $VcMinimum) {
            throw "$dll is older than $VcMinimum; install the current Visual C++ redistributable"
        }
    }
    Assert-Input (Join-Path $Electron 'electron.exe')
    Assert-Input (Join-Path $PSScriptRoot 'server-start.bat')
    [void](Get-ProdModules $ServerSrc)
    [void](Get-ProdModules $ClientSrc)
    Update-ToolExes

    if (-not (Get-Command dotnet -CommandType Application -ErrorAction SilentlyContinue)) { throw 'Missing input: dotnet is not on PATH' }

    foreach ($dir in @($Dist, $ServerOut, $ClientOut, $ServerNetOut, $ClientNetOut)) {
        if ((Test-Path -LiteralPath $dir) -and (Test-Link (Get-Item -LiteralPath $dir -Force))) {
            throw "$dir is a junction or symlink; refusing to build into it"
        }
    }
    $busy = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($Dist + '\', [StringComparison]::OrdinalIgnoreCase) })
    if ($busy.Count) { throw "Close these programs running from dist first: $(($busy | ForEach-Object { $_.Path }) -join ', ')" }

    Write-Host 'Building dist\server'
    Clear-Output $ServerOut
    [void][IO.Directory]::CreateDirectory($ServerOut)
    foreach ($item in $ServerItems) { Copy-Entry $ServerSrc $ServerOut $item }
    Copy-ProdModules $ServerSrc $ServerOut
    foreach ($tool in $ToolExes) { Copy-Item -LiteralPath (Join-Path $ServerSrc "tools\out\$($tool[0])") -Destination (Join-Path $ServerOut "tools\$($tool[0])") -Force }
    # Fetched by server-node\tools\fetch-ffmpeg.js (gitignored, GPL: its license goes with it).
    $ffmpeg = Join-Path $ServerSrc 'tools\out\ffmpeg.exe'
    if (Test-Path -LiteralPath $ffmpeg) {
        foreach ($name in @('ffmpeg.exe', 'ffmpeg-LICENSE.txt')) { Copy-Item -LiteralPath (Join-Path $ServerSrc "tools\out\$name") -Destination (Join-Path $ServerOut "tools\$name") -Force }
    }
    else { Write-Host 'ffmpeg not fetched: dist\server cannot save game trailers' }
    Copy-Item -LiteralPath $Node -Destination (Join-Path $ServerOut 'node.exe') -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'server-start.bat') -Destination (Join-Path $ServerOut 'start.bat') -Force

    Write-Host 'Building dist\client'
    Clear-Output $ClientOut
    [void][IO.Directory]::CreateDirectory($ClientOut)
    foreach ($item in @(Get-ChildItem -LiteralPath $Electron -Force)) {
        if ($item.Name -ieq 'data') { throw "Unexpected data entry in $Electron" }
        Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $ClientOut $item.Name) -Recurse -Force
    }
    [IO.File]::Delete((Assert-InDist (Join-Path $ClientOut 'resources\default_app.asar')))
    Rename-Item -LiteralPath (Join-Path $ClientOut 'electron.exe') -NewName 'FUME.exe'
    Set-ExeIcon (Join-Path $ClientOut 'FUME.exe') (Join-Path $ClientSrc 'Logo.png')
    foreach ($item in $ClientItems) { Copy-Entry $ClientSrc $AppOut $item }
    foreach ($keep in @(Get-ChildItem -LiteralPath (Join-Path $AppOut 'gbe') -Recurse -Force -File -Filter '.gitkeep')) {
        [IO.File]::Delete((Assert-InDist $keep.FullName))
    }
    Copy-ProdModules $ClientSrc $AppOut

    foreach ($build in @(@('server-cs', 'FumeServer.csproj', $ServerNetOut), @('client-cs', 'FumeClient.csproj', $ClientNetOut))) {
        Write-Host "Building $($build[2].Substring($Repo.TrimEnd('\').Length + 1))"
        Clear-Output $build[2]
        & dotnet publish (Join-Path $Repo "$($build[0])\$($build[1])") -c Release -o $build[2] -nologo -v q | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed for $($build[0])" }
    }
    # The depot tools window; it runs the two exes beside it.
    $toolsGui = Join-Path ([IO.Path]::GetTempPath()) ('fume-tools-gui-' + [Guid]::NewGuid().ToString('N'))
    try {
        Write-Host 'Building FumeDepotTools.exe'
        & dotnet publish (Join-Path $Repo 'tools-cs\FumeDepotTools.csproj') -c Release -o $toolsGui -nologo -v q | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'dotnet publish failed for tools-cs' }
        Assert-Input (Join-Path $toolsGui 'FumeDepotTools.exe')
        foreach ($out in @($ServerOut, $ServerNetOut)) {
            $tools = Join-Path $out 'tools'
            [void][IO.Directory]::CreateDirectory($tools)
            Copy-Item -LiteralPath (Join-Path $toolsGui 'FumeDepotTools.exe') -Destination (Join-Path $tools 'FumeDepotTools.exe') -Force
        }
    } finally {
        if (Test-Path -LiteralPath $toolsGui) { Remove-Item -LiteralPath $toolsGui -Recurse -Force }
    }
    foreach ($tool in $ToolExes) { Copy-Item -LiteralPath (Join-Path $ServerSrc "tools\out\$($tool[0])") -Destination (Join-Path $ServerNetOut "tools\$($tool[0])") -Force }
    Copy-Item -LiteralPath (Join-Path $ServerSrc 'tools\depth-LICENSES.txt') -Destination (Join-Path $ServerNetOut 'tools\depth-LICENSES.txt') -Force
    # The depth tool, its native libraries and its model, for both servers.
    $depth = Join-Path ([IO.Path]::GetTempPath()) ('fume-depth-' + [Guid]::NewGuid().ToString('N'))
    try {
        Write-Host 'Building fume-depth.exe'
        & dotnet publish (Join-Path $Repo 'depth-cs\FumeDepth.csproj') -c Release -o $depth -nologo -v q | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'dotnet publish failed for depth-cs' }
        Assert-Input (Join-Path $depth 'fume-depth.exe')
        $files = @(Join-Path $depth 'fume-depth.exe') + @(Get-ChildItem -LiteralPath $depth -Filter '*.dll' | ForEach-Object { $_.FullName }) +
            @($VcRuntime | ForEach-Object { Join-Path $env:SystemRoot "System32\$_" }) + @($DepthModel)
        foreach ($out in @($ServerOut, $ServerNetOut)) {
            foreach ($file in $files) { Copy-Item -LiteralPath $file -Destination (Join-Path $out "tools\$(Split-Path -Leaf $file)") -Force }
        }
    } finally {
        if (Test-Path -LiteralPath $depth) { Remove-Item -LiteralPath $depth -Recurse -Force }
    }
    # The C# server finds ffmpeg beside itself, like the Node one.
    if (Test-Path -LiteralPath $ffmpeg) {
        foreach ($name in @('ffmpeg.exe', 'ffmpeg-LICENSE.txt')) { Copy-Item -LiteralPath (Join-Path $ServerSrc "tools\out\$name") -Destination (Join-Path $ServerNetOut "tools\$name") -Force }
    }

    # Editor tool state can sit in any source folder that was just copied.
    foreach ($out in @($ServerOut, $ClientOut)) {
        Get-ChildItem -LiteralPath $out -Directory -Force | Where-Object { $_.Name -ine 'data' } |
            ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Recurse -Directory -Force -Filter '.omc' } |
            ForEach-Object { if (Test-Path -LiteralPath $_.FullName) { Remove-Item -LiteralPath $_.FullName -Recurse -Force } }
    }

    Write-Host 'Checking the output'
    Assert-Clean $ServerOut
    Assert-Clean $ClientOut
    Assert-Clean $ServerNetOut
    Assert-Clean $ClientNetOut
    Assert-SqliteLoads (Join-Path $ServerOut 'node.exe') $ServerOut 'dist\server\node.exe'
    Assert-SqliteLoads (Join-Path $ClientOut 'FUME.exe') $AppOut 'dist\client\FUME.exe'

    Write-Host ("dist\server  {0} MB (without data\)" -f (Get-SizeMB $ServerOut))
    Write-Host ("dist\client  {0} MB (without data\)" -f (Get-SizeMB $ClientOut))
    Write-Host ("dist\server-dotnet  {0} MB (without data\)" -f (Get-SizeMB $ServerNetOut))
    Write-Host ("dist\client-dotnet  {0} MB (without data\)" -f (Get-SizeMB $ClientNetOut))
    exit 0
} catch {
    Write-Host "PACKAGING FAILED: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
