// 「你的房间」注入行 + she_room 工具侧的离线单测。
//
// 全部注入 fetch，不碰真端口、不碰演出页：注入路径一旦真去发请求，这个文件就会红
// （用计数的 fetchImpl 直接证明「sheRoomLine 一个请求都不发」）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  SHE_ROOM_PROMPT_DEFAULTS,
  formatRoomDuration,
  formatRoomLine,
  setSheRoomSnapshotSource,
  sheRoomLine
} from '../src/she-room-prompt.js';
import { createSheRoomConsumer, sendRoomCommand } from '../src/she-room.js';

const ROOM = 'http://127.0.0.1:8780';
const DSH = 'http://127.0.0.1:58842';

// /api/room 的真形状（取自本机实跑输出）。
const LIVE_ROOM = {
  ready: true,
  at: '书桌',
  atKey: 'desk',
  state: 'desk',
  doing: '电脑前面',
  goingTo: null,
  goingToLabel: null,
  onTheWay: false,
  light: '台灯',
  lit: ['desk'],
  dark: ['bed'],
  task: 'douyin',
  taskLabel: '刷抖音',
  awareness: '书桌这边的灯亮了。她坐下来。',
  sinceMs: 4343267,
  memory: ['这个房间以前是黑漆漆的一片，什么都看不见。', '后来床这边先亮起来。'],
  spots: { bed: '床', desk: '书桌' }
};

const DESK_LINE = '【你的房间】你现在在书桌（电脑前面），在这儿已经待了 1 小时 12 分钟。'
  + '灯亮在书桌（台灯），床那边还暗着。手头在刷抖音。';

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => body };
}

test('时长粗细够用：秒/分钟/小时/天', () => {
  assert.equal(formatRoomDuration(12000), '12 秒');
  assert.equal(formatRoomDuration(180000), '3 分钟');
  assert.equal(formatRoomDuration(4343267), '1 小时 12 分钟');
  assert.equal(formatRoomDuration(7200000), '2 小时');
  assert.equal(formatRoomDuration(90000000), '1 天 1 小时');
  assert.equal(formatRoomDuration(-1), '');
  assert.equal(formatRoomDuration('abc'), '');
  console.log('✔ 时长格式化');
});

test('正常一行：位置、在做什么、灯（亮/暗）、时长、手头任务都在', () => {
  assert.equal(formatRoomLine(LIVE_ROOM), DESK_LINE.replace('【你的房间】', ''));

  setSheRoomSnapshotSource(() => ({ data: LIVE_ROOM, atMs: 1000, failAt: 0 }));
  assert.equal(sheRoomLine({}, { now: 1000 }), DESK_LINE);
  // 用户拍板：不注入 /api/room 里那四条旧记忆。
  assert.equal(sheRoomLine({}, { now: 1000 }).includes('黑漆漆'), false);
  console.log('✔ 正常一行（含灯与时长，不含 memory）');
});

test('快照过期：超过 maxAgeMs 整段不注入', () => {
  setSheRoomSnapshotSource(() => ({ data: LIVE_ROOM, atMs: 1000, failAt: 0 }));
  assert.notEqual(sheRoomLine({}, { now: 1000 + SHE_ROOM_PROMPT_DEFAULTS.maxAgeMs }), '');
  assert.equal(sheRoomLine({}, { now: 1000 + SHE_ROOM_PROMPT_DEFAULTS.maxAgeMs + 1 }), '');
  // 配置里能改这个岁数
  assert.equal(sheRoomLine({ socialV2: { sheRoom: { maxAgeMs: 500 } } }, { now: 1600 }), '');
  assert.notEqual(sheRoomLine({ socialV2: { sheRoom: { maxAgeMs: 500 } } }, { now: 1400 }), '');
  console.log('✔ 快照过期不注入');
});

test('字段缺失/没 ready：整段不注入，一行都不编', () => {
  for (const key of ['ready', 'at', 'doing', 'sinceMs', 'lit', 'dark']) {
    const broken = { ...LIVE_ROOM };
    delete broken[key];
    assert.equal(formatRoomLine(broken), '', '缺 ' + key + ' 必须整段不注入');
  }
  assert.equal(formatRoomLine({ ...LIVE_ROOM, ready: false }), '');
  assert.equal(formatRoomLine({ ...LIVE_ROOM, at: '' }), '', '空位置等于没有位置');
  assert.equal(formatRoomLine({ ...LIVE_ROOM, doing: '   ' }), '');
  assert.equal(formatRoomLine({ ...LIVE_ROOM, sinceMs: 'abc' }), '');
  assert.equal(formatRoomLine({ ...LIVE_ROOM, lit: 'desk' }), '', 'lit 必须是数组');
  assert.equal(formatRoomLine(null), '');
  assert.equal(formatRoomLine(undefined), '');

  setSheRoomSnapshotSource(() => ({ data: { ...LIVE_ROOM, at: '' }, atMs: 1000 }));
  assert.equal(sheRoomLine({}, { now: 1000 }), '', '字段不全时 sheRoomLine 也必须空');
  setSheRoomSnapshotSource(() => null);
  assert.equal(sheRoomLine({}, { now: 1000 }), '', '没有快照来源时为空');
  setSheRoomSnapshotSource(null);
  assert.equal(sheRoomLine({}, { now: 1000 }), '', '来源被摘掉之后为空');
  console.log('✔ 字段缺失不注入');
});

test('enabled / includeInPrompt 为 false 时不注入', () => {
  setSheRoomSnapshotSource(() => ({ data: LIVE_ROOM, atMs: 1000 }));
  assert.notEqual(sheRoomLine({ socialV2: { sheRoom: { enabled: true } } }, { now: 1000 }), '');
  assert.equal(sheRoomLine({ socialV2: { sheRoom: { enabled: false } } }, { now: 1000 }), '');
  assert.equal(sheRoomLine({ socialV2: { sheRoom: { includeInPrompt: false } } }, { now: 1000 }), '');
  assert.equal(
    sheRoomLine({ socialV2: { sheRoom: { enabled: false, includeInPrompt: false } } }, { now: 1000 }),
    ''
  );
  console.log('✔ enabled/includeInPrompt=false 不注入');
});

test('注入路径不发请求：tick 取快照，sheRoomLine 只读缓存', async () => {
  let fetches = 0;
  const world = { now: 1_000_000 };
  const consumer = createSheRoomConsumer({
    roomCfg: { enabled: true, url: ROOM, pollMs: 2000, maxRequests: 30 },
    getDshBaseUrl: () => DSH,
    log: () => {},
    fetchImpl: async (url) => {
      fetches += 1;
      if (String(url).endsWith('/api/room')) return reply(200, JSON.stringify(LIVE_ROOM));
      return reply(200, JSON.stringify({ items: [] }));
    },
    nowImpl: () => world.now
  });
  await consumer.tick();
  const afterTick = fetches;
  assert.ok(afterTick >= 1, 'tick 该顺带取一次 /api/room');
  assert.equal(consumer.roomSnapshot().data.at, '书桌');
  assert.equal(consumer.roomSnapshot().atMs, world.now);

  setSheRoomSnapshotSource(() => consumer.roomSnapshot());
  for (let i = 0; i < 50; i += 1) assert.notEqual(sheRoomLine({}, { now: world.now }), '');
  assert.equal(fetches, afterTick, 'sheRoomLine 一次网络请求都不许发');
  console.log('✔ 注入路径零网络（fetch 计数不变）');
});

test('取房间失败：静默、保留上一份快照、过期后整段消失', async () => {
  const logs = [];
  const world = { now: 2_000_000, roomDown: false };
  const consumer = createSheRoomConsumer({
    roomCfg: { enabled: true, url: ROOM, pollMs: 2000, maxRequests: 30 },
    getDshBaseUrl: () => DSH,
    log: (line) => logs.push(String(line)),
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/room')) {
        if (world.roomDown) throw new Error('fetch failed');
        return reply(200, JSON.stringify(LIVE_ROOM));
      }
      return reply(200, JSON.stringify({ items: [] }));
    },
    nowImpl: () => world.now
  });
  await consumer.tick();
  const baseline = logs.length;

  world.roomDown = true;
  world.now += 20000;
  const result = await consumer.tick();
  assert.equal(result.ok, true, '取房间失败不能影响书桌队列这一轮');
  assert.equal(logs.length, baseline, '取房间失败不得写日志（那只是顺手取）');
  assert.equal(consumer.roomSnapshot().data.at, '书桌', '失败要保留上一份快照');
  assert.equal(consumer.roomSnapshot().failAt, world.now);
  assert.match(consumer.roomSnapshot().lastError, /fetch failed/);

  // 快照已经 20 秒没更新：提示词里那段整块消失，但快照本身还在。
  setSheRoomSnapshotSource(() => consumer.roomSnapshot());
  assert.equal(sheRoomLine({}, { now: world.now }), '');
  console.log('✔ 取房间失败静默 + 过期不注入');
});

test('enabled=false：一个请求都不发（房间也不取）', async () => {
  let fetches = 0;
  const consumer = createSheRoomConsumer({
    roomCfg: { enabled: false, url: ROOM },
    getDshBaseUrl: () => DSH,
    log: () => {},
    fetchImpl: async () => { fetches += 1; return reply(200, '{}'); },
    nowImpl: () => 1000
  });
  assert.equal((await consumer.tick()).skipped, 'disabled');
  assert.equal(fetches, 0);
  assert.equal(consumer.roomSnapshot().data, null);
  console.log('✔ enabled=false 不取房间');
});

test('she_room：say 原样当 text POST 到 /api/command，不加工她的意思', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    if (String(url).endsWith('/api/command')) return reply(200, JSON.stringify({ ok: true, id: 42 }));
    return reply(200, JSON.stringify(LIVE_ROOM));
  };
  const out = await sendRoomCommand({
    say: '  回床上躺会儿  ',
    url: ROOM,
    fetchImpl,
    sleepImpl: async () => {},
    observeMs: 0,
    pollMs: 500
  });
  const post = calls.filter((c) => c.method === 'POST');
  assert.equal(post.length, 1);
  assert.equal(post[0].url, ROOM + '/api/command');
  assert.equal(post[0].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(post[0].body), { text: '回床上躺会儿' }, '参数名必须是 text，值就是那句人话');
  assert.equal(out.isError, false);
  assert.match(out.text, /编号 42/);
  assert.match(out.text, /没动静/, '没有观测到变化时不许报成功');
  console.log('✔ say → {text} 参数映射');
});

test('she_room：房间真的变了才说「动身了」', async () => {
  let phase = 0;
  const bedRoom = {
    ...LIVE_ROOM,
    at: '床', atKey: 'bed', state: 'idle', doing: '躺着发呆',
    light: '手机屏那一小块光', lit: ['bed'], dark: ['desk'],
    task: null, taskLabel: null, goingTo: null, goingToLabel: null, onTheWay: false
  };
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/command')) { phase = 1; return reply(200, JSON.stringify({ ok: true, id: 7 })); }
    return reply(200, JSON.stringify(phase === 0 ? LIVE_ROOM : bedRoom));
  };
  const out = await sendRoomCommand({
    say: '回床上躺会儿', url: ROOM, fetchImpl, sleepImpl: async () => {}, observeMs: 600, pollMs: 200
  });
  assert.equal(out.isError, false);
  assert.match(out.text, /她动身了/);
  assert.match(out.text, /你现在在床（躺着发呆）/);
  console.log('✔ 观测到变化才报动身');
});

test('she_room：判不懂（房间没动）如实说没动静', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/command')) return reply(200, JSON.stringify({ ok: true, id: 9 }));
    return reply(200, JSON.stringify(LIVE_ROOM));
  };
  const out = await sendRoomCommand({
    say: '帮我把窗擦一下', url: ROOM, fetchImpl, sleepImpl: async () => {}, observeMs: 600, pollMs: 200
  });
  assert.equal(out.isError, false);
  assert.equal(out.text.includes('她动身了'), false, '房间没变就不能说动身了');
  assert.match(out.text, /暂时没动静/);
  console.log('✔ 判不懂如实返回');
});

test('she_room：网络异常一律吃成可读中文，绝不抛栈', async () => {
  const httpDown = async (url) => {
    if (String(url).endsWith('/api/command')) return reply(500, '{"error":"boom"}');
    return reply(200, JSON.stringify(LIVE_ROOM));
  };
  const five = await sendRoomCommand({ say: '回床上躺会儿', url: ROOM, fetchImpl: httpDown, sleepImpl: async () => {}, observeMs: 0 });
  assert.equal(five.isError, true);
  assert.match(five.text, /HTTP 500/);
  assert.match(five.text, /boom/);

  const connectDown = async (url) => {
    if (String(url).endsWith('/api/command')) {
      const error = new Error('fetch failed');
      error.cause = { code: 'ECONNREFUSED' };
      throw error;
    }
    return reply(200, JSON.stringify(LIVE_ROOM));
  };
  const dead = await sendRoomCommand({ say: '回床上躺会儿', url: ROOM, fetchImpl: connectDown, sleepImpl: async () => {}, observeMs: 0 });
  assert.equal(dead.isError, true);
  assert.match(dead.text, /ECONNREFUSED/, '要把真原因（cause）带出来');

  // 整个演出页都不在：先读房间就失败，投递也失败。
  const allDown = async () => { throw new Error('fetch failed'); };
  const gone = await sendRoomCommand({ say: '回床上躺会儿', url: ROOM, fetchImpl: allDown, sleepImpl: async () => {}, observeMs: 0 });
  assert.equal(gone.isError, true);
  assert.match(gone.text, /没送到演出页/);

  const empty = await sendRoomCommand({ say: '   ', url: ROOM, fetchImpl: allDown, sleepImpl: async () => {} });
  assert.equal(empty.isError, true);
  assert.match(empty.text, /什么都没收到/);

  const tooLong = await sendRoomCommand({ say: 'x'.repeat(201), url: ROOM, fetchImpl: allDown, sleepImpl: async () => {} });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.text, /200 字/);
  console.log('✔ 网络异常吃成中文（HTTP 500 / ECONNREFUSED / 全挂 / 空 say）');
});

test('she_room：房间没在上报时只说「看不出」，不编', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/command')) return reply(200, JSON.stringify({ ok: true, id: 3 }));
    return reply(200, JSON.stringify({ ready: false, error: '还没上报' }));
  };
  const out = await sendRoomCommand({ say: '回床上躺会儿', url: ROOM, fetchImpl, sleepImpl: async () => {}, observeMs: 0 });
  assert.equal(out.isError, false);
  assert.match(out.text, /看不出她动没动/);
  assert.equal(out.text.includes('她动身了'), false);
  console.log('✔ 没有房间状态就不下判断');
});

test('静态约定：bridge 注入点在 growthPromptBlocks 里，且函数体零网络/零 await', () => {
  const file = path.join(import.meta.dirname, '..', 'src', 'bridge.js');
  const text = fs.readFileSync(file, 'utf8');
  const start = text.indexOf('function growthPromptBlocks()');
  assert.ok(start > 0, '必须还能找到 growthPromptBlocks');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const end = text.indexOf(eol + eol, start);
  const body = text.slice(start, end > 0 ? end : start + 3000);
  assert.match(body, /sheRoomLine\(cfg\)/);
  assert.match(body, /if \(roomLine\) parts\.push\(roomLine\)/);
  assert.equal(/fetch\(|await |https?:/.test(body), false, '注入路径不得发网络请求、不得异步');
  assert.match(text, /setSheRoomSnapshotSource\(\(\) => sheRoom\.roomSnapshot\(\)\)/);
  assert.match(text, /import \{ setSheRoomSnapshotSource, sheRoomLine \} from '\.\/she-room-prompt\.js'/);
  console.log('✔ 注入点静态约定（同步、零网络）');
});

test('静态约定：she_room 只收 say，转手交给 sendRoomCommand', () => {
  const file = path.join(import.meta.dirname, '..', 'src', 'mcp-snowluma-safe.js');
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /server\.tool\(/);
  assert.match(text, /'she_room'/);
  assert.match(text, /say: z\.string\(\)\.min\(1\)\.max\(200\)/);
  assert.match(text, /sendRoomCommand\(\{ say, url: live\.socialV2\?\.sheRoom\?\.url \}\)/);
  // 惰性加载：MCP 进程启动时不该因为房间模块缺席就崩（scripts/test-qq-model-view.mjs 只拷基础文件）。
  assert.match(text, /await import\('\.\/she-room\.js'\)/);
  assert.ok(!/^import .*sendRoomCommand/m.test(text), '不要在文件顶部静态引入 she-room.js');
  console.log('✔ 工具注册形态');
});
