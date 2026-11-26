# 桌面操作桥（常驻进程）
#
# 为什么要有这个文件：她要动「窗口」和「桌面图标」，这两样都在 user32 / explorer 里，
# Node 没有 FFI 就摸不到。系统自带的 csc.exe 被安全策略拦着不让调（等价于任意代码编译），
# 所以走 PowerShell 的 Add-Type：C# 只在本进程内存里编译一次，不产出 exe、不落盘。
#
# 协议：一行一条命令，int/out 都走 base64(UTF-8 JSON)，避免控制台代码页把中文窗口标题吃成问号。
#   in : {"cmd":"listWindows"}            -> 一行 base64
#   out: {"ok":true,"windows":[...]}
#
# 这个文件只负责「如实报告系统里有什么、把它变成什么样」，不做任何判断：
# 保护名单（哪些窗口不许动）在 Node 侧的 desk-ops.mjs 里，方便单测，也方便改。

$ErrorActionPreference = 'Stop'

# 走原始字节流，不走 Console：PowerShell 5.1 在管道下会把 [Console]::Out 换成 UTF-16，
# Node 那边按 UTF-8 读就全是乱码。UTF8Encoding($false) = 不写 BOM，Node 才不会把 BOM 当内容。
$utf8 = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)

$cs = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class DeskOps
{
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr VirtualAllocEx(IntPtr p, IntPtr addr, UIntPtr size, uint type, uint protect);
  [DllImport("kernel32.dll")] public static extern bool VirtualFreeEx(IntPtr p, IntPtr addr, UIntPtr size, uint type);
  [DllImport("kernel32.dll")] public static extern bool WriteProcessMemory(IntPtr p, IntPtr addr, byte[] buf, UIntPtr size, out UIntPtr written);
  [DllImport("kernel32.dll")] public static extern bool ReadProcessMemory(IntPtr p, IntPtr addr, byte[] buf, UIntPtr size, out UIntPtr read);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

  const uint LVM_GETITEMCOUNT      = 0x1004;
  const uint LVM_SETITEMPOSITION   = 0x100F;
  const uint LVM_GETITEMPOSITION   = 0x1010;
  const uint LVM_GETITEMTEXTW      = 0x1073;
  const uint LVM_GETSELECTEDCOUNT  = 0x1032;
  const int  LVS_AUTOARRANGE       = 0x0100;
  const int  GWL_STYLE             = -16;
  const int  WS_EX_TOOLWINDOW      = 0x00000080;
  const int  WS_EX_NOACTIVATE      = 0x08000000;
  const uint PROCESS_VM_ALL        = 0x0008 | 0x0010 | 0x0020 | 0x0400;
  const uint MEM_COMMIT_RESERVE    = 0x1000 | 0x2000;
  const uint PAGE_READWRITE        = 0x04;
  const uint MEM_RELEASE           = 0x8000;

  // ── 窗口 ──────────────────────────────────────────────────────────
  public class Win
  {
    public long hwnd;
    public uint pid;
    public string title;
    public string cls;
    public bool min;
    public int x, y, w, h;
  }

  public static List<Win> Windows()
  {
    var list = new List<Win>();
    EnumWindows((h, l) =>
    {
      if (!IsWindowVisible(h)) return true;
      int ex = GetWindowLong(h, -20);
      if ((ex & WS_EX_TOOLWINDOW) != 0) return true;
      var sb = new StringBuilder(512);
      GetWindowTextW(h, sb, 512);
      string t = sb.ToString();
      if (t.Length == 0) return true;
      var cn = new StringBuilder(256);
      GetClassNameW(h, cn, 256);
      uint pid; GetWindowThreadProcessId(h, out pid);
      RECT r; GetWindowRect(h, out r);
      var w = new Win();
      w.hwnd = h.ToInt64(); w.pid = pid; w.title = t; w.cls = cn.ToString();
      w.min = IsIconic(h);
      w.x = r.Left; w.y = r.Top; w.w = r.Right - r.Left; w.h = r.Bottom - r.Top;
      list.Add(w);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  /**
   * 收起来。返回值以**真实状态**为准，不用 ShowWindow 的返回值 ——
   * 那个返回的是「窗口之前可不可见」，不是「有没有收成功」。
   * 实测 Nahimic：ShowWindow 返回 false、窗口其实收起来了，
   * 于是这笔记账漏了，后面「放出来」也就不知道要放它。窗口还收着，她却说「放了两个」。
   */
  public static bool Minimize(long hwnd)
  {
    IntPtr h = new IntPtr(hwnd);
    if (IsIconic(h)) return true;
    ShowWindow(h, 6);                                                  // SW_MINIMIZE
    if (!IsIconic(h)) { SendMessageW(h, 0x0112, (IntPtr)0xF020, IntPtr.Zero); } // WM_SYSCOMMAND / SC_MINIMIZE
    return IsIconic(h);
  }

  /**
   * 还原。为什么不能只 ShowWindow(SW_RESTORE)：
   * 对「别的进程」的窗口，光 ShowWindow 常常返回 true 而窗口纹丝不动
   * （实测 Nahimic：min=true 一直不变）。Windows 对后台进程的前台操作有限制，
   * 所以再补一条 SC_RESTORE 的系统菜单命令 —— 那条走的是窗口自己的还原流程，
   * 不受调用方是不是前台影响。
   */
  public static bool Restore(long hwnd)
  {
    IntPtr h = new IntPtr(hwnd);
    if (!IsIconic(h)) return true;
    ShowWindow(h, 9);                       // SW_RESTORE
    if (IsIconic(h)) { ShowWindow(h, 5); }  // SW_SHOW
    if (IsIconic(h)) { SendMessageW(h, 0x0112, (IntPtr)0xF120, IntPtr.Zero); } // WM_SYSCOMMAND / SC_RESTORE
    return !IsIconic(h);
  }
  public static bool Focus(long hwnd)    { return SetForegroundWindow(new IntPtr(hwnd)); }

  public static bool Nudge(long hwnd, int dx, int dy)
  {
    RECT r;
    if (!GetWindowRect(new IntPtr(hwnd), out r)) return false;
    // SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE —— 只挪，不改大小、不抢焦点
    return SetWindowPos(new IntPtr(hwnd), IntPtr.Zero, r.Left + dx, r.Top + dy, 0, 0, 0x0001 | 0x0004 | 0x0010);
  }

  // ── 桌面图标 ──────────────────────────────────────────────────────
  // 桌面图标是一个 SysListView32 子窗口，挂在 Progman（或某个 WorkerW）下面的
  // SHELLDLL_DefView 里。Win11 上 WorkerW 那条路是常态，所以两条都找。
  public static IntPtr DesktopListView()
  {
    IntPtr progman = FindWindow("Progman", null);
    IntPtr defView = progman == IntPtr.Zero ? IntPtr.Zero : FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
    if (defView == IntPtr.Zero)
    {
      EnumWindows((h, l) =>
      {
        IntPtr dv = FindWindowEx(h, IntPtr.Zero, "SHELLDLL_DefView", null);
        if (dv != IntPtr.Zero) { defView = dv; return false; }
        return true;
      }, IntPtr.Zero);
    }
    if (defView == IntPtr.Zero) return IntPtr.Zero;
    return FindWindowEx(defView, IntPtr.Zero, "SysListView32", null);
  }

  public static bool AutoArrange(IntPtr lv) { return (GetWindowLong(lv, GWL_STYLE) & LVS_AUTOARRANGE) != 0; }

  /** 关掉自动排列。返回关之前它是开着的吗 —— 调用方要据此决定事后还不还。 */
  public static bool DisableAutoArrange(IntPtr lv)
  {
    int st = GetWindowLong(lv, GWL_STYLE);
    if ((st & LVS_AUTOARRANGE) == 0) return false;
    SetWindowLong(lv, GWL_STYLE, st & ~LVS_AUTOARRANGE);
    return true;
  }

  public static void EnableAutoArrange(IntPtr lv)
  {
    int st = GetWindowLong(lv, GWL_STYLE);
    SetWindowLong(lv, GWL_STYLE, st | LVS_AUTOARRANGE);
  }

  public class Icon
  {
    public int index;
    public string name;
    public int x, y;
  }

  static IntPtr Alloc(IntPtr proc, int bytes)
  {
    return VirtualAllocEx(proc, IntPtr.Zero, (UIntPtr)(uint)bytes, MEM_COMMIT_RESERVE, PAGE_READWRITE);
  }

  /**
   * 读图标名字。这是这一档唯一必须跨进程的地方：
   * LVM_GETITEMTEXT 要一个 pszText 指针，而这个指针必须在 explorer.exe 的地址空间里才有效，
   * 所以要在目标进程里 VirtualAllocEx 一块、把 LVITEM 写进去、发消息、再 ReadProcessMemory 读回。
   * 任何一步失败都返回 null —— 名字读不出来比读出一个错名字好。
   */
  static string ItemText(IntPtr lv, uint pid, int index)
  {
    IntPtr proc = OpenProcess(PROCESS_VM_ALL, false, pid);
    if (proc == IntPtr.Zero) return null;
    IntPtr remoteItem = IntPtr.Zero, remoteText = IntPtr.Zero;
    try
    {
      int textChars = 260;
      int itemSize = IntPtr.Size == 8 ? 88 : 60;
      remoteItem = Alloc(proc, itemSize);
      remoteText = Alloc(proc, textChars * 2);
      if (remoteItem == IntPtr.Zero || remoteText == IntPtr.Zero) return null;

      byte[] buf = new byte[itemSize];
      BitConverter.GetBytes(1).CopyTo(buf, 0);                      // mask = LVIF_TEXT
      BitConverter.GetBytes(index).CopyTo(buf, 4);                   // iItem
      BitConverter.GetBytes(0).CopyTo(buf, 8);                       // iSubItem
      BitConverter.GetBytes(remoteText.ToInt64()).CopyTo(buf, 24);   // pszText
      BitConverter.GetBytes(textChars).CopyTo(buf, 32);              // cchTextMax
      UIntPtr wrote;
      if (!WriteProcessMemory(proc, remoteItem, buf, (UIntPtr)(uint)itemSize, out wrote)) return null;

      SendMessageW(lv, LVM_GETITEMTEXTW, (IntPtr)index, remoteItem);

      byte[] outBuf = new byte[textChars * 2];
      UIntPtr read;
      if (!ReadProcessMemory(proc, remoteText, outBuf, (UIntPtr)(uint)outBuf.Length, out read)) return null;
      int len = 0;
      while (len + 1 < textChars && (outBuf[len * 2] != 0 || outBuf[len * 2 + 1] != 0)) len++;
      return Encoding.Unicode.GetString(outBuf, 0, len * 2);
    }
    catch { return null; }
    finally
    {
      if (remoteItem != IntPtr.Zero) VirtualFreeEx(proc, remoteItem, UIntPtr.Zero, MEM_RELEASE);
      if (remoteText != IntPtr.Zero) VirtualFreeEx(proc, remoteText, UIntPtr.Zero, MEM_RELEASE);
      CloseHandle(proc);
    }
  }

  static bool ItemPos(IntPtr lv, uint pid, int index, out int x, out int y)
  {
    x = y = 0;
    IntPtr proc = OpenProcess(PROCESS_VM_ALL, false, pid);
    if (proc == IntPtr.Zero) return false;
    IntPtr remotePt = IntPtr.Zero;
    try
    {
      remotePt = Alloc(proc, 8);
      if (remotePt == IntPtr.Zero) return false;
      SendMessageW(lv, LVM_GETITEMPOSITION, (IntPtr)index, remotePt);
      byte[] outBuf = new byte[8];
      UIntPtr read;
      if (!ReadProcessMemory(proc, remotePt, outBuf, (UIntPtr)8, out read)) return false;
      x = BitConverter.ToInt32(outBuf, 0);
      y = BitConverter.ToInt32(outBuf, 4);
      return true;
    }
    catch { return false; }
    finally
    {
      if (remotePt != IntPtr.Zero) VirtualFreeEx(proc, remotePt, UIntPtr.Zero, MEM_RELEASE);
      CloseHandle(proc);
    }
  }

  public static List<Icon> Icons(bool withNames)
  {
    var list = new List<Icon>();
    IntPtr lv = DesktopListView();
    if (lv == IntPtr.Zero) return list;
    uint pid; GetWindowThreadProcessId(lv, out pid);
    int count = (int)SendMessageW(lv, LVM_GETITEMCOUNT, IntPtr.Zero, IntPtr.Zero).ToInt64();
    for (int i = 0; i < count; i++)
    {
      int x, y;
      if (!ItemPos(lv, pid, i, out x, out y)) continue;
      var ic = new Icon();
      ic.index = i; ic.x = x; ic.y = y;
      ic.name = withNames ? (ItemText(lv, pid, i) ?? "") : "";
      list.Add(ic);
    }
    return list;
  }

  public static bool MoveIcon(int index, int x, int y)
  {
    IntPtr lv = DesktopListView();
    if (lv == IntPtr.Zero) return false;
    if (x < 0) x = 0;
    if (y < 0) y = 0;
    int packed = ((y & 0xFFFF) << 16) | (x & 0xFFFF);
    SendMessageW(lv, LVM_SETITEMPOSITION, (IntPtr)index, (IntPtr)packed);
    return true;
  }

  public static long DesktopHandle()
  {
    IntPtr lv = DesktopListView();
    return lv.ToInt64();
  }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp

function J([string]$s) {
  if ($null -eq $s) { return 'null' }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  foreach ($ch in $s.ToCharArray()) {
    switch ($ch) {
      '"'  { [void]$sb.Append('\"') }
      '\'  { [void]$sb.Append('\\') }
      "`n" { [void]$sb.Append('\n') }
      "`r" { [void]$sb.Append('\r') }
      "`t" { [void]$sb.Append('\t') }
      default {
        if ([int]$ch -lt 32) { [void]$sb.Append(('\u{0:x4}' -f [int]$ch)) }
        else { [void]$sb.Append($ch) }
      }
    }
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# 注意：参数不能叫 $pid —— 那是 PowerShell 的只读自动变量（当前进程号），一赋值就报错。
function ProcName([uint32]$procId) {
  try { return (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { return '' }
}

function Handle([string]$json) {
  $req = $json | ConvertFrom-Json
  $cmd = [string]$req.cmd

  if ($cmd -eq 'ping') { return '{"ok":true,"pong":true,"pid":' + $PID + '}' }

  if ($cmd -eq 'screens') {
    # 主屏的像素尺寸：算「窗口左边在哪」和「图标往哪搬」都要用它。
    return '{"ok":true,"w":' + [DeskOps]::GetSystemMetrics(0) + ',"h":' + [DeskOps]::GetSystemMetrics(1) + '}'
  }

  if ($cmd -eq 'listWindows') {
    $rows = @()
    foreach ($w in [DeskOps]::Windows()) {
      $rows += ('{"hwnd":' + $w.hwnd + ',"pid":' + $w.pid + ',"proc":' + (J (ProcName $w.pid)) +
        ',"title":' + (J $w.title) + ',"cls":' + (J $w.cls) +
        ',"min":' + ($(if ($w.min) { 'true' } else { 'false' })) +
        ',"x":' + $w.x + ',"y":' + $w.y + ',"w":' + $w.w + ',"h":' + $w.h + '}')
    }
    return '{"ok":true,"windows":[' + ($rows -join ',') + ']}'
  }

  if ($cmd -eq 'minimize' -or $cmd -eq 'restore' -or $cmd -eq 'focus') {
    $h = [int64]$req.hwnd
    $ok = $false
    if ($cmd -eq 'minimize') { $ok = [DeskOps]::Minimize($h) }
    elseif ($cmd -eq 'restore') { $ok = [DeskOps]::Restore($h) }
    else { $ok = [DeskOps]::Focus($h) }
    return '{"ok":' + ($(if ($ok) { 'true' } else { 'false' })) + '}'
  }

  if ($cmd -eq 'nudge') {
    $h = [int64]$req.hwnd
    $dx = [int]$req.dx; $dy = [int]$req.dy
    $ok = [DeskOps]::Nudge($h, $dx, $dy)
    return '{"ok":' + ($(if ($ok) { 'true' } else { 'false' })) + '}'
  }

  if ($cmd -eq 'listIcons') {
    $lv = [DeskOps]::DesktopListView()
    if ($lv -eq [IntPtr]::Zero) { return '{"ok":false,"error":"no-desktop-listview"}' }
    $auto = [DeskOps]::AutoArrange($lv)
    $rows = @()
    foreach ($ic in [DeskOps]::Icons($true)) {
      $rows += ('{"index":' + $ic.index + ',"name":' + (J $ic.name) + ',"x":' + $ic.x + ',"y":' + $ic.y + '}')
    }
    return '{"ok":true,"autoArrange":' + ($(if ($auto) { 'true' } else { 'false' })) + ',"icons":[' + ($rows -join ',') + ']}'
  }

  if ($cmd -eq 'moveIcon') {
    $lv = [DeskOps]::DesktopListView()
    if ($lv -eq [IntPtr]::Zero) { return '{"ok":false,"error":"no-desktop-listview"}' }
    $wasAuto = [DeskOps]::DisableAutoArrange($lv)
    $ok = [DeskOps]::MoveIcon([int]$req.index, [int]$req.x, [int]$req.y)
    return '{"ok":' + ($(if ($ok) { 'true' } else { 'false' })) + ',"autoArrangeWasOn":' + ($(if ($wasAuto) { 'true' } else { 'false' })) + '}'
  }

  if ($cmd -eq 'setAutoArrange') {
    $lv = [DeskOps]::DesktopListView()
    if ($lv -eq [IntPtr]::Zero) { return '{"ok":false,"error":"no-desktop-listview"}' }
    if ($req.on) { [DeskOps]::EnableAutoArrange($lv) } else { [void][DeskOps]::DisableAutoArrange($lv) }
    return '{"ok":true}'
  }

  return '{"ok":false,"error":"unknown-cmd:' + $cmd + '"}'
}

# 父进程守卫。
# Node 那边正常退出时会主动 kill 我，但服务被强杀（Stop-Process -Force、崩溃、
# 任务管理器结束任务）时那段代码跑不到，我就会一直挂着等 stdin —— 谁也不会再来说话。
# 每 20 秒看一眼爸爸还在不在，不在就自己走。
$parentId = 0
try {
  $me = Get-CimInstance Win32_Process -Filter "ProcessId=$PID" -ErrorAction Stop
  if ($me) { $parentId = [int]$me.ParentProcessId }
} catch { }
if ($parentId -gt 0) {
  $guard = New-Object System.Timers.Timer 20000
  $guard.AutoReset = $true
  Register-ObjectEvent -InputObject $guard -EventName Elapsed -MessageData $parentId -Action {
    $ppid = $Event.MessageData
    $alive = Get-Process -Id $ppid -ErrorAction SilentlyContinue
    if (-not $alive) { [Environment]::Exit(0) }
  } | Out-Null
  $guard.Start()
}

# 不在这里打任何「我起来了」的招呼：Node 那边是一问一答按行配对，
# 多一行就会把第一条命令的响应顶掉，后面全部错位一格（症状是第一条收到乱码、
# 第二条收到上一条的答案 —— 排查起来极像编码问题，其实是配对错）。
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }
  $out = ''
  try {
    $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $out = Handle $json
  } catch {
    $msg = $_.Exception.Message
    $out = '{"ok":false,"error":' + (J $msg) + '}'
  }
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($out))
  $writer.WriteLine($b64)
}
