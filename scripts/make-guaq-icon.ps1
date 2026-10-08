# 用系统 GDI+（System.Drawing）把源 PNG 转成多尺寸打包的 Windows .ico（PNG 压缩条目）。
# 用法：powershell -File scripts\make-guaq-icon.ps1 <src.png> <out.ico>
param(
  [Parameter(Mandatory=$true)][string]$Source,
  [Parameter(Mandatory=$true)][string]$OutFile
)

Add-Type -AssemblyName System.Drawing

$sizes = @(256, 128, 64, 48, 32, 16)
$entries = @()   # 每个元素: @{ size= ; png=[byte[]] }

$src = [System.Drawing.Image]::FromFile($Source)

foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($src, 0, 0, $s, $s)
  $g.Dispose()

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngBytes = $ms.ToArray()
  $ms.Dispose()
  $bmp.Dispose()

  $entries += @{ Width = $s; Png = $pngBytes }
}
$src.Dispose()

# 组装 ICO 容器
$count = $entries.Count
$headerSize = 6
$dirEntrySize = 16
$dataOffset = $headerSize + ($dirEntrySize * $count)

$out = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($out)
# header
$bw.Write([uint16]0)          # reserved
$bw.Write([uint16]1)          # type: icon
$bw.Write([uint16]$count)     # count
# directory entries
$offset = $dataOffset
foreach ($e in $entries) {
  $w = $e.Width
  $bw.Write([byte]($w -band 0xFF))       # width (0 表示 256)
  $bw.Write([byte]($w -band 0xFF))       # height
  $bw.Write([byte]0)                     # color count
  $bw.Write([byte]0)                     # reserved
  $bw.Write([uint16]1)                   # planes
  $bw.Write([uint16]32)                  # bit count
  $bw.Write([uint32]$e.Png.Length)       # bytes in res
  $bw.Write([uint32]$offset)             # offset
  $offset += $e.Png.Length
}
# data
foreach ($e in $entries) {
  $bw.Write($e.Png)
}
$bw.Flush()
$res = $out.ToArray()
$bw.Dispose(); $out.Dispose()

[System.IO.File]::WriteAllBytes($OutFile, $res)
Write-Host "WROTE $OutFile ($($res.Length) bytes, sizes=$($sizes -join ','))"