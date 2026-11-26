// 桌面上的那只手：她（房间内核）怎么知道「他刚戳了我 / 把我拎起来 / 扔了出去」。
//
// 为什么必须自己做：桌宠（dsh-pet 0.3.8）的点击是**渲染进程里本地播一条 events.clicks
// 动画**，服务端完全无痕 —— `/state` 里没有点击计数、`/anim` 不会被写，除了「手里有占用锁
// 时上报一次 force release」之外一条记录都没有。不听鼠标，她永远只能在下一轮聊天里
// 假装知道「你刚才戳我」—— 而这正是本项目最不能容忍的「说了没做的事」。
//
// 分工：
//   · `desk-click.ps1`（常驻 PowerShell + WH_MOUSE_LL）：只报告「左键在 (x,y) 按下/松开」。
//   · 这个文件：判命中（她此刻的身体矩形）、把一次按下+松开的轨迹分成
//     戳 / 按住 / 拖走 / 扔出去、再把连着好几下合并成**一次打扰**。
//   · `serve.mjs`：把「一次打扰」翻成处境里的一行 recent（第一人称，桥接只收「我」开头的）。
//
// 三条硬约束：
//   1. **不在她身上就不算**。判命中用插件自己定义的那块 HIT_BOX（640×360 里的
//      200,50–440,335）—— 不是整个窗口。窗口有一大圈是气泡和透明边距，点在那儿
//      不能算「戳她」，否则他点一下桌面她就莫名其妙说「你干嘛戳我」。
//   2. **不猜位置**。中心点每 pollMs 从 `/pose` 读一次（客户端每帧上报，走到一半也准）。
//      读不到、或者上一次读到的已经太旧，这期间的点击一律不算 —— 宁可不认。
//   3. **错误不外溢**。桌宠没开、powershell 起不来、钩子装不上：全部降级成
//      {ok:false,error}，房间该干嘛干嘛。钩子是「多知道一点」，不是依赖。

import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'desk-click.ps1');

// 插件的可点区域（runtime/electron-helper/shared-core.js 的 HIT_BOX）。
// 抄过来而不是「整个窗口」：窗口外扩了 0.5×size 的余量，点那里是桌面，不是她。
export const HIT_BOX = Object.freeze({ x0: 200, y0: 50, x1: 440, y1: 335, w: 640, h: 360 });

export const TOUCH_DEFAULTS = Object.freeze({
  enabled: true,
  size: 462,            // 她的显示宽度（CSS px）= 桌宠配置 pets[].size
  slack: 0.06,          // 命中框外扩（按框宽比例）：补「400ms 采样间隔里她挪的那一小步」
  tapMaxMs: 420,        // 按下到松开在这个时间内、且几乎没动 = 戳一下
  holdMs: 650,          // 超过这个时长还按着 = 按住不放
  dragPx: 18,           // 位移超过这么多（CSS px）= 被拎起来拖
  throwSpeed: 900,      // 拖完松手的速度（CSS px/s）超过这个 = 被扔出去
  mergeMs: 3000,        // 两次打扰间这么久以内、同类 → 合并成一次（「连着戳了 5 下」）
  senseTtlMs: 45_000,   // 出门时的话题：多久之内还算「刚才」
  pollMs: 400,          // 多久读一次她此刻的位置
  history: 12,
  // 被戳时她嘴上回一句（走桌宠头顶那个气泡）。
  // 单戳不回：桌宠自己已经在播「点击回应」动画了，再叠一句话反而吵。
  // 只有「连戳到 minTaps」「按住」「拖」「扔」才开口 —— 那才是他真在跟她闹。
  react: Object.freeze({
    enabled: true,
    cooldownMs: 9000,
    minTaps: 3,
    lines: Object.freeze({
      tap: Object.freeze(['干嘛呀～', '戳我做什么', '痒……', '别戳了别戳了', '再戳我要生气了']),
      hold: Object.freeze(['按着我干嘛', '手拿开啦']),
      drag: Object.freeze(['哎——放我下来', '拎哪儿去呀']),
      throw: Object.freeze(['你把我扔哪儿去！', '哇——'])
    })
  })
});

/** 一处配置来源：model.petLink.touch 缺字段逐项退回默认，写漏不整段失效。 */
export function touchConf(model = {}) {
  const raw = model?.petLink?.touch && typeof model.petLink.touch === 'object' ? model.petLink.touch : {};
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const ratio = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n < 1 ? n : fallback;
  };
  return {
    enabled: raw.enabled !== false,
    size: num(raw.size, TOUCH_DEFAULTS.size),
    slack: ratio(raw.slack, TOUCH_DEFAULTS.slack),
    tapMaxMs: num(raw.tapMaxMs, TOUCH_DEFAULTS.tapMaxMs),
    holdMs: num(raw.holdMs, TOUCH_DEFAULTS.holdMs),
    dragPx: num(raw.dragPx, TOUCH_DEFAULTS.dragPx),
    throwSpeed: num(raw.throwSpeed, TOUCH_DEFAULTS.throwSpeed),
    mergeMs: num(raw.mergeMs, TOUCH_DEFAULTS.mergeMs),
    senseTtlMs: num(raw.senseTtlMs, TOUCH_DEFAULTS.senseTtlMs),
    pollMs: Math.max(120, Math.round(num(raw.pollMs, TOUCH_DEFAULTS.pollMs))),
    history: Math.round(num(raw.history, TOUCH_DEFAULTS.history)),
    react: reactConf(raw.react)
  };
}

/** 「被戳时回一句」的配置：写漏就退回默认池子，池子空了就等于关掉。 */
function reactConf(raw) {
  const base = TOUCH_DEFAULTS.react;
  const r = raw && typeof raw === 'object' ? raw : {};
  const list = (v, fallback) => {
    const arr = Array.isArray(v)
      ? v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
      : [];
    return arr.length ? arr : [...fallback];
  };
  const lines = r.lines && typeof r.lines === 'object' ? r.lines : {};
  return {
    enabled: r.enabled !== false,
    cooldownMs: Math.max(1000, Math.round(Number(r.cooldownMs) > 0 ? Number(r.cooldownMs) : base.cooldownMs)),
    minTaps: Math.max(1, Math.round(Number(r.minTaps) > 0 ? Number(r.minTaps) : base.minTaps)),
    lines: {
      tap: list(lines.tap, base.lines.tap),
      hold: list(lines.hold, base.lines.hold),
      drag: list(lines.drag, base.lines.drag),
      throw: list(lines.throw, base.lines.throw)
    }
  };
}

/**
 * 她此刻在屏幕上的**可点矩形**（物理像素）。
 *
 * 坐标系（2026-11-21 实机校准，125% 缩放）：钩子给的是**物理像素**；`/pose` 给的是
 * **所有屏并集的归一化比例**（客户端算的，与 `/position` 同一口径）。所以：
 *   中心物理 = 并集原点 + 比例 × 并集物理尺寸
 *   她的宽度 = size(CSS px) × dpi/96
 * 视频是 640×360 的比例，实际高度 = 宽 × 9/16 —— HIT_BOX 的 y 就是按 360 归一化的。
 *
 * @param {object} o { cx, cy, size, scale, slack }
 * @returns {null|{left,top,right,bottom,w,h}}
 */
export function bodyBox({ cx, cy, size, scale = 1, slack = 0 } = {}) {
  const ncx = Number(cx);
  const ncy = Number(cy);
  const w = Number(size) * Number(scale);
  if (!Number.isFinite(ncx) || !Number.isFinite(ncy) || !Number.isFinite(w) || w <= 0) return null;
  const h = (w * 9) / 16;
  // pose 是 sprite 的中心：左右各半个宽、上下各半个高。
  const x0 = ncx - w / 2;
  const y0 = ncy - h / 2;
  const left = x0 + (HIT_BOX.x0 / HIT_BOX.w) * w;
  const right = x0 + (HIT_BOX.x1 / HIT_BOX.w) * w;
  const top = y0 + (HIT_BOX.y0 / HIT_BOX.h) * h;
  const bottom = y0 + (HIT_BOX.y1 / HIT_BOX.h) * h;
  const padX = (right - left) * Math.max(0, Number(slack) || 0);
  const padY = (bottom - top) * Math.max(0, Number(slack) || 0);
  return {
    left: left - padX,
    top: top - padY,
    right: right + padX,
    bottom: bottom + padY,
    w: right - left + padX * 2,
    h: bottom - top + padY * 2
  };
}

/** 这个点在不在这块框里。框为 null（不知道她在哪）→ 一律不算。 */
export function hitTest(box, x, y) {
  if (!box) return false;
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
  return nx >= box.left && nx <= box.right && ny >= box.top && ny <= box.bottom;
}

/**
 * 一次按下+松开是什么动作。
 *
 * 只看三件事：按了多久、挪了多远、松手时的速度。**不看动画**——动画是桌宠自己的反应，
 * 我们判的是「他的手做了什么」，两者不是一回事（她该知道他戳了她，而不是知道他播了哪条）。
 *
 * 距离与速度都用**物理像素**比（阈值本身是 CSS px，进来时按 scale 换算），
 * 这样 125% 缩放和 100% 缩放的机器手感一致。
 */
export function classifyTouch({ down, up, conf = TOUCH_DEFAULTS, scale = 1 } = {}) {
  if (!down || !up) return null;
  const ms = Math.max(0, Number(up.t) - Number(down.t));
  const dx = Number(up.x) - Number(down.x);
  const dy = Number(up.y) - Number(down.y);
  const distPx = Math.hypot(dx, dy);              // 物理像素
  const draggedPx = distPx / (Number(scale) || 1); // 折成 CSS px，与阈值同口径
  const speed = ms > 0 ? draggedPx / (ms / 1000) : 0;
  let kind = 'tap';
  if (draggedPx >= conf.dragPx) kind = speed >= conf.throwSpeed ? 'throw' : 'drag';
  else if (ms >= conf.holdMs) kind = 'hold';
  return { kind, ms, draggedPx: Math.round(draggedPx), speed: Math.round(speed) };
}

/**
 * 「一次打扰」的账本：把连着好几下点击合并成一句她读得懂的话。
 *
 * 为什么要合并：她戳三下，等于弹三次反应动画；处境的 recent 行只有 4 个位置，
 * 一次点击一行会把她真正该知道的事（画完了、书看到哪）挤掉。所以这里按 mergeMs 合并，
 * 连续戳算「连着戳了 N 下」，换动作（戳完又被拎起来）就覆盖 —— 她只需要知道最近这一件。
 *
 * 文案必须是**第一人称且以「我」开头**：桥接的 recent 行只收 `startsWith('我')`，
 * 写成「他刚才戳了你」会被整条丢掉（这是老规矩，见 she-room-prompt.js）。
 */
export function createTouchLog(conf = TOUCH_DEFAULTS) {
  const items = [];
  const cap = Math.max(1, conf.history || TOUCH_DEFAULTS.history);

  return {
    /** 记一次命中（classifyTouch 的结果 + at/where）。返回合并后的那一条。 */
    push(ev, now = Date.now()) {
      if (!ev || !ev.kind) return null;
      const last = items[items.length - 1];
      const sameKind = last && last.kind === ev.kind;
      const close = last && now - last.at <= (conf.mergeMs || TOUCH_DEFAULTS.mergeMs);
      if (sameKind && close) {
        last.count += 1;
        last.at = now;
        last.durMs += Math.max(0, Number(ev.ms) || 0);
        last.where = ev.where || last.where;
        last.lastMs = Math.max(0, Number(ev.ms) || 0);
        return last;
      }
      const item = {
        kind: ev.kind,
        at: now,
        count: 1,
        durMs: Math.max(0, Number(ev.ms) || 0),
        lastMs: Math.max(0, Number(ev.ms) || 0),
        draggedPx: Math.max(0, Number(ev.draggedPx) || 0),
        where: ev.where || null
      };
      items.push(item);
      while (items.length > cap) items.shift();
      return item;
    },
    /** 最近一次打扰（不管过没过期）。 */
    last() {
      return items[items.length - 1] || null;
    },
    /** 还在「刚才」窗口里的那一次（senses 用）。 */
    fresh(now = Date.now()) {
      const last = items[items.length - 1];
      if (!last) return null;
      return now - last.at <= (conf.senseTtlMs || TOUCH_DEFAULTS.senseTtlMs) ? last : null;
    },
    /** 处境里那一行。没有、或过期 → 空串（一个字都不编）。 */
    line(now = Date.now()) {
      const it = this.fresh(now);
      if (!it) return '';
      const n = Math.max(1, it.count);
      if (it.kind === 'tap') return n > 1 ? `我刚才被他连着戳了 ${n} 下` : '我刚才被他戳了一下';
      if (it.kind === 'hold') {
        const sec = Math.max(1, Math.round((it.durMs || it.lastMs || 0) / 1000));
        return `我刚才被他按住不放，按了 ${sec} 秒`;
      }
      if (it.kind === 'drag') return '我刚才被他拎起来拖到了别的地方';
      if (it.kind === 'throw') return '我刚才被他抓起来扔了出去';
      return '';
    },
    view(now = Date.now()) {
      return {
        last: items[items.length - 1] || null,
        fresh: Boolean(this.fresh(now)),
        line: this.line(now),
        count: items.length
      };
    },
    clear() {
      items.length = 0;
    }
  };
}

/**
 * 这一次打扰，她要不要立刻回一句、回哪句。
 *
 * 三档门槛，缺一不可：动作到了（单戳不算）、冷却过了、池子还有话。
 * 单独戳一下不说话，是因为桌宠自己已经在播「点击回应」动画 —— 屏幕上已经有反应了，
 * 再叠一句「干嘛呀」就成了两个东西同时回应他。连戳到 minTaps 才是他真在闹她。
 *
 * 返回 null = 这次不回（调用方什么都不做，别补一个默认句）。
 */
export function touchReply(item, react = TOUCH_DEFAULTS.react, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const lastAt = Number(opts.lastAt) || 0;
  const rand = typeof opts.rand === 'function' ? opts.rand : Math.random;
  const lastText = typeof opts.lastText === 'string' ? opts.lastText : '';
  if (!item || !react || react.enabled === false) return null;
  if (item.kind === 'tap' && item.count < react.minTaps) return null;
  if (now - lastAt < react.cooldownMs) return null;
  const pool = Array.isArray(react.lines?.[item.kind]) ? react.lines[item.kind] : [];
  if (!pool.length) return null;
  // 别连着说同一句：池子里有两句以上时，先把上次那句排除。
  const usable = pool.length > 1 ? pool.filter((x) => x !== lastText) : pool;
  const pick = usable[Math.floor(rand() * usable.length) % usable.length] || usable[0];
  return pick || null;
}

/**
 * 建一个「点击感知」。
 *
 * @param {object} opts
 * @param {object}   [opts.conf]        touchConf() 的结果
 * @param {Function} opts.readBox       async () => { nx, ny, size } | null
 *                                      她此刻在并集里的归一化中心 + 显示宽度（CSS px）。
 *                                      读不到返回 null —— 那这一段时间的点击一律不算。
 * @param {Function} [opts.onTouch]     命中一次时回调（已经是 classify 过的 {kind,ms,...}）
 * @param {Function} [opts.log]         (level, msg) => void
 * @param {Function} [opts.spawnImpl]   测试用：替换 child_process.spawn
 * @param {string}   [opts.scriptPath]  desk-click.ps1 的路径
 */
export function createClickSense(opts = {}) {
  const conf = { ...TOUCH_DEFAULTS, ...(opts.conf || {}) };
  const readBox = typeof opts.readBox === 'function' ? opts.readBox : async () => null;
  const onTouch = typeof opts.onTouch === 'function' ? opts.onTouch : () => {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : nodeSpawn;
  const script = opts.scriptPath || SCRIPT;

  let child = null;
  let screen = null;          // { vw, vh, vx, vy, scale } —— 单位已统一到物理像素
  let hookReady = false;
  let box = null;             // 最近一次读到的她 { nx, ny, size }
  let boxAt = 0;              // 那次读到的时间
  let press = null;           // 正在按着的那一下 { t, x, y, box }
  let pollTimer = null;
  let lastError = '';
  let startedAt = 0;
  let clicks = 0;
  let hits = 0;
  let lastLine = '';

  const staleMs = () => conf.pollMs * 3;

  /** 读一次她的位置（失败就把 box 置空：不知道在哪 = 不算命中）。 */
  async function refreshBox() {
    try {
      const b = await readBox();
      const nx = Number(b?.nx);
      const ny = Number(b?.ny);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) { box = null; return; }
      box = { nx, ny, size: Number(b?.size) > 0 ? Number(b.size) : conf.size };
      boxAt = Date.now();
    } catch {
      box = null;
    }
  }

  /** 她此刻的可点矩形（物理像素）。位置太旧 / 还没 ready → null。 */
  function boxNow(now = Date.now()) {
    if (!hookReady || !screen || !box) return null;
    if (now - boxAt > staleMs()) return null;
    const cx = screen.vx + box.nx * screen.vw;
    const cy = screen.vy + box.ny * screen.vh;
    return bodyBox({ cx, cy, size: box.size, scale: screen.scale, slack: conf.slack });
  }

  function handleReady(ev) {
    const dpiScale = (Number(ev.dpi) || 96) / 96;
    // aware=true 时 GetSystemMetrics 已经是物理像素；false 时给的是逻辑，要乘回去。
    // 钩子回调本身**永远**是物理像素（实测：不 aware 时它也是），所以全部统一到物理。
    const k = ev.aware === true ? 1 : dpiScale;
    const vw = Number(ev.vw) * k;
    const vh = Number(ev.vh) * k;
    const vx = Number(ev.vx) * k;
    const vy = Number(ev.vy) * k;
    if (!(vw > 0 && vh > 0)) { lastError = 'bad-screen'; return; }
    screen = { vw, vh, vx, vy, scale: dpiScale };
    hookReady = true;
    lastError = '';
    log('info', `she: 点击感知就绪（屏幕 ${Math.round(vw)}×${Math.round(vh)} 物理，scale ${dpiScale.toFixed(2)}）`);
  }

  function handleDown(ev) {
    if (!hookReady) return;
    // 按下那一刻就快照她的位置：拖拽/抛掷时松开的位置已经不是她原来的地方了，
    // 用 up 时的框判命中会把「从她身上抓起来扔出去」判成「没点中」。
    press = { t: Number(ev.t) || Date.now(), x: Number(ev.x), y: Number(ev.y), box: boxNow() };
  }

  function handleUp(ev) {
    if (!press) return;
    const down = press;
    press = null;
    if (!down.box) return;                 // 按下时不知道她在哪 → 不算
    const up = { t: Number(ev.t) || Date.now(), x: Number(ev.x), y: Number(ev.y) };
    clicks += 1;
    // 两端都判一次：快速拖出去松手时，up 的点已经不在框里，但 down 在 —— 那就是「拖走」。
    const hit = hitTest(down.box, down.x, down.y) || hitTest(down.box, up.x, up.y);
    if (!hit) return;
    const c = classifyTouch({ down, up, conf, scale: screen?.scale || 1 });
    if (!c) return;
    hits += 1;
    lastLine = `/api/pet/touch ${c.kind} ${c.ms}ms ${c.draggedPx}px`;
    try { onTouch({ ...c, at: up.t }); } catch (e) { log('warn', `she: 点击回调出错 ${e?.message || e}`); }
  }

  function handleLine(line) {
    const text = String(line || '').trim();
    if (!text) return;
    let ev;
    try { ev = JSON.parse(text); } catch { return; }
    if (!ev || typeof ev !== 'object') return;
    if (ev.k === 'ready') handleReady(ev);
    else if (ev.k === 'down') handleDown(ev);
    else if (ev.k === 'up') handleUp(ev);
    else if (ev.k === 'error') { lastError = String(ev.why || 'hook-error'); log('warn', `she: 点击钩子报错 ${lastError}`); }
    // alive / selftest-* 只用于排障，不参与逻辑。
  }

  function start() {
    if (child) return { ok: true, already: true };
    if (!conf.enabled) return { ok: false, error: 'disabled' };
    let ps;
    try {
      ps = spawnImpl('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      lastError = 'spawn-failed: ' + String(e?.message || e);
      return { ok: false, error: lastError };
    }
    child = ps;
    startedAt = Date.now();
    hookReady = false;
    screen = null;
    lastError = '';
    ps.stdout?.setEncoding?.('utf8');
    let buf = '';
    ps.stdout?.on?.('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });
    ps.stderr?.setEncoding?.('utf8');
    let errBuf = '';
    ps.stderr?.on?.('data', (c) => { errBuf = (errBuf + c).slice(-800); });
    ps.on?.('exit', (code) => {
      if (child === ps) child = null;
      hookReady = false;
      screen = null;
      if (code !== 0 && code !== null) {
        lastError = 'hook-exited(' + code + ')' + (errBuf ? ': ' + errBuf.slice(-200) : '');
        log('warn', `she: 点击钩子退出 ${lastError}`);
      }
    });
    ps.on?.('error', (e) => {
      if (child === ps) child = null;
      hookReady = false;
      lastError = 'hook-spawn: ' + String(e?.message || e);
    });

    void refreshBox();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => { void refreshBox(); }, conf.pollMs);
    pollTimer.unref?.();
    return { ok: true };
  }

  function stop() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    const ps = child;
    child = null;
    hookReady = false;
    screen = null;
    box = null;
    press = null;
    if (ps) {
      try { ps.stdin?.end?.(); } catch { /* 已关 */ }
      try { ps.kill?.(); } catch { /* 已死 */ }
    }
    return { ok: true };
  }

  return {
    conf,
    start,
    stop,
    /** 只给测试/诊断：把一行原始输出塞进来（不用真起 powershell）。 */
    feed: handleLine,
    /** 强制读一次位置（切换载体之后马上要用）。 */
    refresh: refreshBox,
    status(now = Date.now()) {
      return {
        enabled: conf.enabled,
        running: Boolean(child),
        hook: hookReady,
        screen: screen ? { w: Math.round(screen.vw), h: Math.round(screen.vh), scale: screen.scale } : null,
        box: boxNow(now),
        center: box ? { nx: box.nx, ny: box.ny } : null,
        clickCount: clicks,
        hitCount: hits,
        lastLine: lastLine || '',
        startedAt: startedAt || null,
        lastError: lastError || null,
        conf: {
          size: conf.size, slack: conf.slack, tapMaxMs: conf.tapMaxMs,
          holdMs: conf.holdMs, dragPx: conf.dragPx, mergeMs: conf.mergeMs, pollMs: conf.pollMs
        }
      };
    }
  };
}
