# 鼠标点击钩子（常驻进程）—— 让她「感觉到被他戳了一下」。
#
# 为什么必须做到系统层：桌宠（dsh-pet 0.3.8）的点击是**渲染进程里本地播放**一个
# `events.clicks` 动画，除了「有锁时上报一次 force release」之外，服务端完全无痕。
# `/state` 里没有点击计数，`/anim` 也不会被写。也就是说：不自己听鼠标，房间永远
# 不可能知道「他刚才戳了她」—— 她只能等下一次他发消息时假装知道。
#
# 这个文件只做一件事：低级鼠标钩子（WH_MOUSE_LL），把**左键按下/松开**的屏幕坐标
# 原样吐出来。**不做命中判断**（那是 Node 侧 click-sense.mjs 的事，要能单测）：
#   · 她此刻在哪、多大，Node 那边每半秒从 /pose 读一次；
#   · 这里不知道也不关心「哪只是桌宠」，只保证「按下发生在 (x,y)」这件事是真的。
#
# 输出：一行一个紧凑 JSON（stdout，UTF-8 无 BOM）。
#   {"k":"ready","w":2048,"h":1152,"vw":2048,"vh":1152,"vx":0,"vy":0}
#   {"k":"down","t":1690000000123,"x":301,"y":447}
#   {"k":"up","t":1690000000140,"x":301,"y":447}
# w/h   = 主屏逻辑尺寸（GetSystemMetrics(0/1)，受 DPI 虚拟化影响，与本进程坐标同一口径）
# vw/vh/vx/vy = 所有屏并集（虚拟桌面）原点与尺寸 —— 归一化 pose 的基准就是它。
#
# 只监听，不注入、不改鼠标行为（回调里恒 return CallNextHookEx，并立即入队）。
# 钩子回调里绝不写 stdout：系统对 LL 钩子有超时限制（超了会被静默摘掉），
# 所以回调只 lock + 入队，主消息泵每轮 flush。

# -SelfTest "x,y"：排障用，启动 1.2 秒后在那一处真点一下（证明「钩子→坐标」通）。
# 正常启动（Node 那边不传）永远是空串，这条分支不存在。
param([string]$SelfTest = '')

$ErrorActionPreference = 'Stop'

$cs = @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;

public static class ClickHook
{
  delegate IntPtr LowLevelProc(int nCode, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr SetWindowsHookEx(int idHook, LowLevelProc lpfn, IntPtr hMod, uint dwThreadId);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint min, uint max);
  [DllImport("user32.dll")] static extern bool PeekMessage(out MSG m, IntPtr h, uint min, uint max, uint remove);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG m);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG m);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern uint GetDpiForSystem();

  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
  [StructLayout(LayoutKind.Sequential)] struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr extraInfo; }

  const int WH_MOUSE_LL = 14;
  const int WM_LBUTTONDOWN = 0x0201;
  const int WM_LBUTTONUP = 0x0202;
  // 双击序列里，**第二次按下发的是 WM_LBUTTONDBLCLK，不是 WM_LBUTTONDOWN**。
  // 2026-11-21 实测踩到：连点三下只收到两组 down/up，第三下「凭空消失」——
  // 表现是「他明明戳了五下，她只说戳了两下」。少算一次听着无害，
  // 但连戳阈值（minTaps=3）就是靠次数判的，漏一次她就不开口了。
  const int WM_LBUTTONDBLCLK = 0x0203;

  static LowLevelProc proc;           // 必须保持引用，否则回调被 GC 回收 = 钩子静默失效
  static IntPtr hook = IntPtr.Zero;
  static readonly Queue<string> q = new Queue<string>();
  static readonly object gate = new object();
  static StreamWriter outw;

  static long NowMs()
  {
    return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
  }

  static void Enqueue(string kind, int x, int y)
  {
    string line = "{\"k\":\"" + kind + "\",\"t\":" + NowMs() + ",\"x\":" + x + ",\"y\":" + y + "}";
    lock (gate) { q.Enqueue(line); }
  }

  static IntPtr Callback(int nCode, IntPtr wParam, IntPtr lParam)
  {
    if (nCode >= 0)
    {
      int msg = (int)wParam;
      if (msg == WM_LBUTTONDOWN || msg == WM_LBUTTONDBLCLK || msg == WM_LBUTTONUP)
      {
        MSLLHOOKSTRUCT d = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        Enqueue(msg == WM_LBUTTONUP ? "up" : "down", d.pt.X, d.pt.Y);
      }
    }
    return CallNextHookEx(hook, nCode, wParam, lParam);
  }

  /// 起钩子并跑消息泵，永不返回（除非进程被关掉 / 父进程没了 → Environment.Exit）。
  /// selfTest 非空（"x,y"）时，启动 1.2 秒后在那一处真点一下（排障开关，见文件头）。
  public static void Run(string selfTest)
  {
    outw = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    outw.AutoFlush = true;
    // 先把本进程标成 per-monitor DPI aware，再读任何尺寸。
    //
    // 2026-11-21 实测（125% 缩放）：不设之前，钩子回调给的是**物理像素**（SetCursorPos(1000,620)
    // 点下去，回调报 1250,775），而 GetCursorPos / GetSystemMetrics 给的是**逻辑像素**
    // —— 同一台机器上两套数，命中判定必然算错 20%。设成 aware 之后全部统一到物理像素。
    // 失败也不要紧（宿主可能已经设过），ready 里带上 dpi，Node 侧按 dpi/96 自己换算。
    bool aware = false;
    try { aware = SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { aware = false; }
    uint dpi = 96;
    try { dpi = GetDpiForSystem(); } catch { dpi = 96; }
    if (dpi == 0) dpi = 96;
    outw.WriteLine("{\"k\":\"ready\",\"w\":" + GetSystemMetrics(0)
      + ",\"h\":" + GetSystemMetrics(1)
      + ",\"vw\":" + GetSystemMetrics(78)   // SM_CXVIRTUALSCREEN
      + ",\"vh\":" + GetSystemMetrics(79)   // SM_CYVIRTUALSCREEN
      + ",\"vx\":" + GetSystemMetrics(76)   // SM_XVIRTUALSCREEN
      + ",\"vy\":" + GetSystemMetrics(77)
      + ",\"dpi\":" + dpi
      + ",\"aware\":" + (aware ? "true" : "false") + "}");

    proc = new LowLevelProc(Callback);
    hook = SetWindowsHookEx(WH_MOUSE_LL, proc, GetModuleHandle(null), 0);
    if (hook == IntPtr.Zero)
    {
      outw.WriteLine("{\"k\":\"error\",\"why\":\"hook-failed\",\"code\":" + Marshal.GetLastWin32Error() + "}");
      Environment.Exit(2);
    }

    // 自检：-SelfTest "x,y" 时在那一处真点一下，用来确认「钩子→命中→回调」是通的。
    // 生产路径永远不会走这里（Node 那边不传这个参数）。
    if (!String.IsNullOrEmpty(selfTest))
    {
      int sx = 1000, sy = 620, times = 1, gap = 260;
      var parts = selfTest.Split(',');
      if (parts.Length >= 2)
      {
        int.TryParse(parts[0].Trim(), out sx);
        int.TryParse(parts[1].Trim(), out sy);
      }
      if (parts.Length >= 4)
      {
        int.TryParse(parts[2].Trim(), out times);
        int.TryParse(parts[3].Trim(), out gap);
      }
      if (times < 1) times = 1;
      if (gap < 30) gap = 30;
      var th = new System.Threading.Thread(() => { System.Threading.Thread.Sleep(1200); SelfClick(sx, sy, times, gap); });
      th.IsBackground = true;
      th.Start();
    }

    // 主泵：PeekMessage 非阻塞轮询（8ms 一拍）。
    //
    // 为什么不用 GetMessage 阻塞：钩子回调在**安装钩子的线程**上被调用，但队列里攒下的行
    // 只有回到这个循环才会写出去。用 GetMessage 的话，一旦某批事件没有伴随一条会被这个泵
    // 取到的线程消息，行就永远卡在队列里 —— 表现是「他明明点了，她毫无反应」，还查不出原因。
    // 8ms 空转的 CPU 代价可以忽略（每秒 125 次 PeekMessage）。
    var tick = 0;
    while (true)
    {
      MSG m;
      while (PeekMessage(out m, IntPtr.Zero, 0, 0, 1 /* PM_REMOVE */))
      {
        TranslateMessage(ref m);
        DispatchMessage(ref m);
      }
      Flush();
      System.Threading.Thread.Sleep(8);
      tick++;
      if (tick % 3000 == 0) outw.WriteLine("{\"k\":\"alive\",\"t\":" + NowMs() + "}");
    }
  }

  static void Flush()
  {
    string[] lines;
    lock (gate)
    {
      if (q.Count == 0) return;
      lines = q.ToArray();
      q.Clear();
    }
    for (int i = 0; i < lines.Length; i++) outw.WriteLine(lines[i]);
  }

  /// 自检专用的「真点一下」：记下原位置 → 挪到 (x,y) → 按下 → 松开 → 挪回去。
  /// 只用来证明钩子真的能听见点击（跑完立刻恢复光标，不留痕迹）。
  /// 自检专用的「真点一下」：记下原位置 → 挪到 (x,y) → 连点 times 下 → 挪回去。
  /// 只用来证明钩子真的能听见点击（跑完立刻恢复光标，不留痕迹）。
  static void SelfClick(int x, int y, int times, int gapMs)
  {
    POINT old;
    GetCursorPos(out old);
    bool moved = SetCursorPos(x, y);
    System.Threading.Thread.Sleep(140);
    POINT now;
    GetCursorPos(out now);
    Enqueue("selftest-moved", now.X, now.Y);
    for (int i = 0; i < times; i++)
    {
      mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
      System.Threading.Thread.Sleep(55);
      mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
      if (i < times - 1) System.Threading.Thread.Sleep(gapMs);
    }
    System.Threading.Thread.Sleep(140);
    SetCursorPos(old.X, old.Y);
    lock (gate) { q.Enqueue("{\"k\":\"selftest-done\",\"t\":" + NowMs() + ",\"moved\":" + (moved ? "true" : "false") + ",\"times\":" + times + ",\"at\":[" + now.X + "," + now.Y + "]}"); }
  }

  /// 探一下当前鼠标位置（Node 侧校准时用；正常不调）。
  public static string Cursor()  {
    POINT p;
    GetCursorPos(out p);
    return "{\"k\":\"cursor\",\"x\":" + p.X + ",\"y\":" + p.Y + "}";
  }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp

# 父进程守卫：Node 被强杀时（Stop-Process -Force / 崩溃）没人来关我，
# 低级钩子会一直挂到用户注销 —— 20 秒看一眼爸爸还在不在。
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

[ClickHook]::Run($SelfTest)
