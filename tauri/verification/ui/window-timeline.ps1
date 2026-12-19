# Starts the app and records what its main window does during the first seconds: when it first becomes visible, its
# size and position, and every change after that. A window that is shown small and then grows (a "flash") shows up
# as a visible window whose size changes.
#   powershell -File tauri/verification/ui/window-timeline.ps1 <path to the portable exe> [seconds]
# Uses a scratch data folder for the server. The app's saved window state (in %APPDATA%\app.mytv.desktop) is only read;
# the app is stopped with a hard kill, which does not save the window state.
param([Parameter(Mandatory = $true)][string]$Exe, [double]$Seconds = 5)

Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class W32 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  // every top-level window of the given processes: "hwnd|class|title|visible|zoomed|l,t,r,b"
  public static List<string> Windows(HashSet<uint> pids) {
    var o = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!pids.Contains(pid)) return true;
      var t = new StringBuilder(256); GetWindowText(h, t, 256);
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      RECT r; GetWindowRect(h, out r);
      if (c.ToString() != "Tauri Window" && t.ToString() != "My TV") return true;
      o.Add(h.ToInt64() + "|" + c + "|" + t + "|" + (IsWindowVisible(h) ? "visible" : "hidden") + "|" + (IsZoomed(h) ? "maximized" : "normal") + "|" + r.L + "," + r.T + "," + r.R + "," + r.B + " (" + (r.R - r.L) + "x" + (r.B - r.T) + ")");
      return true;
    }, IntPtr.Zero);
    return o;
  }
}
'@

$data = Join-Path $env:TEMP ("mytv-wintl-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force $data | Out-Null
$env:DATA_DIR = $data; $env:PORT = "8873"; $env:SHARE_PORT = "8973"; $env:CAST_PORT = "9073"
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$p = Start-Process $Exe -PassThru
$pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
[void]$pids.Add([uint32]$p.Id)
$last = @{}
$firstVisible = $null
while ($sw.Elapsed.TotalSeconds -lt $Seconds) {
    foreach ($line in [W32]::Windows($pids)) {
        $id, $rest = $line -split '\|', 2
        if ($last[$id] -ne $rest) {
            $last[$id] = $rest
            "{0,6} ms  {1}" -f [int]$sw.ElapsedMilliseconds, $rest
            if (-not $firstVisible -and $rest -match '\|visible\|') { $firstVisible = $rest }
        }
    }
    Start-Sleep -Milliseconds 5
}
Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 800
Remove-Item $data -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item Env:DATA_DIR, Env:PORT, Env:SHARE_PORT, Env:CAST_PORT -ErrorAction SilentlyContinue
if ($firstVisible) { "first time the window was visible: " + ($firstVisible -split '\|')[2..3] -join ' ' }
