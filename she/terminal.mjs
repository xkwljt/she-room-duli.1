// P3 末端功能：动作稳定之后才发生的事。
//
// 边界（和 P2 一样重要，别写回驱动层）：
//   · 不驱动动作、不改播放、不生成意图。只把「她做过 / 亲眼看见过」的东西
//     变成第一人称感知，喂回 QQ 那个意识；再留一份本地经历日志。
//   · 任何外部服务没起 / 超时 / 读不到，一律降级为「没有」，**绝不编造**
//     （不编天气、不编书名、不编刷到的视频、不编画出来的图）。
//   · 人工开关按能力分开，默认保守：天气 / 抖音眼睛开；小说 / 出画 / 回写 QQ 记忆关。
//   · 措辞只在房间侧写一份（第一人称），桥接 formatRoomV2 按 tag 白名单拼装。
//
// 纯函数全部导出，可脱离服务单测；IO 一律经 deps 注入。

import fs from 'node:fs';
import { expandHome } from './paths.mjs';
import path from 'node:path';
import zlib from 'node:zlib';
import { appendLine } from './log.mjs';

const asText = (v) => (typeof v === 'string' ? v.trim() : '');
const finite = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

// open-meteo 的 WMO weather_code → 中文。和 qq-bridge/src/window-view.js:23 保持同一套说法。
export const WEATHER_CODES = Object.freeze({
  0: '晴', 1: '晴间少云', 2: '多云', 3: '阴',
  45: '有雾', 48: '雾凇',
  51: '毛毛雨', 53: '细雨', 55: '密毛雨', 56: '冻毛毛雨', 57: '冻雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '强冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '强阵雨', 82: '暴阵雨', 85: '阵雪', 86: '强阵雪',
  95: '雷雨', 96: '雷雨伴冰雹', 99: '强雷雨伴冰雹'
});

/** 把 open-meteo 的 current 翻成一句中文短句（不带句号，供「看见…」续接）。取不到就空。 */
export function describeWeather(current = {}) {
  if (!current || typeof current !== 'object') return '';
  const code = Number(current.weather_code);
  const bits = [];
  if (Number.isFinite(code)) bits.push(WEATHER_CODES[code] || '天色说不清');
  // 保留一位小数：-9.6℃ 比「-10℃」更像她真看了一眼温度计，
  // 也和桥接 window-view.js 那套说法对齐（同一个接口出来的数别两处取整不一）。
  const temp = Number(current.temperature_2m);
  if (Number.isFinite(temp)) bits.push('气温 ' + (Math.round(temp * 10) / 10) + '℃');
  const wind = Number(current.wind_speed_10m);
  if (Number.isFinite(wind)) {
    bits.push(wind < 3 ? '风几乎不动' : wind < 12 ? '有一点风' : wind < 25 ? '风不小' : wind < 40 ? '风很大' : '风大到站不稳');
  }
  if (current.is_day !== undefined) bits.push(Number(current.is_day) ? '天还亮着' : '天已经黑了');
  return bits.join('，');
}

/** 天气请求 URL。城市配置只来自 model.weather，改地址就改那四行。 */
export function weatherUrl(conf = {}) {
  const base = asText(conf.endpoint) || 'https://api.open-meteo.com/v1/forecast';
  const q = new URLSearchParams({
    latitude: String(finite(conf.lat, 45.8038)),
    longitude: String(finite(conf.lon, 126.535)),
    current: 'temperature_2m,weather_code,precipitation,wind_speed_10m,cloud_cover,is_day',
    timezone: asText(conf.timezone) || 'Asia/Shanghai'
  });
  return base + '?' + q.toString();
}

/**
 * 正文起点：跳过封面、版权页、作者序和目录，别让她第一句念「版权归某文化所有」。
 *
 * 判断依据不是关键词，而是**标题的疏密**：
 * 目录里的「第一章/第二章…」一行一条，相邻只差十几字；正文的章节之间至少隔几百字。
 * 所以「第一个和上一条拉开距离的标题」就是正文第一场。
 * 书里没有章节标题、或只有一两条（没有目录）时，返回第一个标题的位置；
 * 连标题都没有就返回 0，老老实实从第一个字读起。
 */
export function findBodyStart(text, opts = {}) {
  const body = String(text ?? '');
  if (!body) return 0;
  const scan = Math.min(body.length, Math.floor(finite(opts.scanChars, 40_000)));
  const head = body.slice(0, scan);
  const re = /^[ \t\u3000]*(?:第[零一二三四五六七八九十百千两0-9]{1,6}[章回节卷部篇]|楔子|序章|引子|尾声|Chapter\s+[0-9IVXLC]+)/gm;
  const hits = [];
  let m;
  while ((m = re.exec(head))) hits.push(m.index);
  if (!hits.length) return 0;
  const tight = Math.max(50, Math.floor(finite(opts.tocGap, 400)));
  // 只有开头就挨着好几条标题，才认为前面是目录；否则第一个标题本身就是正文。
  if (hits.length >= 2 && hits[1] - hits[0] <= tight) {
    for (let i = 1; i < hits.length; i++) {
      if (hits[i] - hits[i - 1] > tight) return hits[i - 1];
    }
    // 所有标题都挨着（超短章节的书，分不出目录）：宁可从头一章读起，也别跳过正文。
    return hits[0];
  }
  return hits[0];
}

/**
 * 小说分段器：从 cursor 起取一小段原文，优先在句末 / 段落边界断。
 * 绝不一次塞整章；返回 {chunk, next, done}。
 */
export function splitChunk(text, cursor = 0, conf = {}) {
  const body = String(text ?? '');
  const start = Math.max(0, Math.min(body.length, Math.floor(finite(cursor))));
  if (start >= body.length) return { chunk: '', next: start, done: true };
  const want = Math.max(20, Math.floor(finite(conf.chunkChars, 160)));
  const hard = Math.max(want, Math.floor(finite(conf.chunkMaxChars, 220)));
  const tail = body.slice(start, start + hard);
  let cut = -1;
  const re = /[。！？!?；;…\n]/g;
  let m;
  while ((m = re.exec(tail))) {
    const at = m.index + 1;
    if (at >= Math.floor(want * 0.6) && at <= hard) cut = at;   // 取靠后的句末，别切太碎
  }
  if (cut < 0) cut = Math.min(tail.length, want);
  const chunk = tail.slice(0, cut).replace(/^\s+/, '');
  return { chunk, next: start + cut, done: start + cut >= body.length };
}

/**
 * 书名清洗：去掉扩展名和下载站塞进括号里的站名。
 * 她开口是「我刚才在《X》里翻到一段」，X 里带着 z-library 就太出戏了。
 */
export function cleanBookTitle(name, max = 40) {
  const raw = asText(name);
  let s = raw.replace(/\.(txt|md|text)$/i, '');
  s = s.replace(/[（(][^（）()]*?(?:library|1lib|z-lib|www\.|https?:|\.(?:sk|com|net|org)\b|下载|电子书)[^（）()]*[）)]/gi, '');
  s = s.replace(/([）)])\s*[（(]\s*\d{1,2}\s*[）)]/g, '$1');   // 浏览器下载留的副本编号 (1)
  s = s.replace(/\s*[-—_·]\s*(?:www\.|https?:|m\.)\S+$/i, '');  // 书名 - www.xxx.com
  s = s.replace(/[（(]\s*[）)]/g, '');
  s = s.replace(/\s+/g, ' ').replace(/\s*([（()）])\s*/g, '$1').trim();
  return (s.slice(0, max).trim() || raw.replace(/\.(txt|md)$/i, ''));
}

/** 抖音标题清理：去话题、去平台标注，别把一串广告词塞给她。 */
export function cleanTitle(raw, max = 60) {
  return asText(raw)
    .replace(/#[^\s#]{1,24}/g, '')
    .replace(/展开.*$/, '')
    .replace(/疑似使用了.*$/, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[，,、。.\s]+|[，,、。.\s]+$/g, '')
    .slice(0, max)
    .trim();
}

/**
 * 把一条抖音观察翻成**第一人称、当下**的感知。
 * 只认「刚才」（默认 10 分钟内）的观察；过期的、缺标题的一律不注入 —— 不能把事后日报当眼前。
 */
export function firstPersonDouyin(obs, opts = {}) {
  const now = finite(opts.now, Date.now());
  const within = finite(opts.windowMs, 600_000);
  const at = Number(obs?.observedAt);
  if (!Number.isFinite(at) || now - at < 0 || now - at > within) return '';
  const title = cleanTitle(obs?.title, finite(opts.maxTitle, 60));
  if (!title) return '';
  const author = asText(obs?.author);
  // P4：把「亲眼看见」补成当下的一帧 —— 视频多长、我才看到第几秒。
  // 这些都在插件记下的观察里，读不到就不说，绝不替她猜画面内容。
  const duration = Number(obs?.playback?.duration);
  const playAt = Number(obs?.playback?.time);
  let detail = '';
  if (Number.isFinite(duration) && duration > 0) {
    const total = duration >= 60
      ? Math.floor(duration / 60) + ' 分 ' + Math.round(duration % 60) + ' 秒'
      : Math.round(duration) + ' 秒';
    detail = '，是个 ' + total + '的视频';
    if (Number.isFinite(playAt) && playAt >= 0) detail += '，我才看到第 ' + Math.round(playAt) + ' 秒';
  }
  return `我刚才在书桌刷到「${title}」` + (author ? `（@${author}）` : '') + detail;
}

/** 第一人称的读书感知。原文直接给她看，不摘要、不调知识库。 */
export function firstPersonReading(chunk, book = '') {
  // 原文里的换行是排版，进处境文本会变成一堆空行；压成单行再念。
  const body = asText(chunk).replace(/\s*\n\s*/g, ' ').replace(/[ \t\u3000]{2,}/g, ' ').trim();
  if (!body) return '';
  return (book ? `我刚才在${book}里翻到一段，` : '我刚才翻到一段，') + '写的是「' + body + '」';
}

/**
 * 读书笔记：从这一段**原文**里挑一句留作长期记忆。
 * 不做摘要、不改写、不生成 —— 只是选一句，所以「我记下了一句」永远是真的。
 * 优先挑带逗号、长度适中的句子（台词/描写），否则取第一句截断。
 */
export function readingNote(chunk, max = 70) {
  const body = asText(chunk).replace(/\s+/g, ' ').trim();
  if (!body) return '';
  const sentences = body.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean);
  const pool = sentences.length ? sentences : [body];
  let best = '';
  let bestScore = -1;
  for (const s of pool) {
    const cut = s.length > max ? s.slice(0, max) : s;
    const score = (cut.includes('，') || cut.includes('“') || cut.includes('「') ? 2 : 0)
      + (cut.length >= 12 && cut.length <= max ? 2 : 0)
      + Math.min(cut.length, 40) / 100;
    if (score > bestScore) { bestScore = score; best = cut; }
  }
  return best ? '我记下了一句：「' + best.replace(/[。！？!?]+$/, '') + '」' : '';
}

/** EPUB 里的 XHTML 压回纯文本：只留字和段落，标签/脚本/实体全清掉。 */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<\?xml[^>]*>/gi, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<hr\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|section|article)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/&hellip;|&#8230;/gi, '…')
    .replace(/&ldquo;|&rdquo;|&#8220;|&#8221;|&quot;/gi, '"')
    .replace(/&lsquo;|&rsquo;|&#8216;|&#8217;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      try { return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''; } catch { return ''; }
    })
    .replace(/[ \t\u3000]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 最小 EPUB(=ZIP) 正文提取：只用 Node 内置 zlib，不装依赖、不联网。
 * 先按 OPF 的 spine 排章节，排不出来就按 XHTML 文件名排序；
 * 每个条目按 central directory 的 method 0/8 解出来，读不动就跳过。
 * 返回纯文本，由导入口落成 books/ 里的 .txt —— 读取链路一行都不用改。
 */
export function epubToText(buf, opts = {}) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const maxChars = finite(opts.maxChars, 4_000_000);
  if (data.length < 22) return '';
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 66_000); i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return '';
  const count = data.readUInt16LE(eocd + 10);
  let off = data.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count && off + 46 <= data.length; i += 1) {
    if (data.readUInt32LE(off) !== 0x02014b50) break;
    const method = data.readUInt16LE(off + 10);
    const csize = data.readUInt32LE(off + 20);
    const nlen = data.readUInt16LE(off + 28);
    const elen = data.readUInt16LE(off + 30);
    const clen = data.readUInt16LE(off + 32);
    const lho = data.readUInt32LE(off + 42);
    const name = data.subarray(off + 46, off + 46 + nlen).toString('utf8');
    entries.push({ name, method, csize, lho });
    off += 46 + nlen + elen + clen;
  }
  const read = (e) => {
    if (e.lho + 30 > data.length || data.readUInt32LE(e.lho) !== 0x04034b50) return '';
    const nlen = data.readUInt16LE(e.lho + 26);
    const elen = data.readUInt16LE(e.lho + 28);
    const start = e.lho + 30 + nlen + elen;
    if (start + e.csize > data.length) return '';
    const raw = data.subarray(start, start + e.csize);
    try {
      if (e.method === 0) return raw.toString('utf8');
      if (e.method === 8) return zlib.inflateRawSync(raw).toString('utf8');
    } catch { /* 坏条目跳过，别让一本坏书拖垮整架 */ }
    return '';
  };
  const opf = entries.find((e) => /\.opf$/i.test(e.name));
  const ordered = [];
  if (opf) {
    const xml = read(opf);
    const base = opf.name.replace(/[^/]*$/, '');
    const ids = new Map();
    for (const m of xml.matchAll(/<item\b[^>]*>/gi)) {
      const id = /\bid\s*=\s*["']([^"']+)/i.exec(m[0])?.[1];
      const href = /\bhref\s*=\s*["']([^"']+)/i.exec(m[0])?.[1];
      if (!id || !href) continue;
      let clean = href;
      try { clean = decodeURIComponent(href); } catch { /* 原样 */ }
      ids.set(id, base + clean);
    }
    for (const m of xml.matchAll(/<itemref\b[^>]*\bidref\s*=\s*["']([^"']+)/gi)) {
      const hit = ids.get(m[1]);
      if (hit) ordered.push(hit);
    }
  }
  if (!ordered.length) {
    ordered.push(...entries.filter((e) => /\.(x?html?|htm)$/i.test(e.name)).map((e) => e.name).sort());
  }
  const byName = new Map(entries.map((e) => [e.name, e]));
  const parts = [];
  let chars = 0;
  for (const name of ordered) {
    const e = byName.get(name) || byName.get(name.replace(/^\.\//, ''));
    if (!e) continue;
    const text = htmlToText(read(e));
    if (!text) continue;
    parts.push(text);
    chars += text.length;
    if (chars >= maxChars) break;
  }
  return parts.join('\n\n').slice(0, maxChars);
}

/** ComfyUI 最简文生图 API workflow。UI 格式的 default_workflow.json 不能直接用。 */
export function comfyWorkflow(prompt, opts = {}) {
  const ckpt = asText(opts.checkpoint) || 'NoobAI-XL-v1.1.safetensors';
  const size = Math.max(64, Math.floor(finite(opts.size, 512)));
  const seed = Math.floor(finite(opts.seed, Math.random() * 1e9));
  const steps = Math.max(1, Math.floor(finite(opts.steps, 20)));
  // 负面词可传：她在 768 下最容易把「一个主体」画成 2×2 拼贴，负面词要拦这个。
  const negative = asText(opts.negative) || 'worst quality, low quality, blurry';
  return {
    '3': { class_type: 'KSampler', inputs: {
      seed, steps, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
      model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0]
    } },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: size, height: size, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: asText(prompt) || 'a small simple doodle, soft colors', clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'she-room', images: ['8', 0] } }
  };
}

/** 本地经历日志的一行。文本统一标 [房间]，以后回写 QQ 记忆不会和别的东西混。 */
export function journalEntry(event = {}) {
  return JSON.stringify({
    at: finite(event.at, Date.now()),
    kind: asText(event.kind) || 'note',
    state: asText(event.state),
    text: asText(event.text).slice(0, 500)
  });
}

const DEFAULT_ENABLED = Object.freeze({
  weather: true, douyin: true, reading: false, drawing: false, memory: false
});

export class TerminalFunctions {
  constructor(model = {}, deps = {}) {
    this.model = model || {};
    this.conf = this.model.terminal || {};
    this.root = deps.root || process.cwd();
    this.now = deps.now || (() => Date.now());
    this.log = deps.log || (() => {});

    // IO 全可替换，单测零网络零磁盘。
    this.exists = deps.exists || ((p) => fs.existsSync(p));
    this.listDir = deps.listDir || ((p) => fs.readdirSync(p));
    this.readText = deps.readText || ((p) => fs.readFileSync(p, 'utf8'));
    this.writeText = deps.writeText || ((p, s) => fs.writeFileSync(p, s, 'utf8'));
    // P5：默认写日记也走轮转（单测仍可用 deps.appendText 完全接管，零磁盘）。
    this.appendText = deps.appendText || ((p, s) => appendLine(p, s));
    this.fetchJson = deps.fetchJson || (async (url, opt = {}) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(finite(opt.timeoutMs, 6000)) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
    this.postJson = deps.postJson || (async () => ({ ok: false, error: '未接回写通道' }));

    const saved = this.conf.enabled || {};
    // 小说沿用 model.reading.enabled（它同时决定能力清单里有没有「看书」），避免两个开关漂移。
    this.enabled = { ...DEFAULT_ENABLED, ...saved, reading: this.model.reading?.enabled === true };
    this.state = 'idle';
    this.room = null;
    this.last = { weather: null, douyin: null, reading: null, drawing: null };
    this.flags = { weather: 0, douyin: 0, reading: 0, drawing: 0, memory: 0, deskLeft: 0 };
    this.pending = { weather: false, drawing: false, memory: false };
    this.seenVideo = new Set();
    this.weatherText = '';
    this.weatherAt = 0;
    this.book = null;
    this.bookCursor = 0;
    this.bookIndex = null;
    this.lastError = null;
  }

  isEnabled(key) { return this.enabled[key] === true; }

  setEnabled(key, on) {
    if (!(key in this.enabled)) return this.status();
    this.enabled[key] = Boolean(on);
    // 小说开关同时写回 model.reading.enabled，能力清单与投喂永远一致。
    if (key === 'reading') this.model.reading = { ...(this.model.reading || {}), enabled: Boolean(on) };
    this.log(`[末端] ${key} ${this.enabled[key] ? '开' : '关'}`);
    return this.status();
  }

  status(now = this.now()) {
    return {
      enabled: { ...this.enabled },
      state: this.state,
      weather: this.weatherText || null,
      weatherAt: this.weatherAt || null,
      book: this.book ? { name: this.book.name, cursor: this.bookCursor, total: this.book.text.length } : null,
      // 书架那一路的完整状态：开关 / 几本书 / 读到哪儿 / 上次投喂时间。
      // 页面与验收脚本都看这一份，别再从文件反推。
      // title/titles 是洗掉盗版站名后的书名，直接给处境和换书下拉用。
      reading: (() => {
        const shelf = this.books();
        const prog = this.progress();
        return {
          enabled: this.enabled.reading === true,
          books: shelf.length,
          titles: shelf.map((b) => ({ name: b.name, title: cleanBookTitle(b.name), chars: b.chars })),
          title: prog?.book ? cleanBookTitle(prog.book) : '',
          progress: prog,
          lastAt: this.last.reading?.at || null,
          recallMs: finite(this.model.reading?.recallMs, 7_200_000)
        };
      })(),
      lastDouyin: this.last.douyin?.text || null,
      lastReading: this.last.reading ? { at: this.last.reading.at } : null,
      lastDrawing: this.last.drawing || null,
      lastError: this.lastError,
      memoryPushes: this.flags.memory
    };
  }

  _file(name) { return path.resolve(this.root, name); }
  _readJson(file, fallback = null) {
    try { return JSON.parse(this.readText(this._file(file))); } catch { return fallback; }
  }

  _journal(kind, text, now) {
    if (!text) return;
    try {
      this.appendText(this._file(asText(this.conf.journalFile) || 'room-journal.jsonl'),
        journalEntry({ at: now, kind, state: this.state, text }) + '\n');
    } catch (error) { this.lastError = '日志写不了：' + String(error?.message || error); }
  }

  /** 页面每 2 秒上报一次；只有状态真的变了才触发末端功能。 */
  onRoom(snap, now = this.now()) {
    const next = asText(snap?.state) || 'idle';
    const prev = this.state;
    this.room = snap || null;
    if (prev === next) return { changed: false, state: next };
    this.state = next;

    if (prev === 'desk') this.flags.deskLeft = now;
    if (next === 'window') this.flags.weather = 0;        // 到窗边才去读真实天气
    if (next === 'desk') this.flags.douyin = 0;           // 坐下才开始看屏幕
    if (next === 'read') this.flags.reading = 0;          // 到书架才翻开书
    if (next === 'draw') this.flags.drawing = 0;          // 到画板才起一张

    this._journal('state', `从${prev}到了${next}`, now);
    return { changed: true, from: prev, to: next };
  }

  /**
   * 窗外的实况。
   *
   * 2026-11-21 改：以前只有 state==='window' 才返回，于是「v2 房间在线」时
   * 桥接那条老的 windowWeatherLine 被跳过、房间这边又是空 —— 她在床上被问
   * 「窗外什么样」时手里一份真数据都没有，只能照背景图那张夜景编（用户听到的
   * 「天黑透了、窗外全是星星」就是这么来的）。
   *
   * 现在拆成两件事：天气本身是**城市实况**（走到哪儿都成立，10 分钟一刷）；
   * 而「你正站在窗边看着」是另一码事，用 sawIt 标出来，措辞在 awareness 里分开写。
   * 这样她既不会瞎编，也不会冒充「我刚走过去看了」——她没走过去就说没走过去。
   */
  observation() {
    if (!this.isEnabled('weather') || !this.weatherText) return '';
    return this.weatherText;
  }

  /** 同一份实况，带上「是不是站在窗边亲眼看的」和新鲜度。没拉到数据就 null，绝不补一个。 */
  weatherLive(now = this.now()) {
    if (!this.isEnabled('weather') || !this.weatherText) return null;
    return {
      text: this.weatherText,
      at: this.weatherAt || null,
      ageMs: this.weatherAt ? Math.max(0, now - this.weatherAt) : null,
      sawIt: this.state === 'window'
    };
  }

  /** 给 buildAwareness 的第一人称近期感知（tag: recent）。最多 2 条、都带时限。 */
  senses(now = this.now()) {
    const out = [];
    const r = this.last.reading;
    // 书和刷抖音不一样：读到的句子在她离开书架之后还得能提（「我刚看到一句…」），
    // 所以时限走 reading.recallMs（默认 2 小时），不是 5 分钟。措辞仍是第一人称，
    // 桥接的 recent 行只收「我」开头的句子。
    if (this.isEnabled('reading') && r && now - r.at < finite(this.model.reading?.recallMs, 7_200_000)) out.push(r.text);
    const d = this.last.douyin;
    const atDesk = this.state === 'desk' || (this.flags.deskLeft && now - this.flags.deskLeft < 120_000);
    if (this.isEnabled('douyin') && d && atDesk && now - d.at < 10 * 60_000) out.push(d.text);
    const g = this.last.drawing;
    if (this.isEnabled('drawing') && g?.ok && now - g.at < 10 * 60_000) {
      out.push('我刚才在画板上画了一张小图' + (g.file ? `（${g.file}）` : ''));
    }
    return out.slice(0, 2);
  }

  /** 心跳：各能力各自节流，全部失败静默，绝不影响播放。 */
  tick(now = this.now()) {
    const c = this.conf;
    // 天气不再只在窗边拉：外面什么天是客观事实，她躺在床上也该知道。
    // 走到窗边那次由 onRoom 把 flags.weather 清零 → 立刻拉一份最新的（"刚看了一眼"）。
    if (this.isEnabled('weather') &&
        !this.pending.weather && now - this.weatherAt > finite(c.weather?.cacheMs, 600_000)) {
      this._pullWeather(now);
    }
    if (this.isEnabled('douyin') && this.state === 'desk' &&
        now - this.flags.douyin > finite(c.douyin?.pollMs, 15_000)) {
      this.flags.douyin = now;
      this._pullDouyin(now);
    }
    if (this.isEnabled('reading') && this.state === 'read' &&
        now - this.flags.reading > finite(this.model.reading?.intervalMs, 90_000)) {
      this.flags.reading = now;
      this._readNext(now);
    }
    if (this.isEnabled('drawing') && this.state === 'draw' && !this.flags.drawing) {
      this.flags.drawing = now;
      this._draw(now);
    }
  }

  // ── 天气 ──────────────────────────────────────────────────────────
  async _pullWeather(now) {
    this.pending.weather = true;
    const cfg = { ...(this.model.weather || {}), ...(this.conf.weather || {}) };
    try {
      const data = await this.fetchJson(weatherUrl(cfg), { timeoutMs: finite(cfg.timeoutMs, 6000) });
      const text = describeWeather(data?.current);
      if (text) {
        // 只有在窗边拉到的这一份才算"我看见了"，才写进日志和长期记忆；
        // 平时后台刷新的只更新实况，不制造"我刚去过窗边"的假记忆。
        const sawIt = this.state === 'window';
        this.weatherText = text;
        this.weatherAt = now;
        if (sawIt) {
          this._journal('weather', '我走到窗边，看见' + text, now);
          this._pushMemory('我走到窗边，看见' + text, now);
        }
        this.log(`[末端] 天气：${text}${sawIt ? '（在窗边）' : '（实况刷新）'}`);
      }
    } catch (error) {
      this.lastError = '天气取不到：' + String(error?.message || error);   // 不编造，observation 留空
    } finally { this.pending.weather = false; }
  }

  // ── 抖音：只读插件自己记下的观察，用第一人称送回同一会话 ────────────
  _pullDouyin(now) {
    const file = expandHome(asText(this.conf.douyin?.personaState));
    if (!file || !this.exists(file)) return;
    let data;
    try { data = JSON.parse(this.readText(file)); } catch { return; }
    const list = Array.isArray(data?.observations) ? data.observations : [];
    for (let i = list.length - 1; i >= 0 && i >= list.length - 8; i -= 1) {
      const obs = list[i];
      const id = asText(obs?.videoId) || asText(obs?.id);
      if (!id || this.seenVideo.has(id)) continue;
      const text = firstPersonDouyin(obs, {
        now, windowMs: finite(this.conf.douyin?.recentMs, 600_000), maxTitle: 60
      });
      if (!text) continue;
      this.seenVideo.add(id);
      if (this.seenVideo.size > 60) this.seenVideo.delete(this.seenVideo.values().next().value);
      this.last.douyin = { at: now, text, videoId: id };
      this._journal('douyin', text, now);
      this._pushMemory(text, now, 'douyin');
      this.log(`[末端] 抖音：${text}`);
      return;
    }
  }

  // ── 小说：一小段一小段喂原文，进度写 reading.json ────────────────────
  _bookDir() { return this._file(asText(this.model.reading?.booksDir) || 'books'); }
  _bookFormats() {
    return (this.model.reading?.formats || ['txt', 'md'])
      .map((x) => '.' + String(x).replace(/^\./, '').toLowerCase());
  }

  /** 书架上所有书的名字（只看目录，不读文件）。排序稳定，她才不会每段跳到另一本。 */
  _bookNames() {
    const dir = this._bookDir();
    if (!this.exists(dir)) return [];
    const formats = this._bookFormats();
    let names = [];
    try { names = this.listDir(dir); } catch { return []; }
    return names.filter((n) => formats.some((f) => n.toLowerCase().endsWith(f))).sort();
  }

  /** 读一本书并切到正文起点。封面/版权/目录不进她的眼睛。 */
  _bodyText(name) {
    let raw;
    try { raw = this.readText(path.join(this._bookDir(), name)); } catch { return ''; }
    if (!raw) return '';
    const start = findBodyStart(raw);
    return start > 0 ? raw.slice(start) : raw;
  }

  /**
   * 书架上有哪些书、各多少字。
   * 字数按**正文**算（和 progress 的百分比同口径）。
   * 2.6MB 的书每读一次都是真 IO，而 /api/status 会被页面反复轮询 —— 用
   * 「文件名 + 大小 + 修改时间」做签名缓存，文件一变签名就变，自动重算。
   */
  books() {
    const names = this._bookNames();
    if (!names.length) { this.bookIndex = null; return []; }
    const dir = this._bookDir();
    const sig = names.map((n) => {
      try { const st = fs.statSync(path.join(dir, n)); return `${n}:${st.size}:${st.mtimeMs}`; }
      catch { return `${n}:0`; }
    }).join('|');
    if (this.bookIndex?.sig === sig) return this.bookIndex.list;
    // 架上的书变了（新增/删除/同名替换），别拿旧内容接着读。首次建索引时不清，省一次重读。
    if (this.bookIndex) this.book = null;
    const list = names.map((name) => ({ name, chars: this._bodyText(name).length }));
    this.bookIndex = { sig, list };
    return list;
  }

  /** 当前读的是哪本、读到哪儿。书架空着就 null（她照样能把看书动作走完）。 */
  progress() {
    const saved = this._readJson(asText(this.model.reading?.progressFile) || 'reading.json', null);
    const books = this.books();
    if (!books.length) return null;
    // 和 _loadBook 同口径：记着的那本不在了，就当没读过，从架上第一本开头算。
    let pick = asText(saved?.book);
    const carried = Boolean(pick) && books.some((b) => b.name === pick);
    if (!carried) pick = books[0].name;
    const total = books.find((b) => b.name === pick)?.chars ?? 0;
    const cursor = carried ? Math.max(0, Math.floor(finite(saved?.cursor))) : 0;
    return {
      book: pick,
      cursor,
      total,
      percent: total > 0 ? Math.min(100, Math.round((Math.min(cursor, total) / total) * 100)) : 0,
      updatedAt: carried ? (Number(saved?.updatedAt) || null) : null,
      done: carried && saved?.done === true
    };
  }

  /**
   * 往书架放一本书。只收 model.reading.formats 里的纯文本。
   * 名字里的路径分隔符一律打平（挡住 ../ 写到 books/ 外面），写完清缓存，
   * 下一段就从这本开始 —— 换书不用重启服务。
   */
  importBook(name, text) {
    const formats = this._bookFormats();
    const base = asText(name)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/^\.+/, '')
      .trim()
      .slice(0, 80);
    if (!base) return { ok: false, error: '书名不能为空' };
    if (!formats.includes(path.extname(base).toLowerCase())) {
      return { ok: false, error: '只收 ' + formats.join(' / ') + ' 纯文本' };
    }
    const body = String(text ?? '');
    if (body.trim().length < 20) return { ok: false, error: '内容太短（至少 20 个字）' };
    const dir = this._bookDir();
    try {
      if (!this.exists(dir)) fs.mkdirSync(dir, { recursive: true });
      this.writeText(path.join(dir, base), body);
    } catch (error) {
      return { ok: false, error: '写不进 books/：' + String(error?.message || error) };
    }
    this.book = null;
    this.bookCursor = 0;
    this.lastError = null;
    this.log(`[末端] 书架新增：${base}（${body.length} 字）`);
    return { ok: true, name: base, chars: body.length };
  }

  /**
   * 今天换一本：只认书架上真实存在的文件名。进度归零并立刻落盘，
   * 旧书那段感知也清掉 —— 不然她会拿《红楼梦》的段落说成刚从新书里翻到的。
   */
  switchBook(name, now = this.now()) {
    const pick = asText(name);
    const names = this._bookNames();
    if (!pick || !names.includes(pick)) return { ok: false, error: '书架上没有这本' };
    const text = this._bodyText(pick);
    if (!text) return { ok: false, error: '这本读不出字来' };
    this.book = null;
    this.bookCursor = 0;
    this.last.reading = null;
    this.lastError = null;
    this.flags.reading = 0;          // 下一拍立刻读这本的第一段，不用再等 90 秒
    this._saveProgress(pick, 0, now, false);
    this.log(`[末端] 换书：${cleanBookTitle(pick)}，从头读`);
    return { ok: true, name: pick, title: cleanBookTitle(pick), chars: text.length };
  }

  _loadBook() {
    const dir = this._bookDir();
    // 缓存可能过期：同名 txt 被替换过，或者文件被删了。一次 statSync 就能判。
    let replaced = false;
    if (this.book) {
      try {
        const st = fs.statSync(path.join(dir, this.book.name));
        if (st.mtimeMs === this.book.mtimeMs && st.size === this.book.size) return this.book;
        replaced = true;   // 同名但内容换了 —— 旧进度对不上新书，从开头读
      } catch { /* 文件不在了，往下重新选一本 */ }
      this.book = null;
    }
    const names = this._bookNames();
    if (!names.length) return null;
    const saved = this._readJson(asText(this.model.reading?.progressFile) || 'reading.json', {});
    // 上次读的那本被删掉时退回书架上第一本 —— 不能因为一本书没了就整架不读。
    // 换书同理：进度是跟着书走的，别的书的 cursor 套到新书上会直接从中间开始。
    let pick = asText(saved?.book);
    let cursor = Math.max(0, Math.floor(finite(saved?.cursor)));
    if (!pick || !names.includes(pick)) { pick = names[0]; cursor = 0; }
    if (replaced) cursor = 0;
    const text = this._bodyText(pick);
    if (!text) return null;
    let stamp = { mtimeMs: 0, size: 0 };
    try { const st = fs.statSync(path.join(dir, pick)); stamp = { mtimeMs: st.mtimeMs, size: st.size }; } catch { /* 刚被删了 */ }
    this.book = { name: pick, text, ...stamp };
    this.bookCursor = Math.min(cursor, text.length);
    return this.book;
  }

  _saveProgress(name, cursor, now, done) {
    try {
      this.writeText(this._file(asText(this.model.reading?.progressFile) || 'reading.json'),
        JSON.stringify({ book: name, cursor, updatedAt: now, done: done === true }, null, 2));
      return true;
    } catch (error) {
      this.lastError = '进度写不了：' + String(error?.message || error);
      return false;
    }
  }

  _readNext(now) {
    const book = this._loadBook();
    if (!book) return;                    // 没放书就什么都不喂，也不编
    const r = splitChunk(book.text, this.bookCursor, this.model.reading || {});
    if (!r.chunk) {
      // 读完了：进度归零并落盘。只改内存的话，重启后又从末尾空读一轮才回到开头。
      this.bookCursor = 0;
      this._saveProgress(book.name, 0, now, false);
      return;
    }
    this.bookCursor = r.next;
    const text = firstPersonReading(r.chunk, cleanBookTitle(book.name));
    this.last.reading = { at: now, text };
    this._saveProgress(book.name, this.bookCursor, now, r.done);
    this._journal('reading', text, now);
    // 长期记忆只留一句挑出来的原文，不把整段 160~220 字截一刀塞进去。
    this._pushMemory(readingNote(r.chunk) || text, now, 'reading');
    this.log(`[末端] 小说：${book.name} ${this.bookCursor}/${book.text.length}`);
  }

  // ── 出画：ComfyUI 没起就留空白画板，动作照常播完 ────────────────────
  async _draw(now) {
    this.pending.drawing = true;
    const cfg = { ...(this.model.draw || {}), ...(this.conf.drawing || {}) };
    const base = asText(cfg.endpoint) || 'http://127.0.0.1:8188';
    this.last.drawing = { at: now, ok: false, reason: '还没出图' };
    try {
      const posted = await this.postJson(base + '/prompt',
        { prompt: comfyWorkflow('', cfg) }, { timeoutMs: finite(cfg.timeoutMs, 60_000) });
      const id = asText(posted?.prompt_id || posted?.id);
      if (!id) throw new Error('没拿到 prompt_id');
      this.last.drawing = { at: now, ok: true, promptId: id, file: null };
      this._journal('drawing', '我在画板上起了一张小图', now);
      this.log(`[末端] 出画：已提交 ${id}`);
    } catch (error) {
      // 8188 没起是常态。降级为空白画板，不打断动作、不编造「画了什么」。
      this.last.drawing = { at: now, ok: false, reason: '出画服务没起或超时' };
      this.lastError = '出画：' + String(error?.message || error);
      this._journal('drawing', '我在画板前坐了一会儿，纸还是空的', now);
      this.log(`[末端] 出画降级：${this.lastError}`);
    } finally { this.pending.drawing = false; }
  }

  // ── 经历回流：默认只写本地日志；开关打开才往 QQ 记忆库写 ─────────────
  // kind 用来按来源筛：用户只要求「读到的内容聊天时能提」，所以 model 里把
  // memory.kinds 配成 ['reading'] 就只回流读书，刷抖音那些不进长期记忆。
  _pushMemory(text, now, kind = 'note') {
    if (!this.isEnabled('memory') || !text) return;
    const cfg = this.conf.memory || {};
    const kinds = Array.isArray(cfg.kinds) ? cfg.kinds.map((k) => asText(k)).filter(Boolean) : null;
    if (kinds && !kinds.includes(kind)) return;
    // 从未推过（flags.memory===0）时不该被节流挡住，否则第一条经历永远发不出去。
    if (this.pending.memory ||
        (this.flags.memory && now - this.flags.memory < finite(cfg.minIntervalMs, 1_800_000))) return;
    this.pending.memory = true;
    this.flags.memory = now;
    Promise.resolve()
      .then(() => this.postJson(
        (asText(cfg.bridge) || 'http://127.0.0.1:3100') + (asText(cfg.path) || '/api/memory'),
        {
          text: '[房间] ' + asText(text).slice(0, finite(cfg.maxChars, 200)),
          kind: 'normal', tags: ['房间']
        }))
      .then(() => this.log('[末端] 经历已回流 QQ 记忆'))
      .catch((error) => { this.lastError = '记忆回流失败：' + String(error?.message || error); })
      .finally(() => { this.pending.memory = false; });
  }
}
