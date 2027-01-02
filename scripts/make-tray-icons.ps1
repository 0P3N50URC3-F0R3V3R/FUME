# Draws the orange tray icon and the red-dot variants from client-electron\Tray*.png.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$dir = Join-Path $PSScriptRoot '..\client-electron'
$orange = [Drawing.Color]::FromArgb(255, 140, 26)

function Save-Png($bmp, $name) { $bmp.Save((Join-Path $dir "$name.png"), [Drawing.Imaging.ImageFormat]::Png) }
function Read-Png($name) {
    $img = [Drawing.Image]::FromFile((Join-Path $dir "$name.png"))
    try { return New-Object Drawing.Bitmap($img) } finally { $img.Dispose() }
}

$busy = Read-Png 'Tray'
$target = $orange.GetHue()
for ($y = 0; $y -lt $busy.Height; $y++) {
    for ($x = 0; $x -lt $busy.Width; $x++) {
        $c = $busy.GetPixel($x, $y)
        if ($c.A -eq 0) { continue }
        # HSL with the orange hue; lightness and saturation of the source pixel are kept.
        $l = $c.GetBrightness(); $s = $c.GetSaturation()
        $k = (1 - [Math]::Abs(2 * $l - 1)) * $s
        $h = $target / 60
        $z = $k * (1 - [Math]::Abs(($h % 2) - 1))
        $m = $l - $k / 2
        $busy.SetPixel($x, $y, [Drawing.Color]::FromArgb($c.A, [int](255 * ($k + $m)), [int](255 * ($z + $m)), [int](255 * $m)))
    }
}
Save-Png $busy 'Tray_busy'

foreach ($name in 'Tray', 'Tray_OK', 'Tray_warning', 'Tray_busy') {
    $bmp = Read-Png $name
    $g = [Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $d = [single]($bmp.Width * 0.4); $ring = [single]($bmp.Width / 16)
    $at = $bmp.Width - $d - 2 * $ring
    $g.FillEllipse([Drawing.Brushes]::White, [single]$at, [single]$at, $d + 2 * $ring, $d + 2 * $ring)
    $red = New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb(229, 57, 53))
    $g.FillEllipse($red, [single]($at + $ring), [single]($at + $ring), $d, $d)
    $g.Dispose()
    Save-Png $bmp "${name}_dot"
}
