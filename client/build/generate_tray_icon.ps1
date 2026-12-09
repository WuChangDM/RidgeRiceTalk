# Generates tray icon PNGs for RidgeRiceTalk.
# Single state design: dark app background (#0e1013 = styles.css --bg-primary)
# + gray-green mountain ridge line (#8d9991 = --text-secondary), M-shape, no peak dot.
# Run: powershell -ExecutionPolicy Bypass -File build/generate_tray_icon.ps1

Add-Type -AssemblyName System.Drawing

function New-TrayIcon {
    param([int]$Size, [string]$OutPath)

    $bmp = New-Object System.Drawing.Bitmap $Size, $Size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

    # App dark background (rounded square) - #0e1013 (styles.css --bg-primary)
    $bgColor = [System.Drawing.Color]::FromArgb(0xFF, 0x0E, 0x10, 0x13)
    $brush = New-Object System.Drawing.SolidBrush $bgColor
    $radius = [int]($Size * 0.25)
    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $rect = New-Object System.Drawing.Rectangle 0, 0, $Size, $Size
    $d = $radius * 2
    $path.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
    $path.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
    $path.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
    $path.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $g.FillPath($brush, $path)
    $brush.Dispose()
    $path.Dispose()

    # Gray-green mountain ridge line (M-shape) - #8d9991 (styles.css --text-secondary)
    $lineColor = [System.Drawing.Color]::FromArgb(0xFF, 0x8D, 0x99, 0x91)
    $pen = New-Object System.Drawing.Pen $lineColor
    $pen.Width = [float]$Size * 0.075  # ~2.4px at 32px
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    # Scale the M-shape path coordinates to the icon size
    # Original 32x32 coords: M5 23.5 L12 12 L16.5 18 L21.5 8.5 L27 23.5
    $scale = [float]$Size / 32.0
    $points = @(
        (New-Object System.Drawing.PointF ([float]5 * $scale), ([float]23.5 * $scale)),
        (New-Object System.Drawing.PointF ([float]12 * $scale), ([float]12 * $scale)),
        (New-Object System.Drawing.PointF ([float]16.5 * $scale), ([float]18 * $scale)),
        (New-Object System.Drawing.PointF ([float]21.5 * $scale), ([float]8.5 * $scale)),
        (New-Object System.Drawing.PointF ([float]27 * $scale), ([float]23.5 * $scale))
    )
    $g.DrawLines($pen, $points)

    $pen.Dispose()
    $g.Dispose()

    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Host "Saved: $OutPath"
}

# Resolve the output directory from the script location
$buildDir = if ($PSScriptRoot -and (Test-Path -LiteralPath $PSScriptRoot)) { $PSScriptRoot } else { Join-Path (Get-Location) 'build' }
if (-not (Test-Path -LiteralPath $buildDir)) { New-Item -Path $buildDir -ItemType Directory -Force | Out-Null }

# Generate main tray icons (16 and 32)
New-TrayIcon -Size 16 -OutPath "$buildDir\tray-icon-16.png"
New-TrayIcon -Size 32 -OutPath "$buildDir\tray-icon.png"

function New-TrayIconLight {
    param([int]$Size, [string]$OutPath)

    $bmp = New-Object System.Drawing.Bitmap $Size, $Size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

    # App light background (#f5f6f7 = [data-theme=light] --bg-secondary)
    $bgColor = [System.Drawing.Color]::FromArgb(0xFF, 0xF5, 0xF6, 0xF7)
    $brush = New-Object System.Drawing.SolidBrush $bgColor
    $radius = [int]($Size * 0.25)
    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $rect = New-Object System.Drawing.Rectangle 0, 0, $Size, $Size
    $d = $radius * 2
    $path.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
    $path.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
    $path.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
    $path.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $g.FillPath($brush, $path)
    $brush.Dispose()
    $path.Dispose()

    # Dark gray-green mountain ridge line (M-shape) - #6b7280 ([data-theme=light] --text-secondary)
    $lineColor = [System.Drawing.Color]::FromArgb(0xFF, 0x6B, 0x72, 0x80)
    $pen = New-Object System.Drawing.Pen $lineColor
    $pen.Width = [float]$Size * 0.075
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

    $scale = [float]$Size / 32.0
    $points = @(
        (New-Object System.Drawing.PointF ([float]5 * $scale), ([float]23.5 * $scale)),
        (New-Object System.Drawing.PointF ([float]12 * $scale), ([float]12 * $scale)),
        (New-Object System.Drawing.PointF ([float]16.5 * $scale), ([float]18 * $scale)),
        (New-Object System.Drawing.PointF ([float]21.5 * $scale), ([float]8.5 * $scale)),
        (New-Object System.Drawing.PointF ([float]27 * $scale), ([float]23.5 * $scale))
    )
    $g.DrawLines($pen, $points)

    $pen.Dispose()
    $g.Dispose()

    $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Write-Host "Saved (light): $OutPath"
}

# Also generate the full tray icon set (for extraResources/resources/icons/)
$iconsDir = Join-Path $buildDir "icons\tray"
if (-not (Test-Path -LiteralPath $iconsDir)) { New-Item -Path $iconsDir -ItemType Directory -Force | Out-Null }

# Single state icons at 4 sizes (16, 20, 24, 32) - dark and light variants
@(16, 20, 24, 32) | ForEach-Object {
    New-TrayIcon -Size $_ -OutPath "$iconsDir\tray-icon-$_.png"
    New-TrayIconLight -Size $_ -OutPath "$iconsDir\tray-icon-light-$_.png"
}

# App main icon (electron-builder win.icon source, packaged to .ico)
New-TrayIcon -Size 256 -OutPath "$buildDir\icon-256.png"

Write-Host "Done. Generated RidgeRiceTalk icons (single state, app-bg + gray-green ridge)."