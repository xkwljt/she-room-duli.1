// 她的房间那扇窗：接真实天气 + 现场把窗画出来。
//
// 设计：
// - 天气来源 open-meteo（免 Key、免费），只取 current 几个字段，任何失败都不抛给调用方。
// - 每轮注入用 windowWeatherLine(cfg)：同步、纯读内存快照，取不到就返回 ''，绝不给回复加延迟。
//   后台由 ensureWindowWeather(cfg) 定时刷新（桥接启动时 + 每 15 分钟）。
// - 她要「看」的时候由 window_look 工具调 renderWindowPng(cfg)：现场按真实天气/昼夜画一张窗。
//   画的是实时天气，不是一张固定贴图——她说「别把窗做成贴纸」。
import zlib from 'node:zlib';

export const WINDOW_DEFAULTS = {
  enabled: true,
  city: '哈尔滨',
  latitude: 45.8038,
  longitude: 126.535,
  timezone: 'Asia/Shanghai',
  cacheTtlMs: 15 * 60 * 1000,
  staleMaxMs: 6 * 60 * 60 * 1000,
  timeoutMs: 4000,
};

// WMO weather code -> 中文 + 渲染类别
const CODES = {
  0: ['晴', 'clear'],
  1: ['晴间少云', 'clear'],
  2: ['多云', 'cloudy'],
  3: ['阴', 'overcast'],
  45: ['有雾', 'fog'],
  48: ['雾凇', 'fog'],
  51: ['毛毛雨', 'rain'],
  53: ['细雨', 'rain'],
  55: ['密毛雨', 'rain'],
  56: ['冻毛毛雨', 'rain'],
  57: ['冻雨', 'rain'],
  61: ['小雨', 'rain'],
  63: ['中雨', 'rain'],
  65: ['大雨', 'rain'],
  66: ['冻雨', 'rain'],
  67: ['强冻雨', 'rain'],
  71: ['小雪', 'snow'],
  73: ['中雪', 'snow'],
  75: ['大雪', 'snow'],
  77: ['雪粒', 'snow'],
  80: ['阵雨', 'rain'],
  81: ['强阵雨', 'rain'],
  82: ['暴雨', 'rain'],
  85: ['阵雪', 'snow'],
  86: ['强阵雪', 'snow'],
  95: ['雷阵雨', 'thunder'],
  96: ['雷暴伴冰雹', 'thunder'],
  99: ['强雷暴伴冰雹', 'thunder'],
};

export function windowSettings(cfg = {}) {
  const raw = cfg?.socialV2?.window && typeof cfg.socialV2.window === 'object' ? cfg.socialV2.window : {};
  const s = { ...WINDOW_DEFAULTS, ...raw };
  // null / '' / 非数字都当没填（Number(null) 是 0，不能直接 Number() 了用）。
  const num = (v, def) => {
    if (v === null || v === undefined || v === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
  };
  return {
    ...s,
    enabled: s.enabled !== false,
    latitude: num(s.latitude, WINDOW_DEFAULTS.latitude),
    longitude: num(s.longitude, WINDOW_DEFAULTS.longitude),
    cacheTtlMs: Math.max(60 * 1000, num(s.cacheTtlMs, WINDOW_DEFAULTS.cacheTtlMs)),
    staleMaxMs: Math.max(0, num(s.staleMaxMs, WINDOW_DEFAULTS.staleMaxMs)),
    timeoutMs: Math.max(1000, num(s.timeoutMs, WINDOW_DEFAULTS.timeoutMs)),
  };
}

export function describeWeather(code) {
  const hit = CODES[Number(code)];
  return hit ? { text: hit[0], kind: hit[1] } : { text: '天色说不清', kind: 'cloudy' };
}

function windText(kmh) {
  const v = Number(kmh);
  if (!Number.isFinite(v)) return '';
  if (v < 3) return '风几乎不动';
  if (v < 12) return '有一点风';
  if (v < 25) return '风不小';
  if (v < 40) return '风很大';
  return '风大到站不稳';
}

let snapshot = null;   // { at, data }
let inflight = null;

function buildSnapshot(settings, json) {
  const cur = json?.current ?? {};
  const code = Number(cur.weather_code);
  const desc = describeWeather(code);
  const temp = Number(cur.temperature_2m);
  const precip = Number(cur.precipitation);
  const cloud = Number(cur.cloud_cover);
  const wind = Number(cur.wind_speed_10m);
  const isDay = Number(cur.is_day) === 1;
  return {
    at: Date.now(),
    city: settings.city,
    weatherCode: code,
    kind: desc.kind,
    description: desc.text,
    temperature: Number.isFinite(temp) ? Math.round(temp * 10) / 10 : null,
    precipitation: Number.isFinite(precip) ? precip : 0,
    cloudCover: Number.isFinite(cloud) ? Math.round(cloud) : null,
    windSpeed: Number.isFinite(wind) ? Math.round(wind * 10) / 10 : null,
    isDay,
    observedAt: String(cur.time ?? ''),
  };
}

/** 拉一次真实天气并缓存。失败返回旧快照（过期太久则 null），永不抛。 */
export async function ensureWindowWeather(cfg = {}, { force = false } = {}) {
  const settings = windowSettings(cfg);
  if (!settings.enabled) return null;
  const fresh = snapshot && Date.now() - snapshot.at < settings.cacheTtlMs;
  if (fresh && !force) return snapshot;
  if (inflight) return inflight;
  const url =
    'https://api.open-meteo.com/v1/forecast?latitude=' + settings.latitude +
    '&longitude=' + settings.longitude +
    '&current=temperature_2m,weather_code,precipitation,wind_speed_10m,cloud_cover,is_day' +
    '&timezone=' + encodeURIComponent(settings.timezone || 'Asia/Shanghai');
  inflight = (async () => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), settings.timeoutMs);
      const res = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      snapshot = buildSnapshot(settings, json);
      return snapshot;
    } catch {
      if (snapshot && Date.now() - snapshot.at < settings.staleMaxMs) return snapshot;
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export function windowSnapshot() {
  return snapshot;
}

/** 每轮注入的那一行。同步、无网络、取不到就空。 */
export function windowWeatherLine(cfg = {}) {
  const settings = windowSettings(cfg);
  if (!settings.enabled) return '';
  if (!snapshot) return '';
  const s = snapshot;
  const bits = [];
  if (s.description) bits.push(s.description);
  if (s.temperature !== null) bits.push('气温 ' + s.temperature + '℃');
  const w = windText(s.windSpeed);
  if (w) bits.push(w);
  bits.push(s.isDay ? '天还亮着' : '天已经黑了');
  return '【窗外】' + settings.city + '此刻' + bits.join('，') +
    '。（这是你那台电脑窗外的真实天气，不是编的；想亲眼看一眼窗外，就调 window_look。）';
}

// ---------- 画窗 ----------

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

export function encodePng(width, height, rgb) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // truecolor RGB
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function makeCanvas(w, h) {
  const buf = Buffer.alloc(w * h * 3, 0);
  const px = (x, y, r, g, b, a = 1) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    if (a >= 1) {
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b;
    } else {
      buf[i] = buf[i] + (r - buf[i]) * a;
      buf[i + 1] = buf[i + 1] + (g - buf[i + 1]) * a;
      buf[i + 2] = buf[i + 2] + (b - buf[i + 2]) * a;
    }
  };
  return { buf, px, w, h };
}

function lerp(a, b, t) { return a + (b - a) * t; }

function vGradient(c, x0, y0, x1, y1, top, bottom) {
  for (let y = y0; y < y1; y++) {
    const t = (y - y0) / Math.max(1, y1 - y0 - 1);
    const r = lerp(top[0], bottom[0], t), g = lerp(top[1], bottom[1], t), b = lerp(top[2], bottom[2], t);
    for (let x = x0; x < x1; x++) c.px(x, y, r, g, b);
  }
}

function disc(c, cx, cy, radius, color, alpha = 1) {
  const r2 = radius * radius;
  for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y++) {
    for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x++) {
      const dx = x - cx, dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 <= r2) c.px(x, y, color[0], color[1], color[2], alpha);
    }
  }
}

function glow(c, cx, cy, radius, color, strength = 1) {
  for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y++) {
    for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x++) {
      const dx = x - cx, dy = y - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d > radius) continue;
      const a = (1 - d / radius) ** 2 * strength;
      c.px(x, y, color[0], color[1], color[2], a);
    }
  }
}

function roundRect(c, x0, y0, x1, y1, r, color) {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const dx = x < x0 + r ? x0 + r - x : x > x1 - r - 1 ? x - (x1 - r - 1) : 0;
      const dy = y < y0 + r ? y0 + r - y : y > y1 - r - 1 ? y - (y1 - r - 1) : 0;
      if (dx * dx + dy * dy <= r * r) c.px(x, y, color[0], color[1], color[2]);
    }
  }
}

function seeded(n) {
  let s = n >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const SKY = {
  clear:    { day: [[70, 140, 220], [176, 213, 240]], night: [[9, 17, 44], [30, 48, 92]] },
  cloudy:   { day: [[120, 145, 175], [196, 208, 222]], night: [[18, 26, 46], [44, 58, 86]] },
  overcast: { day: [[132, 142, 156], [176, 184, 196]], night: [[20, 25, 36], [48, 55, 70]] },
  fog:      { day: [[150, 158, 166], [206, 210, 214]], night: [[36, 42, 52], [70, 78, 90]] },
  rain:     { day: [[118, 132, 150], [172, 184, 198]], night: [[14, 20, 34], [40, 50, 68]] },
  snow:     { day: [[126, 140, 158], [206, 216, 228]], night: [[30, 38, 54], [70, 82, 102]] },
  thunder:  { day: [[92, 100, 116], [136, 146, 162]], night: [[10, 14, 24], [30, 38, 56]] },
};

export function renderWindowPng(cfg = {}, snap = null) {
  const settings = windowSettings(cfg);
  const s = snap || snapshot;
  const W = 480, H = 640;
  const c = makeCanvas(W, H);

  // 房间：蓝色墙 + 暗地板
  vGradient(c, 0, 0, W, 470, [22, 35, 63], [34, 53, 92]);
  vGradient(c, 0, 470, W, H, [16, 26, 48], [9, 15, 30]);

  // 窗洞
  const wx0 = 84, wy0 = 74, wx1 = 396, wy1 = 404;
  const kind = s?.kind || 'cloudy';
  const isDay = s ? s.isDay : (new Date().getHours() >= 7 && new Date().getHours() < 18);
  const pal = SKY[kind] || SKY.cloudy;
  const [top, bottom] = isDay ? pal.day : pal.night;
  vGradient(c, wx0, wy0, wx1, wy1, top, bottom);

  const rnd = seeded(Math.floor((s?.at || Date.now()) / 60000) ^ 0x9e3779b9);

  if (!isDay) {
    for (let i = 0; i < 90; i++) {
      const x = wx0 + Math.floor(rnd() * (wx1 - wx0));
      const y = wy0 + Math.floor(rnd() * (wy1 - wy0) * 0.8);
      const a = 0.25 + rnd() * 0.6;
      c.px(x, y, 235, 240, 255, a);
    }
    glow(c, 330, 140, 46, [220, 228, 255], 0.35);
    disc(c, 330, 140, 16, [236, 240, 250]);
    disc(c, 322, 134, 13, [28, 40, 70], 0.55);
  } else {
    const sunX = 310 + Math.round(rnd() * 30), sunY = 130 + Math.round(rnd() * 30);
    glow(c, sunX, sunY, 70, [255, 244, 200], 0.45);
    disc(c, sunX, sunY, 20, [255, 248, 214]);
  }

  // 云
  const cloudCount = kind === 'clear' ? 1 : kind === 'overcast' || kind === 'rain' || kind === 'thunder' ? 6 : 3;
  for (let i = 0; i < cloudCount; i++) {
    const cx = wx0 + 30 + rnd() * (wx1 - wx0 - 60);
    const cy = wy0 + 30 + rnd() * 140;
    const base = isDay ? [230, 236, 244] : [74, 88, 116];
    for (let k = 0; k < 5; k++) {
      disc(c, cx + (rnd() - 0.5) * 70, cy + (rnd() - 0.5) * 18, 16 + rnd() * 20, base, isDay ? 0.42 : 0.22);
    }
  }

  // 降水
  if (kind === 'rain' || kind === 'thunder') {
    const n = kind === 'thunder' ? 150 : 120;
    for (let i = 0; i < n; i++) {
      const x = wx0 + rnd() * (wx1 - wx0);
      const y = wy0 + rnd() * (wy1 - wy0);
      const len = 8 + rnd() * 16;
      for (let t = 0; t < len; t++) c.px(Math.round(x + t * 0.35), Math.round(y + t), 200, 214, 232, 0.5);
    }
  }
  if (kind === 'snow') {
    for (let i = 0; i < 220; i++) {
      const x = wx0 + rnd() * (wx1 - wx0);
      const y = wy0 + rnd() * (wy1 - wy0);
      c.px(Math.round(x), Math.round(y), 245, 250, 255, 0.75 + rnd() * 0.25);
      if (rnd() > 0.7) c.px(Math.round(x + 1), Math.round(y), 235, 242, 252, 0.6);
    }
  }
  if (kind === 'fog') {
    for (let y = wy0; y < wy1; y++) {
      const a = 0.35 + 0.25 * Math.sin((y - wy0) / 26);
      for (let x = wx0; x < wx1; x++) c.px(x, y, 226, 230, 236, a * 0.35);
    }
  }
  if (kind === 'thunder') {
    let x = wx0 + 160 + rnd() * 90;
    for (let y = wy0 + 40; y < wy0 + 200; y++) {
      x += (rnd() - 0.5) * 14;
      c.px(Math.round(x), y, 255, 252, 220, 0.9);
      c.px(Math.round(x) + 1, y, 255, 250, 210, 0.7);
    }
  }

  // 玻璃反光
  for (let y = wy0; y < wy1; y++) {
    for (let x = wx0; x < wx1; x++) {
      const t = ((x - wx0) + (y - wy0)) / ((wx1 - wx0) + (wy1 - wy0));
      const d = Math.abs(t - 0.46);
      if (d < 0.09) c.px(x, y, 255, 255, 255, 0.05 * (1 - d / 0.09));
    }
  }

  // 窗框 + 十字棂
  const frame = [206, 216, 230];
  for (let y = wy0 - 10; y < wy1 + 10; y++) {
    for (let x = wx0 - 10; x < wx1 + 10; x++) {
      const inside = x >= wx0 && x < wx1 && y >= wy0 && y < wy1;
      if (!inside) c.px(x, y, frame[0], frame[1], frame[2]);
    }
  }
  const midX = Math.round((wx0 + wx1) / 2);
  const midY = Math.round((wy0 + wy1) / 2);
  for (let y = wy0; y < wy1; y++) for (let x = midX - 4; x <= midX + 4; x++) c.px(x, y, frame[0], frame[1], frame[2]);
  for (let x = wx0; x < wx1; x++) for (let y = midY - 4; y <= midY + 4; y++) c.px(x, y, frame[0], frame[1], frame[2]);
  // 窗台
  roundRect(c, wx0 - 22, wy1 + 10, wx1 + 22, wy1 + 26, 4, [188, 200, 218]);

  // 地板上的床（她说的「靠窗铺地上那张」）
  roundRect(c, 150, 470, 430, 560, 18, [44, 70, 118]);
  roundRect(c, 150, 470, 430, 512, 16, [122, 158, 208]);
  roundRect(c, 160, 456, 250, 500, 14, [226, 233, 244]);
  // 被子褶皱
  for (let i = 0; i < 5; i++) {
    const y = 516 + i * 9;
    for (let x = 160; x < 424; x++) c.px(x, y, 98, 132, 184, 0.5);
  }

  // 桌上一盏小灯（暖光）
  for (let y = 388; y < 428; y++) {
    const half = 8 + (y - 388) * 0.42;
    for (let x = Math.round(81 - half); x <= Math.round(81 + half); x++) c.px(x, y, 240, 210, 152, 0.92);
  }
  roundRect(c, 76, 428, 87, 452, 3, [70, 56, 42]);
  roundRect(c, 58, 452, 105, 462, 3, [58, 46, 36]);
  glow(c, 81, 420, 170, [255, 196, 120], 0.42);

  return encodePng(W, H, c.buf);
}

export function windowSummary(cfg = {}, snap = null) {
  const settings = windowSettings(cfg);
  const s = snap || snapshot;
  if (!s) return settings.city + '：还没取到天气（可能没网或接口不通）。';
  const bits = [s.description];
  if (s.temperature !== null) bits.push('气温 ' + s.temperature + '℃');
  if (s.cloudCover !== null) bits.push('云量 ' + s.cloudCover + '%');
  if (s.precipitation) bits.push('降水 ' + s.precipitation + 'mm');
  const w = windText(s.windSpeed);
  if (w) bits.push(w);
  bits.push(s.isDay ? '白天' : '夜里');
  return settings.city + '此刻：' + bits.join('，') + '（观测时刻 ' + (s.observedAt || '未知') + '）';
}