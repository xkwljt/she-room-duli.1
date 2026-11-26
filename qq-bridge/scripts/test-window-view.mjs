// 她的房间那扇窗（src/window-view.js）的离线单测。
// 保证：天气码翻译覆盖主类、任何取数失败都不抛且不阻塞提示词、注入行格式稳定、
// 画出来的确实是 480x640 的 PNG 且不同天气画得不一样、MCP 里真的注册了 window_look。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  WINDOW_DEFAULTS,
  describeWeather,
  encodePng,
  ensureWindowWeather,
  renderWindowPng,
  windowSettings,
  windowSnapshot,
  windowSummary,
  windowWeatherLine,
} from '../src/window-view.js';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const repoRoot = path.resolve(here, '..');

const CFG = { socialV2: { window: { city: '哈尔滨', latitude: 45.8038, longitude: 126.535 } } };

function stubFetch(payload) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => payload,
  });
  return () => { globalThis.fetch = original; };
}

const PAYLOAD = {
  current: {
    time: '2026-10-27T19:15',
    temperature_2m: -1.24,
    weather_code: 61,
    precipitation: 0.4,
    wind_speed_10m: 26.4,
    cloud_cover: 92,
    is_day: 0,
  },
};

test('天气码翻译：晴/雨/雪/雷/未知', () => {
  assert.deepEqual(describeWeather(0), { text: '晴', kind: 'clear' });
  assert.deepEqual(describeWeather(61), { text: '小雨', kind: 'rain' });
  assert.deepEqual(describeWeather(75), { text: '大雪', kind: 'snow' });
  assert.deepEqual(describeWeather(95), { text: '雷阵雨', kind: 'thunder' });
  assert.equal(describeWeather(1234).kind, 'cloudy');
});

test('配置解析：默认哈尔滨、关掉就真的关掉、坏坐标回退', () => {
  const d = windowSettings({});
  assert.equal(d.city, WINDOW_DEFAULTS.city);
  assert.equal(d.enabled, true);
  assert.equal(d.latitude, WINDOW_DEFAULTS.latitude);
  assert.equal(windowSettings({ socialV2: { window: { enabled: false } } }).enabled, false);
  const bad = windowSettings({ socialV2: { window: { latitude: 'abc', longitude: null, cacheTtlMs: 1 } } });
  assert.equal(bad.latitude, WINDOW_DEFAULTS.latitude);
  assert.equal(bad.longitude, WINDOW_DEFAULTS.longitude);
  assert.equal(bad.cacheTtlMs, 60 * 1000, '缓存下限 1 分钟，防止把接口打穿');
});

test('取到天气：数值取整、is_day=0 判夜里、注入行带上城市与看一眼的入口', async () => {
  const restore = stubFetch(PAYLOAD);
  try {
    const snap = await ensureWindowWeather(CFG, { force: true });
    assert.ok(snap, 'stub 下应当拿到快照');
    assert.equal(snap.kind, 'rain');
    assert.equal(snap.temperature, -1.2);
    assert.equal(snap.isDay, false);
    assert.equal(snap.cloudCover, 92);
    assert.equal(windowSnapshot(), snap);
    const line = windowWeatherLine(CFG);
    assert.match(line, /^【窗外】哈尔滨此刻小雨/);
    assert.match(line, /气温 -1.2℃/);
    assert.match(line, /天已经黑了/);
    assert.match(line, /window_look/);
    assert.match(windowSummary(CFG), /降水 0.4mm/);
  } finally { restore(); }
});

test('取数失败：不抛；有过快照就用旧快照；关掉时彻底不出行', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const stale = await ensureWindowWeather(CFG, { force: true });
    assert.ok(stale, '断网时应当沿用旧快照，而不是让她那边空掉');
    assert.equal(windowWeatherLine(CFG).length > 0, true);
  } finally { globalThis.fetch = original; }

  assert.equal(await ensureWindowWeather({ socialV2: { window: { enabled: false } } }, { force: true }), null);
  assert.equal(windowWeatherLine({ socialV2: { window: { enabled: false } } }), '');
});

test('画窗：合法 PNG、480x640，且雨夜和晴昼画出来不一样', () => {
  const cfg = windowSettings(CFG);
  const night = { at: 1793099923164, kind: 'rain', isDay: false, temperature: 3, cloudCover: 90, precipitation: 1, windSpeed: 10, description: '小雨', city: '哈尔滨' };
  const day = { at: 1793099923164, kind: 'clear', isDay: true, temperature: 12, cloudCover: 0, precipitation: 0, windSpeed: 4, description: '晴', city: '哈尔滨' };
  const a = renderWindowPng(cfg, night);
  const b = renderWindowPng(cfg, day);
  for (const png of [a, b]) {
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(png.readUInt32BE(16), 480);
    assert.equal(png.readUInt32BE(20), 640);
  }
  assert.equal(a.length > 5000, true, '不该是空白图');
  assert.notEqual(a.toString('base64'), b.toString('base64'));
  assert.equal(renderWindowPng(cfg, night).toString('base64'), a.toString('base64'), '同样输入应当画出同一张（可复现）');
});

test('encodePng：IHDR 尺寸正确、color type 为 3 字节真彩', () => {
  const rgb = Buffer.alloc(4 * 3 * 3, 7);
  const png = encodePng(4, 3, rgb);
  assert.equal(png.readUInt32BE(16), 4);
  assert.equal(png.readUInt32BE(20), 3);
  assert.equal(png[25], 2);
  assert.ok(png.includes(Buffer.from('IEND', 'ascii')));
});

test('MCP 服务器真的注册了 window_look，并回图片', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'src', 'mcp-web-search-safe.js'), 'utf8');
  assert.match(source, /"window_look"/);
  assert.match(source, /type: "image", data: png\.toString\("base64"\), mimeType: "image\/png"/);
  assert.match(source, /mod\.renderWindowPng/);
});

test('config.json 里真的开了窗并指向哈尔滨', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config.json'), 'utf8'));
  const w = cfg?.socialV2?.window;
  assert.ok(w, 'socialV2.window 必须存在');
  assert.equal(w.enabled, true);
  assert.equal(w.city, '哈尔滨');
  assert.equal(w.latitude, 45.8038);
});

test('提示词注入点：withSlangContext 里带上了窗外那一行', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'src', 'bridge.js'), 'utf8');
  assert.match(source, /import \{ ensureWindowWeather, windowWeatherLine \} from '\.\/window-view\.js';/);
  assert.match(source, /const windowLine = windowWeatherLine\(cfg\);/);
  assert.match(source, /void ensureWindowWeather\(cfg\)\.catch/);
});