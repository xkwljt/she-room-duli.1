// P1 端到端验收：房间侧处境 → 8780 镜像（qq-bridge 实际读的口）→ 桥接提示词模块 → 注入文本。
// 跑之前先启动服务：SHE_PORT=8790 SHE_MIRROR_PORT=8780 node serve.mjs
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import { pathToFileURL } from 'node:url';

const MAIN = process.env.SHE_MAIN || 'http://127.0.0.1:8790';
const MIRROR = process.env.SHE_MIRROR || 'http://127.0.0.1:8780';
const BRIDGE_PROMPT = process.env.QQ_BRIDGE_PROMPT
  || bridgeDir() + '/src/she-room-prompt.js';
const CONFIG = process.env.QQ_BRIDGE_CONFIG
  || bridgeDir() + '/config.json';

const mod = await import(pathToFileURL(BRIDGE_PROMPT).href);
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};
const get = async (base, p) => {
  const r = await fetch(base + p, { cache: 'no-store' });
  return [r.status, await r.json()];
};
const post = async (base, p, body) => {
  const r = await fetch(base + p, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return [r.status, await r.json()];
};
const snap = (over = {}) => ({
  room: '她的房间', at: '床', atKey: 'bed', state: 'idle', doing: '躺着发呆',
  goingTo: null, goingToLabel: null, onTheWay: false,
  clip: 'idle', clipLabel: '躺着发呆',
  sinceMs: 183000, quietMs: 91000, light: '手机屏那一小块光',
  lit: ['bed'], dark: ['desk', 'shelf', 'easel', 'window'], task: null, taskLabel: null,
  awareness: '她躺回床上。', awarenessAgeMs: 500, memory: [],
  spots: { bed: '床', desk: '书桌', shelf: '书架', easel: '画板', window: '窗边' },
  ...over
});

console.log('# 0. 服务与镜像');
let [status, health] = await get(MAIN, '/api/health');
ok('主服务 8790 活着', status === 200 && health.ok === true);
ok('镜像口配置为 8780', health.mirrorPort === 8780);
const [, mirror0] = await get(MIRROR, '/api/room');
ok('镜像口能读 /api/room', mirror0 && typeof mirror0 === 'object');

console.log('# 1. 真实链路：页面上报 → 桥接读到的快照');
await post(MAIN, '/api/room', snap());
let [sRoom, room] = await get(MIRROR, '/api/room');
ok('镜像 ready=true', sRoom === 200 && room.ready === true);
ok('老字段都在（roomDigest 靠它们判变化）',
  ['at', 'state', 'goingTo', 'task', 'awareness'].every(k => k in room));
ok('带 v2 处境', room.v2?.version === 2 && Array.isArray(room.v2.lines));
ok('v8 那一行仍能独立生成', mod.formatRoomLine(room).includes('你现在在床'));

console.log('# 2. 喂进桥接真实模块（用真实 config）');
mod.setSheRoomSnapshotSource(() => ({ data: room, atMs: Date.now() }));
const injected = mod.sheRoomLine(cfg, { now: Date.now() });
ok('注入文本非空', injected.length > 100);
ok('含【你的房间】', injected.includes('【你的房间】'));
ok('含【身上的感觉】', injected.includes('【身上的感觉】'));
ok('含【窗外】', injected.includes('【窗外】'));
ok('含【你现在能做的事】', injected.includes('【你现在能做的事】'));
ok('不出现第三人称「她」', !injected.includes('她'));
ok('不编造天气', !/下雪|下雨|晴|℃/.test(injected));
ok('窗外写明得自己去看', injected.includes('得自己去看一眼'));
const [, aware] = await get(MAIN, '/api/awareness');
ok('页面所见 == 桥接实际注入（逐字）', aware.text === injected);
console.log('--- 最终注入 QQ 意识的文本 ---\n' + injected + '\n------------------------------');

console.log('# 3. 换处境：走到窗边，她读到的窗外会变');
// P3 起「走到窗边」会真的读到 open-meteo 的天气（带℃），那是末端功能给的、
// 不是编的。这里先把该开关关掉，验 P1 的原始契约逐字不变；真实天气由
// P3 的端到端单独验（看见 -1℃ 晴夜、离开窗边就不再挂着）。
await post(MAIN, '/api/terminal', { weather: false });
await post(MAIN, '/api/room', snap({ state: 'window', at: '窗边', doing: '在窗边', atKey: 'window' }));
[, room] = await get(MIRROR, '/api/room');
mod.setSheRoomSnapshotSource(() => ({ data: room, atMs: Date.now() }));
const atWindow = mod.sheRoomLine(cfg, { now: Date.now() });
ok('变成「正站在窗边」', atWindow.includes('你正站在窗边'));
ok('末端天气关掉时仍不编造天气现象', !/下雪|下雨|晴|℃/.test(atWindow));
await post(MAIN, '/api/terminal', { weather: true });

console.log('# 4. 人工总闸：关掉后逐字退回第一版');
await post(MAIN, '/api/awareness', { enabled: false });
[, room] = await get(MIRROR, '/api/room');
ok('/api/room 不再带 v2', room.v2 === undefined);
mod.setSheRoomSnapshotSource(() => ({ data: room, atMs: Date.now() }));
const fallback = mod.sheRoomLine(cfg, { now: Date.now() });
ok('只剩老那一行', fallback === '【你的房间】' + mod.formatRoomLine(room));
ok('没有能力清单', !fallback.includes('你现在能做的事'));
await post(MAIN, '/api/awareness', { enabled: true });

console.log('# 5. 意识断开（睡着）时不注入处境');
// 显式清掉可能残留的强制总闸：服务是内存态，上一次调试留下的 forceWake
// 会覆盖 linked:false，让这条断言假失败。
await post(MAIN, '/api/link', { linked: false, forceWake: false });
[, room] = await get(MIRROR, '/api/room');
ok('断开后没有 v2', room.v2 === undefined);
await post(MAIN, '/api/link', { linked: true, forceSleep: false, forceWake: false });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
