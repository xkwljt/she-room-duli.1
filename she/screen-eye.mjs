// 她「瞄一眼他的屏幕」。
//
// 为什么需要：她能听见他打字，能知道他发来的话，但不知道他此刻在干什么。
// 一个人坐在旁边，是会瞟一眼屏幕的 —— 看见满屏代码、看见一张视频的缩略图、
// 看见一个游戏的血条。这一层就是那一眼。
//
// 做三件事，都不伪造：
//   1. 截一张屏（ffmpeg gdigrab），落到 .eye/shot.jpg。她和他都看得到同一张图。
//   2. 数一数桌面上摊着什么窗口（tasklist 的「窗口标题」列）。
//      系统进程（dwm/svchost/nvcontainer…）一律扔掉，只留人开的东西。
//   3. 可选：把图丢给本机 WD14 打标，拿到「界面/文字/网页/游戏」这类粗标签。
//
// 边界（和 image-sense 同一条纪律）：
//   · 只陈述数到的东西。认不出来就说认不出来，绝不从标题猜剧情。
//   · 窗口标题是他在写什么、看什么的最强信号；打标只做粗分，不单独下结论。
//   · 只在她主动「瞄一眼」时抓，不常驻录屏。抓多了要限流（conf.maxPerMin）。
//
// 纯逻辑 + 注入式 IO，可直接单测。

export const SCREEN_EYE_DEFAULTS = Object.freeze({
  enabled: true,
  dir: '.eye',                 // 截图落这里（相对项目根）
  width: 960,                  // 缩到这个宽再看，够了；再大是浪费
  quality: 6,                  // ffmpeg -q:v
  captureTimeoutMs: 12_000,
  windowsTimeoutMs: 8_000,
  tag: true,                   // 要不要打标（要 ComfyUI 在线才有）
  tagTimeoutMs: 20_000,
  comfy: 'http://127.0.0.1:8188',
  tagModel: 'wd-v1-4-moat-tagger-v2',
  tagThreshold: 0.4,
  maxPerMin: 6,                // 一分钟最多瞄几眼（防手滑写死循环）
  appLimit: 6                  // 一句话里最多提几个窗口
});

/** 一眼要花的时间不一样：截屏 1s、打标十几秒。分两档，别让「看一眼」卡住整个回合。 */
export function screenEyeConf(model = {}) {
  const raw = model?.eye && typeof model.eye === 'object' ? model.eye : {};
  const num = (v, f) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : f);
  return {
    enabled: raw.enabled !== false,
    dir: typeof raw.dir === 'string' && raw.dir.trim() ? raw.dir.trim() : SCREEN_EYE_DEFAULTS.dir,
    width: Math.round(num(raw.width, SCREEN_EYE_DEFAULTS.width)),
    quality: Math.round(num(raw.quality, SCREEN_EYE_DEFAULTS.quality)),
    captureTimeoutMs: num(raw.captureTimeoutMs, SCREEN_EYE_DEFAULTS.captureTimeoutMs),
    windowsTimeoutMs: num(raw.windowsTimeoutMs, SCREEN_EYE_DEFAULTS.windowsTimeoutMs),
    tag: raw.tag !== false,
    tagTimeoutMs: num(raw.tagTimeoutMs, SCREEN_EYE_DEFAULTS.tagTimeoutMs),
    comfy: typeof raw.comfy === 'string' && raw.comfy.trim() ? raw.comfy.trim().replace(/\/+$/, '') : SCREEN_EYE_DEFAULTS.comfy,
    tagModel: typeof raw.tagModel === 'string' && raw.tagModel.trim() ? raw.tagModel.trim() : SCREEN_EYE_DEFAULTS.tagModel,
    tagThreshold: Number.isFinite(Number(raw.tagThreshold)) ? Number(raw.tagThreshold) : SCREEN_EYE_DEFAULTS.tagThreshold,
    maxPerMin: Math.round(num(raw.maxPerMin, SCREEN_EYE_DEFAULTS.maxPerMin)),
    appLimit: Math.round(num(raw.appLimit, SCREEN_EYE_DEFAULTS.appLimit))
  };
}

/**
 * 这些进程的「窗口标题」是系统内部窗口，不是他在用的东西。
 * 一律不带 .exe —— 两条通道给的名字不一样（tasklist 带后缀，Get-Process 不带），
 * 在 rankWindows 里统一规范化后再比，免得同一张表要写两遍。
 */
const SYSTEM_WINDOWS = new Set([
  'dwm', 'svchost', 'taskhostw', 'shellhost', 'sihost',
  'nvcontainer', 'nvdisplay.container', 'atieclxx', 'amdfendrsr',
  'crossdeviceservice', 'crossdeviceresume', 'senaryaudioapp',
  'sv_websvr', 'registry', 'system', 'system idle process', 'csrss',
  'winlogon', 'fontdrvhost', 'ctfmon', 'runtimebroker',
  'searchhost', 'startmenuexperiencehost', 'textinputhost', 'textinputhost',
  'applicationframehost', 'widgetservice', 'lockapp'
]);

/** 一次取完「进程名|窗口标题」的那条 PowerShell。0.8s，中文不乱码。 */
const PS_WINDOWS = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; '
  + 'Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.ProcessName + "|" + $_.MainWindowTitle }';

/** 不像人写的标题：GUID、.NET 广播窗、显卡覆盖层、她自己的守护窗口。 */
const JUNK_TITLE = [
  /^\{[0-9a-f-]{20,}\}$/i,
  /BroadcastEventWindow/i,
  /Notification Window/i,
  /^NvSvc$|^UxdService$|^SmartDC$|^Quick Settings$|^MyApp$/i,
  /^(暂缺|N\/A|Program Manager)$/i,
  /NVIDIA GeForce Overlay|Nahimic|Windows 输入体验/i,
  // 她自己的后台窗口：这些开着不代表他在干什么
  /不要关闭|请勿关闭/
];

/**
 * 把一堆 {name,title} 收拾成「他在用的窗口」：扔系统窗、扔垃圾标题、去重、按信息量排。
 * 两条取数通道（tasklist CSV / PowerShell 管道）最后都走这里，规则只有一份。
 */
function rankWindows(rows, { limit = 6, isSystem = (n) => SYSTEM_WINDOWS.has(n.toLowerCase().replace(/\.exe$/, '')) } = {}) {
  const picked = [];
  const seen = new Set();
  for (const row of rows) {
    const name = String(row?.name ?? '').trim();
    const title = String(row?.title ?? '').trim();
    if (!name || !title) continue;
    if (isSystem(name)) continue;
    if (JUNK_TITLE.some((re) => re.test(title))) continue;
    if (title.length < 2) continue;
    const key = name.toLowerCase() + '|' + title;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push({ name, title });
  }
  picked.sort((a, b) => b.title.length - a.title.length);
  return picked.slice(0, limit);
}

/**
 * tasklist 的原始输出 → 他在用的窗口列表。
 * 返回 [{ name, title }]，按「标题信息量」粗排在前面（长的更可能是有内容的窗口）。
 * 纯函数：喂字符串，出数组，好测。
 */
export function parseAppWindows(text, opts = {}) {
  const rows = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    // CSV：逗号分隔、字段可能带引号、标题里可能有逗号
    const cells = [];
    let cur = '';
    let inQuote = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuote && line[i + 1] === '"') { cur += '"'; i++; } else inQuote = !inQuote;
      } else if (ch === ',' && !inQuote) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    if (cells.length < 9) continue;
    rows.push({ name: cells[0], title: cells[8] });
  }
  return rankWindows(rows, opts);
}

/**
 * PowerShell 那一路的输出（`进程名|窗口标题` 每行一条）→ 同一个结构。
 *
 * 为什么不用 tasklist：中文 Windows 上 `tasklist /v` 实测要 **30 秒**（它逐个进程
 * 去问窗口信息），比截屏还慢一个数量级；`Get-Process` 直接读进程对象，0.8 秒。
 * 不带 /v 的 tasklist 快（0.5 秒）但根本没有标题列 —— 拿不到「他在干什么」。
 */
export function parsePsWindows(text, opts = {}) {
  const rows = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cut = line.indexOf('|');
    if (cut <= 0) continue;
    rows.push({ name: line.slice(0, cut), title: line.slice(cut + 1) });
  }
  return rankWindows(rows, opts);
}

/**
 * 把「窗口 + 标签」翻成她的第一人称一句话。
 *
 * 只做陈述：谁开着、屏幕上是不是一堆文字/界面。不写「他在赶项目」这种推断。
 * 什么都没数到就返回空串 —— 让她那边的逻辑走「没看清」的分支，别硬编。
 */
/** 窗口列表 → 能说出口的几个名字（去重、截断、剔掉没信息量的）。 */
export function windowNames(apps = [], appLimit = 3) {
  const names = [];
  for (const app of apps.slice(0, appLimit)) {
    // 「WorkBuddy - 排查画面不动问题」→ 只留前半截；没有分隔符又太长就按词截
    const head = String(app.title || '').split(/\s+[-—–]\s+/)[0].trim();
    let label = head;
    if (head.length > 20) {
      const cut = head.slice(0, 20);
      label = (cut.replace(/\s+\S*$/, '') || cut).trim() + '…';
    }
    if (label && !names.includes(label)) names.push(label);
  }
  return names;
}

export function composeLook({ apps = [], tags = [], appLimit = 3 } = {}) {
  const names = windowNames(apps, appLimit);
  const parts = [];
  if (names.length === 1) parts.push(`他屏幕上开着「${names[0]}」`);
  else if (names.length > 1) parts.push(`他屏幕上开着 ${names.slice(0, 3).map((n) => `「${n}」`).join('、')}`);
  else parts.push('他屏幕上的窗口我一个也认不出来');

  const has = (t) => tags.includes(t);
  if (has('user_interface') && has('english_text')) parts.push('画面上大半是界面和字');
  else if (has('user_interface')) parts.push('画面上主要是界面');
  else if (has('english_text')) parts.push('屏幕上铺着一片字');

  return parts.join('，') + '。';
}

/**
 * 建一只「眼睛」。
 *
 * @param {object} opts
 * @param {object}   [opts.conf]        screenEyeConf()
 * @param {string}   [opts.root]        项目根（截图落 root/dir）
 * @param {Function} [opts.execFile]    (cmd, args, opts) => Promise<string>，默认 child_process
 * @param {Function} [opts.fetchImpl]   fetch
 * @param {Function} [opts.now]         () => ms
 * @param {Function} [opts.log]         (level, msg) => void
 * @param {Function} [opts.fsImpl]      node:fs/promises 兼容
 */
export function createScreenEye(opts = {}) {
  const conf = { ...SCREEN_EYE_DEFAULTS, ...(opts.conf || {}) };
  const root = opts.root || process.cwd();
  const now = opts.now || (() => Date.now());
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const fsImpl = opts.fsImpl || null;
  const execFileImpl = opts.execFile || null;

  const dirAbs = () => (conf.dir.startsWith('/') || /^[A-Za-z]:/.test(conf.dir) ? conf.dir : `${root}/${conf.dir}`);
  const shotPath = () => `${dirAbs()}/shot.jpg`;

  const recent = [];      // 最近几次瞄的时间戳（限流）
  let lastLookAt = 0;
  let lastError = '';
  let lastLine = '';
  // 上一次认出来的窗口名（她自己的处境要用第一人称复述，得留着原件，不能只留那句话）。
  let lastNames = [];

  const ensureDir = async () => {
    const fs = fsImpl || (await import('node:fs/promises'));
    await fs.mkdir(dirAbs(), { recursive: true });
  };

  const run = async (cmd, args, ms) => {
    if (execFileImpl) return execFileImpl(cmd, args, ms);
    const { execFile } = await import('node:child_process');
    return await new Promise((resolve) => {
      execFile(cmd, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer', timeout: ms }, (err, stdout) => {
        resolve(err && !stdout?.length ? '' : Buffer.from(stdout || '').toString('utf8'));
      });
    });
  };

  /** 截一张。成功返回 { path, at }。 */
  async function capture() {
    await ensureDir();
    const out = shotPath();
    const fs = fsImpl || (await import('node:fs/promises'));
    // 先把上一张删掉。
    // 2026-11-20：ffmpeg 偶尔会失败（锁屏 / 独占全屏 / 屏幕刚熄），失败时旧文件还在，
    // 下面 stat 一看有几十 KB 就当「截到了」—— 她看的是一张几十秒前的旧图，
    // 然后照着旧图说自己在哪儿。删掉之后，失败就是失败（capture-empty），绝不拿旧图充数。
    if (typeof fs.rm === 'function') await fs.rm(out, { force: true }).catch(() => {});
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'gdigrab', '-framerate', '1', '-i', 'desktop',
      '-frames:v', '1', '-vf', `scale=${conf.width}:-2`,
      '-q:v', String(conf.quality), '-update', '1', out
    ];
    const started = now();
    await run('ffmpeg', args, conf.captureTimeoutMs);
    const st = await fs.stat(out).catch(() => null);
    if (!st || st.size < 1024) {
      lastError = 'capture-empty';
      return { ok: false, error: lastError };
    }
    // 再认一次时间戳：这张必须是**刚刚**写的（真 fs 才有 mtime；假 fs 跳过这一条）。
    if (Number.isFinite(Number(st.mtimeMs)) && Math.abs(Date.now() - Number(st.mtimeMs)) > 30_000) {
      lastError = 'capture-stale';
      return { ok: false, error: lastError };
    }
    return { ok: true, path: out, bytes: st.size, at: now(), costMs: now() - started };
  }

  /** 数窗口。挑不到就当没看见（不拦后面的事）。 */
  async function apps() {
    const raw = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_WINDOWS], conf.windowsTimeoutMs).catch(() => '');
    if (!raw) return [];
    return parsePsWindows(raw, { limit: conf.appLimit });
  }

  /** 打标。ComfyUI 不在 / 超时 / 报错 → 空数组，绝不抛。 */
  async function tag(file) {
    if (!conf.tag) return [];
    try {
      const fs = fsImpl || (await import('node:fs/promises'));
      const buf = await fs.readFile(file);
      const form = new FormData();
      form.append('overwrite', 'true');
      form.append('image', new Blob([buf], { type: 'image/jpeg' }), 'she-eye.jpg');
      const up = await fetchImpl(conf.comfy + '/upload/image', {
        method: 'POST', body: form, signal: AbortSignal.timeout(conf.tagTimeoutMs)
      });
      if (!up.ok) throw new Error('upload ' + up.status);
      const name = (await up.json())?.name;
      if (!name) throw new Error('no name');
      const wf = {
        '1': { class_type: 'LoadImage', inputs: { image: name } },
        '2': {
          class_type: 'WD14Tagger|pysssss',
          inputs: {
            image: ['1', 0], model: conf.tagModel, threshold: conf.tagThreshold,
            character_threshold: 0.85, replace_underscore: true, trailing_comma: false, exclude_tags: ''
          }
        }
      };
      const pr = await fetchImpl(conf.comfy + '/prompt', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: wf, client_id: 'she-eye' }),
        signal: AbortSignal.timeout(conf.tagTimeoutMs)
      });
      const pid = (await pr.json())?.prompt_id;
      if (!pid) throw new Error('no prompt_id');
      const deadline = now() + conf.tagTimeoutMs;
      while (now() < deadline) {
        await new Promise((r) => setTimeout(r, 700));
        const h = await fetchImpl(conf.comfy + '/history/' + pid, { signal: AbortSignal.timeout(6000) }).then((r) => r.json()).catch(() => null);
        const rec = h?.[pid];
        if (!rec) continue;
        const txt = rec.outputs?.['2']?.tags?.[0] ?? rec.outputs?.['2']?.text?.[0] ?? '';
        return String(txt).split(',').map((s) => s.trim()).filter(Boolean);
      }
      return [];
    } catch (e) {
      log('debug', 'she: 屏幕打标没成 —— ' + String(e?.message || e).slice(0, 120));
      return [];
    }
  }

  return {
    conf,
    /** 只截屏，不打标。快（约 1s），给「先看一眼」用。 */
    async shot() {
      if (!conf.enabled) return { ok: false, error: 'disabled' };
      const c = await capture();
      if (!c.ok) return c;
      lastLookAt = now();
      return { ok: true, path: c.path, at: c.at, costMs: c.costMs };
    },
    /**
     * 完整一眼：截屏 + 窗口 + 标签 + 一句话。
     * withTags=false 时跳过打标（省十几秒），仍然给窗口和一句话。
     */
    async look({ withTags = false } = {}) {
      if (!conf.enabled) return { ok: false, error: 'disabled' };
      // 限流：一分钟最多 maxPerMin 眼
      const cut = now() - 60_000;
      while (recent.length && recent[0] < cut) recent.shift();
      if (recent.length >= conf.maxPerMin) {
        return { ok: false, error: 'too-many-looks', line: lastLine, at: lastLookAt };
      }
      recent.push(now());

      const c = await capture();
      if (!c.ok) return c;
      const [appList, tags] = await Promise.all([
        apps(),
        withTags ? tag(c.path) : Promise.resolve([])
      ]);
      const line = composeLook({ apps: appList, tags, appLimit: 3 });
      lastLookAt = c.at;
      lastLine = line;
      lastNames = windowNames(appList, 3);
      lastError = '';
      return { ok: true, at: c.at, path: c.path, bytes: c.bytes, apps: appList, tags, line, costMs: now() - c.at };
    },
    /** 上一次看见的内容（不重新抓）。 */
    last() {
      return { at: lastLookAt || null, line: lastLine || '', path: lastLookAt ? shotPath() : null, error: lastError || null };
    },
    /**
     * 给「处境快照」用的第一人称一句：她刚才亲眼看见的屏幕。
     *
     * 和 composeLook 那句（第三人称「他屏幕上开着…」，给页面字幕 / 接口看）不是一份：
     * 处境里必须是「你」，否则她会读到「另一个她」。
     * 只看最近 maxAgeMs 内的，太久以前的不算「刚才」；
     * 不描述画面里没有的东西 —— 认不出窗口就直说认不出，不替它编。
     */
    sense(maxAgeMs = 10 * 60_000) {
      if (!lastLookAt) return '';
      const age = now() - lastLookAt;
      if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return '';
      const names = lastNames.slice(0, 3);
      const head = names.length
        ? '你刚才瞄了一眼他的屏幕，开着' + names.map((n) => '「' + n + '」').join('')
        : '你刚才瞄了一眼他的屏幕，可认不出上面开着什么';
      // 只有窗口名是硬的；画面细节没打标就等于没看清，不许顺着标题往下编剧情。
      return head + '（只看清了窗口，画面上具体在做什么你没细看）';
    },
    /** health 用，同步，不发网络。 */
    status() {
      return { enabled: conf.enabled, lastLookAt: lastLookAt || null, lastLine: lastLine || null, lastError: lastError || null };
    }
  };
}
