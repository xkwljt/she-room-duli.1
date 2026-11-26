// 桌面操作（B 档 / C 档）—— 让她真的能碰窗口和图标。
//
// 三层结构：
//   1. desk-bridge.ps1（常驻 PowerShell）：只认 Win32，如实报告和改变系统状态，不做判断。
//   2. 这个文件：**判断层**。保护名单、可撤销记录、节流、把 hwnd 变成她能说的那句人话。
//   3. serve.mjs：把这层的结果翻成她的话，并决定什么时候该做。
//
// 为什么判断放在 Node 而不是 PS：这里要单测。上一批 bug（「到边了」其实停在半路、
// 「走了 4 步 0 像素」）全是「说了没做的事」，而这类错误最容易在「哪些窗口能碰」上重演 ——
// 碰错一个窗口，她就把自己的宿主最小化了，从此再也叫不出来。
//
// 一条硬规则：**任何写操作之前先确认目标不在保护名单里**。不靠调用方自觉。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PS1 = path.join(HERE, 'desk-bridge.ps1');
// 图标的撤销记录要落盘。窗口那条有「二十五秒自动放回」兜底，图标没有 ——
// 服务重启一次就「搬走了放不回去」，那是把他的桌面弄乱还赖账。
const ICON_UNDO_FILE = path.join(HERE, 'desk-undo.json');

// ── 保护名单 ────────────────────────────────────────────────────────────
// 这些进程的窗口一律不许碰。分三类：
//   a) 她自己的肉身：electron 是桌宠宿主，msedge 是她的房间页 —— 最小化一个等于自断手脚。
//   b) 房间服务：node（serve.mjs）、cmd（start.bat 那个loop）、powershell（这个桥自己）。
//   c) 用户正在依赖的东西：explorer（桌面本身，动了图标就没了）、输入法、UWP 宿主。
// 按进程名匹配（小写、去 .exe）。不是按标题 —— 标题会变，进程名不会。
export const PROTECT_PROCS = [
  // a) 她自己的肉身：宿主 electron、她的房间页 msedge。收掉一个 = 自断手脚。
  'electron', 'msedge', 'node', 'cmd', 'powershell', 'pwsh', 'conhost',
  'python', 'pythonw', 'dwm', 'winlogon', 'csrss',
  'textinputhost', 'applicationframehost', 'searchhost', 'shellexperiencehost',
  'startmenuexperiencehost', 'systemsettings', 'taskmgr', 'deepseek harness',
  'windowsterminal', 'wt',
  // b) 桌面本身：explorer。动它的窗口会连桌面一起晃，图标也可能跟着重排。
  'explorer'
];
// 注意这里**没有** chrome：那是他自己开的浏览器，正是「收窗口」该收的东西。
// msedge 要保护是因为她的房间页跑在那儿 —— 两个浏览器在名单里一视同仁是错的。

// 标题里带这些词的也不许碰（有些壳进程名很中性，只能靠标题认）。
// 「不要关闭 / 请勿关闭」是用户自己给服务窗口起的名字 —— 那是他明写的边界。
export const PROTECT_TITLE = /(她的房间|画板服务|不要关闭|请勿关闭|deepseek\s*harness|任务管理器)/i;

// 反过来：这些是她**最想**去玩的（回执里能说出名字，才有「我收了你那个窗口」的实感）。
const PLAYFUL_HINT = /(qq|微信|wechat|网盘|bilibili|哔哩|抖音|抖音|网易云|音乐|steam|浏览器|workbuddy|夸克)/i;

function procKey(name) {
  return String(name || '').toLowerCase().replace(/\.exe$/, '').trim();
}

/**
 * 这个窗口能不能碰？返回 null = 能；返回字符串 = 不能的理由（她可以照着说）。
 * 纯函数，单测直接调。
 */
export function guardWindow(win) {
  if (!win) return '没有这个窗口';
  const p = procKey(win.proc);
  if (PROTECT_PROCS.includes(p)) return '那是我自己/服务所在的窗口，动了就把自己关掉了';
  if (PROTECT_TITLE.test(String(win.title || ''))) return '那个窗口关不得（他写着别关）';
  if (!String(win.title || '').trim()) return '那个窗口没有标题，认不出是什么';
  return null;
}

/** 从窗口列表里挑出「她可以玩的」。带排序：她更想碰的排前面。 */
export function playableWindows(windows = []) {
  return windows
    .filter((w) => !guardWindow(w))
    .filter((w) => w.w !== 0 && w.h !== 0)
    .map((w) => ({ ...w, playful: PLAYFUL_HINT.test(String(w.title || '') + ' ' + String(w.proc || '')) }))
    .sort((a, b) => Number(b.playful) - Number(a.playful) || Number(b.w * b.h) - Number(a.w * a.h));
}

// ── 常驻桥 ──────────────────────────────────────────────────────────────
let child = null;
let pending = null;          // 一次只跑一条：协议是一问一答，并发会串台
let chain = Promise.resolve();
let spawnCount = 0;

function startBridge() {
  if (child) return child;
  const ps = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

  ps.stdout.setEncoding('utf8');
  let buf = '';
  ps.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line || !pending) continue;
      const p = pending;
      pending = null;
      try {
        const text = Buffer.from(line, 'base64').toString('utf8');
        p.resolve(JSON.parse(text));
      } catch (error) {
        p.resolve({ ok: false, error: 'bridge-bad-json: ' + String(error?.message || error) });
      }
    }
  });
  ps.stderr.setEncoding('utf8');
  let errBuf = '';
  ps.stderr.on('data', (c) => { errBuf = (errBuf + c).slice(-2000); });

  ps.on('exit', (code) => {
    if (child === ps) child = null;
    if (pending) {
      const p = pending;
      pending = null;
      p.resolve({ ok: false, error: 'bridge-exited(' + code + ')' + (errBuf ? ': ' + errBuf.slice(-300) : '') });
    }
  });
  ps.on('error', () => { if (child === ps) child = null; });

  child = ps;
  spawnCount += 1;
  return ps;
}

function callRaw(cmd, args = {}, { timeoutMs = 25_000 } = {}) {
  return new Promise((resolve) => {
    const ps = startBridge();
    const payload = Buffer.from(JSON.stringify({ cmd, ...args }), 'utf8').toString('base64');
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      if (pending && pending.timer === timer) pending = null;
      // 桥卡住了：杀掉重开，这次如实报错，不假装成功。
      try { ps.kill(); } catch { /* 已经死了 */ }
      resolve({ ok: false, error: 'bridge-timeout' });
    }, timeoutMs);
    timer.unref?.();

    // 一次只跑一条：上一条没回就排队（PS 那边是串行读行的）。
    const send = () => {
      if (done) return;
      pending = {
        timer,
        resolve: (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); }
      };
      try {
        ps.stdin.write(payload + '\n');
      } catch (error) {
        done = true;
        clearTimeout(timer);
        pending = null;
        resolve({ ok: false, error: 'bridge-write: ' + String(error?.message || error) });
      }
    };
    if (pending) { chain = chain.then(() => new Promise((r) => setTimeout(r, 30))).then(send); }
    else send();
  });
}

function call(cmd, args, opts) {
  const run = () => callRaw(cmd, args, opts);
  const p = chain.then(run, run);
  chain = p.then(() => {}, () => {});
  return p;
}

export async function ping() {
  return call('ping', {}, { timeoutMs: 30_000 });
}

// ── 窗口 ────────────────────────────────────────────────────────────────
export async function listWindows() {
  const r = await call('listWindows');
  if (!r.ok) return { ok: false, error: r.error || 'list-failed', windows: [] };
  return { ok: true, windows: Array.isArray(r.windows) ? r.windows : [] };
}

/** 按 hwnd / 进程名 / 标题片段找窗口。返回 { win } 或 { error }。 */
export function findWindow(windows, sel = {}) {
  const list = Array.isArray(windows) ? windows : [];
  if (Number(sel.hwnd)) {
    const w = list.find((x) => Number(x.hwnd) === Number(sel.hwnd));
    return w ? { win: w } : { error: 'no-such-window' };
  }
  const proc = procKey(sel.proc);
  const title = String(sel.title || '').trim();
  let hit = list;
  if (proc) {
    // 先精确（'qq' 只认 qq，不认 qqmusic），没有再退一步按包含认
    // （进程名常带版本尾巴：Nahimic3 / QQProtect / 360se6 —— 用户说的只会是前一段）。
    const exact = hit.filter((x) => procKey(x.proc) === proc);
    hit = exact.length ? exact : hit.filter((x) => procKey(x.proc).includes(proc));
  }
  if (title) hit = hit.filter((x) => String(x.title || '').includes(title));
  if (hit.length === 0) return { error: 'no-match' };
  // 同进程多窗口时挑「活的、面积最大的」那个 —— 那通常是主窗口，不是浮层。
  const sorted = [...hit].sort((a, b) =>
    Number(a.min) - Number(b.min) || (b.w * b.h) - (a.w * a.h));
  return { win: sorted[0], candidates: hit.length };
}

// ── 从一句人话里挑目标 ──────────────────────────────────────────────────
// 这一段是「做错事」的高风险区，所以从 serve.mjs 搬到这里来，好单测。
// 一条铁律：**他点了名，就必须是那个**。点了名却没开，要说「没看到它开着」，
// 不能顺手挑一个别的来交差 —— 那正是「动了却说没动」的邻居。

/** 常见程序的名字：句子里点了名却没找到窗口时，才知道该说「没看到它开着」。 */
export const KNOWN_APP = /(qq|微信|wechat|浏览器|网盘|音乐|抖音|b站|哔哩|steam|夸克|钉钉|飞书|q音|网易云)/i;

export function pickWindowByText(windows, text) {
  const flat = String(text || '').toLowerCase();
  const play = playableWindows(windows);
  const scored = [];
  for (const w of play) {
    const title = String(w.title || '').toLowerCase();
    const proc = String(w.proc || '').toLowerCase().replace(/\.exe$/, '');
    let s = 0;
    if (title && flat.includes(title)) s = title.length * 3;
    else {
      for (let n = Math.min(8, title.length); n >= 2; n -= 1) {
        if (flat.includes(title.slice(0, n))) { s = n; break; }
      }
    }
    if (!s && proc.length >= 2 && flat.includes(proc)) s = proc.length;
    if (s > 0) scored.push({ w, s });
  }
  scored.sort((a, b) => b.s - a.s || (b.w.w * b.w.h) - (a.w.w * a.w.h));
  return { win: scored[0]?.w || null, named: scored.length > 0 };
}

export function pickIconByText(icons, text) {
  const flat = String(text || '').toLowerCase();
  const hit = (Array.isArray(icons) ? icons : [])
    .map((ic) => ({ ic, s: String(ic.name || '').toLowerCase().trim() }))
    .filter((x) => x.s.length >= 2 && flat.includes(x.s))
    .sort((a, b) => b.s.length - a.s.length);
  return hit[0]?.ic || null;
}

/** 没点名就自己挑一个：挑离常用区（左上）最远的那个 —— 桌面边上那些通常最不常用。 */
export function pickIconForFun(icons) {
  const usable = (Array.isArray(icons) ? icons : [])
    .filter((ic) => !/^(回收站|recycle)/i.test(String(ic.name || '').trim()));
  if (!usable.length) return null;
  const maxX = Math.max(...usable.map((i) => i.x)) || 1;
  const maxY = Math.max(...usable.map((i) => i.y)) || 1;
  return [...usable].sort((a, b) => (b.x / maxX + b.y / maxY) - (a.x / maxX + a.y / maxY))[0];
}

// ── 可撤销记录 ──────────────────────────────────────────────────────────
// 她动的每一下都记下来，为的是「放回去」能真的放回去。
// 只在内存里：服务重启就没 —— 那也意味着桌面已经被用户自己重排过了，硬搬回去反而更糟。
const undo = {
  windows: new Map(),   // hwnd -> { title, proc, minimizedByUs, nudged:[dx,dy] }
  icons: null           // { autoArrangeWasOn, items:[{index,x,y,name}] }
};

function rememberWindow(win) {
  const key = Number(win.hwnd);
  const cur = undo.windows.get(key) || {
    hwnd: key, title: win.title, proc: win.proc, minimizedByUs: false, nudged: [0, 0]
  };
  cur.title = win.title;
  undo.windows.set(key, cur);
  return cur;
}

function saveIconUndo() {
  try {
    if (!undo.icons) { fs.rmSync(ICON_UNDO_FILE, { force: true }); return; }
    fs.writeFileSync(ICON_UNDO_FILE, JSON.stringify(undo.icons), 'utf8');
  } catch { /* 写不进去不该让「搬图标」失败，只是重启后可能放不回去 */ }
}

function loadIconUndo() {
  if (undo.icons) return undo.icons;
  try {
    const data = JSON.parse(fs.readFileSync(ICON_UNDO_FILE, 'utf8'));
    if (data && Array.isArray(data.items) && data.items.length) undo.icons = data;
  } catch { /* 没有记录是常态 */ }
  return undo.icons;
}

export function undoState() {
  return {
    windows: [...undo.windows.values()],
    icons: undo.icons ? { autoArrangeWasOn: undo.icons.autoArrangeWasOn, count: undo.icons.items.length } : null
  };
}

export function clearUndo() {
  undo.windows.clear();
  undo.icons = null;
  saveIconUndo();
}

async function actOnWindow(sel, action, payload = {}) {
  const listed = await listWindows();
  if (!listed.ok) return { ok: false, error: listed.error };
  const found = findWindow(listed.windows, sel);
  if (found.error) return { ok: false, error: found.error };
  const win = found.win;
  const blocked = guardWindow(win);
  if (blocked) return { ok: false, error: 'protected', why: blocked, win };

  const rec = rememberWindow(win);
  if (action === 'minimize') {
    if (win.min) return { ok: true, already: true, win };
    const r = await call('minimize', { hwnd: win.hwnd });
    if (!r.ok) return { ok: false, error: 'minimize-failed', win };
    rec.minimizedByUs = true;
    return { ok: true, win, already: false };
  }
  if (action === 'restore') {
    const r = await call('restore', { hwnd: win.hwnd });
    if (!r.ok) return { ok: false, error: 'restore-failed', win };
    rec.minimizedByUs = false;
    return { ok: true, win, wasMin: win.min === true };
  }
  if (action === 'nudge') {
    const dx = Math.round(Number(payload.dx) || 0);
    const dy = Math.round(Number(payload.dy) || 0);
    const r = await call('nudge', { hwnd: win.hwnd, dx, dy });
    if (!r.ok) return { ok: false, error: 'nudge-failed', win };
    rec.nudged = [rec.nudged[0] + dx, rec.nudged[1] + dy];
    return { ok: true, win, dx, dy };
  }
  return { ok: false, error: 'bad-action' };
}

export const minimizeWindow = (sel) => actOnWindow(sel, 'minimize');
export const restoreWindow = (sel) => actOnWindow(sel, 'restore');
export const nudgeWindow = (sel, dx, dy) => actOnWindow(sel, 'nudge', { dx, dy });

/** 全屏最小化：她只碰「非保护」的那些，绝不 MinimizeAll（那会把她的宿主一起收掉）。 */
export async function minimizePlayable({ limit = 6 } = {}) {
  const listed = await listWindows();
  if (!listed.ok) return { ok: false, error: listed.error, done: [] };
  const targets = playableWindows(listed.windows).filter((w) => !w.min).slice(0, limit);
  const done = [];
  for (const w of targets) {
    const r = await actOnWindow({ hwnd: w.hwnd }, 'minimize');
    done.push({ ok: r.ok === true, title: w.title, proc: w.proc, error: r.error });
  }
  return { ok: true, done, count: done.filter((d) => d.ok).length };
}

/** 「放出来」：把她收过的窗口原样还原（只还原她收的，不动别人）。 */
export async function restoreAllOurs() {
  const targets = [...undo.windows.values()].filter((r) => r.minimizedByUs);
  const done = [];
  for (const rec of targets) {
    const r = await call('restore', { hwnd: rec.hwnd });
    if (r.ok) rec.minimizedByUs = false;
    done.push({ ok: r.ok === true, title: rec.title, hwnd: rec.hwnd });
  }
  // 回读一遍：命令说成功不算数，窗口现在是不是还缩着才算。
  // 有的窗口（自绘边框那种）对还原命令没反应，返回值却是开心的。
  if (done.length) {
    const after = await listWindows();
    if (after.ok) {
      for (const d of done) {
        const w = after.windows.find((x) => Number(x.hwnd) === Number(d.hwnd));
        if (w && w.min) {
          d.ok = false;
          // 没放回来就还记着这笔账：下次说「放出来」再试一次，而不是假装放过了。
          const rec = undo.windows.get(Number(d.hwnd));
          if (rec) rec.minimizedByUs = true;
        }
      }
    }
  }
  return { ok: true, done, count: done.filter((d) => d.ok).length };
}

/** 「推回去」：把她推出去的那点偏移抹平。推窗口是个「晃一下」的动作，不该留下永久改动的布局。 */
export async function undoNudges() {
  const targets = [...undo.windows.values()].filter((r) => r.nudged[0] || r.nudged[1]);
  const done = [];
  for (const rec of targets) {
    const r = await call('nudge', { hwnd: rec.hwnd, dx: -rec.nudged[0], dy: -rec.nudged[1] });
    if (r.ok) rec.nudged = [0, 0];
    done.push({ ok: r.ok === true, title: rec.title });
  }
  return { ok: true, done, count: done.filter((d) => d.ok).length };
}

export async function screenSize() {
  const r = await call('screens');
  if (!r.ok) return { ok: false, error: r.error || 'screens-failed', w: 0, h: 0 };
  return { ok: true, w: Number(r.w) || 0, h: Number(r.h) || 0 };
}

// ── 桌面图标 ────────────────────────────────────────────────────────────
export async function listIcons() {
  const r = await call('listIcons');
  if (!r.ok) return { ok: false, error: r.error || 'icons-failed', icons: [] };
  return { ok: true, icons: Array.isArray(r.icons) ? r.icons : [], autoArrange: r.autoArrange === true };
}

/**
 * 搬一个图标。index 用 listIcons 拿到的索引（不是名字 —— 名字只用来告诉他「我搬了哪个」）。
 * 注意：桌面开了「自动排列」时，搬完系统会立刻把它弹回去。所以这里会先关掉自动排列，
 * 并把「本来就是开着的」记下来 —— 撤销时要还原，否则等于偷偷改了他的桌面设置。
 */
export async function moveIcon({ index, x, y }) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0) return { ok: false, error: 'bad-index' };
  const px = Math.round(Number(x));
  const py = Math.round(Number(y));
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { ok: false, error: 'bad-pos' };
  if (px < 0 || py < 0 || px > 20000 || py > 20000) return { ok: false, error: 'out-of-range' };

  // 第一次搬之前先拍一张全量原位照。
  // **必须在真正移动之前**：移动后再拍，拍到的就是已经被挪走的样子，
  // 撤销就成了「挪回挪走之后的位置」—— 看着像撤销成功了，其实什么都没回。
  // （这个 bug 实测过：搬了 1 个、撤销报成功 114 个，图标却还在新位置。）
  // 先看有没有上一轮（服务重启前）留下的原位照，有就别重拍 ——
  // 重拍会把「第一次搬之前的样子」换成「已经搬过的样子」。
  loadIconUndo();
  if (!undo.icons) {
    const before = await listIcons();
    undo.icons = {
      autoArrangeWasOn: before.ok ? before.autoArrange === true : false,
      items: before.ok ? before.icons.map((ic) => ({ index: ic.index, x: ic.x, y: ic.y, name: ic.name })) : []
    };
    saveIconUndo();
  }

  const r = await call('moveIcon', { index: i, x: px, y: py });
  if (!r.ok) return { ok: false, error: r.error || 'move-failed' };
  const wasAuto = r.autoArrangeWasOn === true;
  return { ok: true, index: i, x: px, y: py, autoArrangeWasOn: wasAuto, autoArrangeWasOff: undo.icons.autoArrangeWasOn };
}

/** 把图标放回原位；如果原来是「自动排列」，顺手把它恢复回去。 */
export async function restoreIcons() {
  const rec = loadIconUndo();
  if (!rec || rec.items.length === 0) return { ok: true, count: 0, note: '没搬过图标' };

  // 桌面动过了就别硬搬：图标数变了说明他自己增删/重排过，
  // 拿旧快照按 index 搬，会把「别人的图标」挪到奇怪的地方。
  const now = await listIcons();
  if (now.ok && now.icons.length !== rec.items.length) {
    return {
      ok: false, error: 'desktop-changed', count: 0,
      note: `桌面上图标数变了（${rec.items.length} → ${now.icons.length}），我不敢按旧位置乱放`
    };
  }

  // 只搬真的偏了的那些。114 个图标全搬一遍没必要，也更容易被 explorer 节流吞掉。
  const need = now.ok
    ? rec.items.filter((it) => {
        const cur = now.icons.find((i) => i.index === it.index);
        return cur && (Math.abs(cur.x - it.x) > 8 || Math.abs(cur.y - it.y) > 8);
      })
    : rec.items;
  for (const it of need) {
    await call('moveIcon', { index: it.index, x: it.x, y: it.y });
  }

  // 回读：搬出去多少次不算数，**几个真的回去了**才算。
  // 而且只数「刚才真的偏了」的那些 —— 114 个图标里 113 个本来就在原位，
  // 把它们算进去就会回一句「都放回去了（114 个）」，而实际只搬动了 1 个。
  await new Promise((r) => setTimeout(r, 400));
  const after = await listIcons();
  const back = after.ok
    ? need.filter((it) => {
        const cur = after.icons.find((i) => i.index === it.index);
        return cur && Math.abs(cur.x - it.x) <= 8 && Math.abs(cur.y - it.y) <= 8;
      }).length
    : need.length;

  // 自动排列放在最后恢复：它一打开，图标会立刻按系统规则重排（等于强制归位）。
  let autoBack = false;
  if (rec.autoArrangeWasOn) {
    const r = await call('setAutoArrange', { on: true });
    autoBack = r.ok === true;
  }
  undo.icons = null;
  saveIconUndo();
  return { ok: true, count: back, needed: need.length, total: rec.items.length, autoArrangeRestored: autoBack };
}

/** 桌面图标区的像素范围（挑落点用：把图标丢到哪儿才不像「原地抖一下」）。 */
export async function desktopMetrics() {
  const icons = await listIcons();
  const wins = await listWindows();
  const desk = wins.ok ? wins.windows.find((w) => procKey(w.proc) === 'explorer' || /Progman|WorkerW/i.test(w.cls || '')) : null;
  if (!icons.ok) return { ok: false, error: icons.error };
  const xs = icons.icons.map((i) => i.x);
  const ys = icons.icons.map((i) => i.y);
  return {
    ok: true,
    count: icons.icons.length,
    bounds: xs.length ? { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) } : null,
    desk: desk ? { x: desk.x, y: desk.y, w: desk.w, h: desk.h } : null
  };
}

export function bridgeStats() {
  return { alive: child !== null, spawnCount, busy: pending !== null };
}

export function shutdown() {
  if (child) {
    try { child.stdin.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    child = null;
  }
}
