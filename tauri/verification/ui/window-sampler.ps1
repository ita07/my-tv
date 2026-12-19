# Prints every change of the main window of a running process (visible, maximized, size and position, window style),
# with the time in milliseconds since 1970 so it can be lined up with the page's own log.
#   powershell -File window-sampler.ps1 -ProcessId <pid> -Seconds <n>
param([Parameter(Mandatory = $true)][int]$ProcessId, [double]$Seconds = 10)

Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class W32 {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static string Snapshot(uint pid0) {
    string res = null;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != pid0) return true;
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      if (c.ToString() != "Tauri Window") return true;
      RECT r; GetWindowRect(h, out r);
      long st = GetWindowLongPtr(h, -16).ToInt64();
      res = (IsWindowVisible(h) ? "visible" : "hidden") + " " + (IsZoomed(h) ? "maximized" : "normal") + " " + (r.R - r.L) + "x" + (r.B - r.T) + " at " + r.L + "," + r.T + (((st & 0xC00000) != 0) ? " with title bar" : " NO title bar");
      return true;
    }, IntPtr.Zero);
    return res;
  }
}
'@
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$epoch0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$last = $null
while ($sw.Elapsed.TotalSeconds -lt $Seconds) {
    $s = [W32]::Snapshot([uint32]$ProcessId)
    if ($s -and $s -ne $last) { $last = $s; "{0}|window {1}" -f ($epoch0 + $sw.ElapsedMilliseconds), $s }
    Start-Sleep -Milliseconds 4
}
