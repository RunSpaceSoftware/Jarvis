$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$cs = @'
using System;
using System.Runtime.InteropServices;
public static class JarvisDesktop {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  public static void Move(int dx, int dy) { mouse_event(0x0001, dx, dy, 0, UIntPtr.Zero); }
  public static void Button(bool right, bool down) {
    uint flag = right ? (down ? 0x0008u : 0x0010u) : (down ? 0x0002u : 0x0004u);
    mouse_event(flag, 0, 0, 0, UIntPtr.Zero);
  }
  public static void Wheel(int delta) { mouse_event(0x0800, 0, 0, (uint)delta, UIntPtr.Zero); }
  public static void Key(byte vk, bool up) { keybd_event(vk, 0, up ? 0x0002u : 0u, UIntPtr.Zero); }
}
'@
Add-Type -TypeDefinition $cs -Language CSharp
[JarvisDesktop]::SetProcessDPIAware() | Out-Null

function Reply($value) {
  $value | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.Flush()
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $id = 0
  try {
    $msg = $line | ConvertFrom-Json
    $id = [int]$msg.id
    $action = [string]$msg.action
    $result = @{}
    if ($action -eq 'screenshot') {
      $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $bmp = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try { $g.CopyFromScreen($screen.X, $screen.Y, 0, 0, $bmp.Size) } finally { $g.Dispose() }
      try { $bmp.Save([string]$msg.path, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $bmp.Dispose() }
      $result = @{ width = $screen.Width; height = $screen.Height; x = $screen.X; y = $screen.Y }
    } elseif ($action -eq 'windows') {
      $list = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Sort-Object ProcessName | Select-Object -First 40 | ForEach-Object { @{ pid = $_.Id; process = $_.ProcessName; title = $_.MainWindowTitle } })
      $result = @{ windows = $list }
    } elseif ($action -eq 'focus') {
      $needle = [string]$msg.window
      if (-not $needle) { throw 'window is required' }
      $proc = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -and ($_.MainWindowTitle -like "*$needle*" -or $_.ProcessName -like "*$needle*") } | Select-Object -First 1
      if (-not $proc) { throw "No visible window matching '$needle'" }
      [JarvisDesktop]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null
      [JarvisDesktop]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
      Start-Sleep -Milliseconds 300
      $result = @{ title = $proc.MainWindowTitle; pid = $proc.Id; process = $proc.ProcessName }
    } elseif ($action -eq 'click') {
      $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $x = [int]$msg.x
      $y = [int]$msg.y
      if ($x -lt 0 -or $y -lt 0 -or $x -ge $screen.Width -or $y -ge $screen.Height) { throw 'click is outside the virtual screen' }
      [JarvisDesktop]::SetCursorPos($screen.X + $x, $screen.Y + $y) | Out-Null
      Start-Sleep -Milliseconds 30
      $right = [string]$msg.button -eq 'right'
      $hold = [int]$msg.hold
      if ($hold -lt 0) { $hold = 0 }
      if ($hold -gt 10000) { $hold = 10000 }
      $clicks = if ([bool]$msg.double) { 2 } else { 1 }
      for ($i = 0; $i -lt $clicks; $i++) {
        [JarvisDesktop]::Button($right, $true)
        Start-Sleep -Milliseconds ([Math]::Max(30, $hold))
        [JarvisDesktop]::Button($right, $false)
        if ($i -lt $clicks - 1) { Start-Sleep -Milliseconds 90 }
      }
      $result = @{ x = $x; y = $y; button = $(if ($right) { 'right' } else { 'left' }); clicks = $clicks }
    } elseif ($action -eq 'drag') {
      $screen = [System.Windows.Forms.SystemInformation]::VirtualScreen
      $x1 = [int]$msg.x; $y1 = [int]$msg.y; $x2 = [int]$msg.x2; $y2 = [int]$msg.y2
      foreach ($pt in @(@($x1, $y1), @($x2, $y2))) {
        if ($pt[0] -lt 0 -or $pt[1] -lt 0 -or $pt[0] -ge $screen.Width -or $pt[1] -ge $screen.Height) { throw 'drag is outside the virtual screen' }
      }
      $right = [string]$msg.button -eq 'right'
      [JarvisDesktop]::SetCursorPos($screen.X + $x1, $screen.Y + $y1) | Out-Null
      Start-Sleep -Milliseconds 30
      [JarvisDesktop]::Button($right, $true)
      for ($i = 1; $i -le 12; $i++) {
        $nx = [int]($x1 + (($x2 - $x1) * $i / 12))
        $ny = [int]($y1 + (($y2 - $y1) * $i / 12))
        [JarvisDesktop]::SetCursorPos($screen.X + $nx, $screen.Y + $ny) | Out-Null
        Start-Sleep -Milliseconds 20
      }
      [JarvisDesktop]::Button($right, $false)
      $result = @{ from = @($x1, $y1); to = @($x2, $y2) }
    } elseif ($action -eq 'key') {
      $vk = [int]$msg.vk
      if ($vk -lt 1 -or $vk -gt 254) { throw 'invalid virtual key' }
      $hold = [int]$msg.hold
      if ($hold -lt 0) { $hold = 0 }
      if ($hold -gt 10000) { $hold = 10000 }
      $repeat = [int]$msg.repeat
      if ($repeat -lt 1) { $repeat = 1 }
      if ($repeat -gt 20) { $repeat = 20 }
      for ($i = 0; $i -lt $repeat; $i++) {
        [JarvisDesktop]::Key([byte]$vk, $false)
        Start-Sleep -Milliseconds $hold
        [JarvisDesktop]::Key([byte]$vk, $true)
        if ($i -lt $repeat - 1) { Start-Sleep -Milliseconds 80 }
      }
      $result = @{ vk = $vk; repeat = $repeat; hold = $hold }
    } elseif ($action -eq 'look') {
      $dx = [int]$msg.dx
      $dy = [int]$msg.dy
      if ($dx -lt -5000) { $dx = -5000 }; if ($dx -gt 5000) { $dx = 5000 }
      if ($dy -lt -5000) { $dy = -5000 }; if ($dy -gt 5000) { $dy = 5000 }
      [JarvisDesktop]::Move($dx, $dy)
      Start-Sleep -Milliseconds 60
      $result = @{ dx = $dx; dy = $dy }
    } elseif ($action -eq 'scroll') {
      $amount = [int]$msg.amount
      if ($amount -lt -20) { $amount = -20 }; if ($amount -gt 20) { $amount = 20 }
      if ($amount -ne 0) { [JarvisDesktop]::Wheel($amount * 120) }
      $result = @{ amount = $amount }
    } elseif ($action -eq 'close') {
      $result = @{}
    } else {
      throw "Unknown desktop action: $action"
    }
    $result.id = $id
    $result.ok = $true
    Reply $result
    if ($action -eq 'close') { break }
  } catch {
    Reply @{ id = $id; ok = $false; error = $_.Exception.Message }
  }
}