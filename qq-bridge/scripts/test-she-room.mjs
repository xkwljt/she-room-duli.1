// 演出页（she/，127.0.0.1:8780）书桌任务消费者的离线单测。
// 全部用注入的 fetch，不碰真端口、不碰抖音插件。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSheRoomConsumer, isWatchingAlready, normalizeTaskType, watchGateOpen } from '../src/she-room.js';

const TOKEN = 'a'.repeat(64);
const DSH = 'http://127.0.0.1:58842';
const ROOM = 'http://127.0.0.1:8780';

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => body };
}

function world({ tasks = [], plugin = {}, start, stop } = {}) {
  const w = {
    tasks,
    plugin: { token: TOKEN, video: { allowed: true }, model: { configured: true }, ...plugin },
    start: start ?? { status: 200, body: '{"ok":true}' },
    stop: stop ?? { status: 200, body: '{"ok":true}' },
    calls: [],
    roomDown: null,   // 非空 = 连不上演出页（模拟它没在跑），值为抛出的错误文本
    roomHttp: null,   // {status, body} = 演出页回非 2xx
    clock: { now: 1_000_000 },
  };
  w.fetch = async (url, init = {}) => {
    w.calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    if (url.startsWith(ROOM + '/api/tasks')) {
      if (w.roomDown) throw new Error(w.roomDown);
      if (w.roomHttp) return reply(w.roomHttp.status, w.roomHttp.body);
      const since = Number(new URL(url).searchParams.get('since') ?? 0);
      return reply(200, JSON.stringify({ items: w.tasks.filter((item) => Number(item.id) > since) }));
    }
    if (url === DSH + '/api/douyin-browser/state') return reply(200, JSON.stringify(w.plugin));
    if (url === DSH + '/api/douyin-browser/watch/start') return reply(w.start.status, w.start.body);
    if (url === DSH + '/api/douyin-browser/watch/stop') return reply(w.stop.status, w.stop.body);
    throw new Error('unexpected url ' + url);
  };
  w.consumer = (roomCfg = {}) => createSheRoomConsumer({
    roomCfg: { enabled: true, url: ROOM, pollMs: 2000, maxRequests: 30, ...roomCfg },
    getDshBaseUrl: () => DSH,
    log: (line) => w.calls.push({ log: String(line) }),
    fetchImpl: w.fetch,
    nowImpl: () => w.clock.now,
  });
  return w;
}

const hits = (w, suffix) => w.calls.filter((c) => c.url && c.url.endsWith(suffix));
const fetches = (w) => w.calls.filter((c) => c.url);
const logs = (w) => w.calls.filter((c) => c.log).map((c) => c.log);

test('契约形态：演出页实发 type 是 task.start / task.stop，两种写法都认', () => {
  assert.equal(normalizeTaskType('task.start'), 'start');
  assert.equal(normalizeTaskType('task.stop'), 'stop');
  assert.equal(normalizeTaskType('start'), 'start');
  assert.equal(normalizeTaskType('STOP'), 'stop');
  assert.equal(normalizeTaskType(''), '');
  console.log('✔ type 归一化（task.start/start 都认）');
});

test('首次拉取只对齐游标，不重放历史任务', async () => {
  const w = world({ tasks: [{ id: 7, type: 'task.start', name: 'douyin' }, { id: 9, type: 'task.stop', name: 'douyin' }] });
  const consumer = w.consumer();
  const result = await consumer.tick();
  assert.equal(result.executed, 0);
  assert.equal(result.primed, true);
  assert.equal(hits(w, '/api/tasks?since=0').length, 1);
  assert.equal(hits(w, '/watch/start').length, 0, '首拉不得执行历史任务');
  assert.equal(hits(w, '/watch/stop').length, 0);
  assert.equal(consumer.snapshot().cursor, 9);
  console.log('✔ 首拉不重放');
});

test('游标随最大 id 前进，start → watch/start 带对 header 与 body', async () => {
  const w = world({ tasks: [] });
  const consumer = w.consumer();
  await consumer.tick();

  w.tasks.push({ id: 3, type: 'task.start', name: 'douyin', label: '刷抖音' });
  const result = await consumer.tick();
  assert.equal(result.executed, 1);
  assert.equal(consumer.snapshot().cursor, 3);

  const startCall = hits(w, '/watch/start')[0];
  assert.equal(startCall.method, 'POST');
  assert.equal(startCall.headers['x-douyin-settings-token'], TOKEN);
  assert.equal(startCall.headers['content-type'], 'application/json');
  assert.equal('origin' in startCall.headers, false, '不能带 Origin');
  assert.equal('sec-fetch-site' in startCall.headers, false, '不能带 sec-fetch-site');
  assert.deepEqual(Object.keys(JSON.parse(startCall.body)), ['maxRequests'], '多传字段会 400');
  assert.equal(JSON.parse(startCall.body).maxRequests, 30);

  const again = await consumer.tick();
  assert.equal(again.executed, 0);
  assert.equal(hits(w, '/watch/start').length, 1, '同一条任务只执行一次');
  console.log('✔ start → watch/start 契约（头与 body）');
});

test('已经在看抖音：start 撞上「已有自主观看在运行」算满足，只记一行', async () => {
  assert.equal(isWatchingAlready('{"error":"已有自主观看在运行，请先停止。"}'), true);
  assert.equal(isWatchingAlready('允许观看已关闭。'), false);

  const w = world({ tasks: [], start: { status: 500, body: '{"error":"已有自主观看在运行，请先停止。"}' } });
  const consumer = w.consumer();
  await consumer.tick();

  w.tasks.push({ id: 4, type: 'task.start', name: 'douyin' });
  const result = await consumer.tick();
  assert.equal(result.executed, 1, '指令算执行了：窗子本来就开着');
  assert.equal(consumer.snapshot().lastError, '', '不得记成错误');

  const hitsLine = logs(w).filter((line) => /已经在看着了/.test(line));
  assert.equal(hitsLine.length, 1, '要留一行说明，别静默吞掉');

  w.tasks.push({ id: 5, type: 'task.start', name: 'douyin' });
  await consumer.tick();
  assert.equal(logs(w).filter((line) => /已经在看着了/.test(line)).length, 1, '同类不再刷行');
  console.log('✔ 已在看抖音算成功（只记一行）');
});

test('stop → watch/stop，body 必须是空对象 {}', async () => {
  const w = world({ tasks: [] });
  const consumer = w.consumer();
  await consumer.tick();
  w.tasks.push({ id: 5, type: 'task.stop', name: 'douyin' });
  const result = await consumer.tick();
  assert.equal(result.executed, 1);
  const stopCall = hits(w, '/watch/stop')[0];
  assert.equal(stopCall.method, 'POST');
  assert.equal(stopCall.body, '{}');
  assert.equal(stopCall.headers['x-douyin-settings-token'], TOKEN);
  console.log('✔ stop → watch/stop 契约');
});

test('maxRequests 走配置（默认 30，可覆盖）', async () => {
  const w = world({ tasks: [] });
  const consumer = w.consumer({ maxRequests: 5 });
  await consumer.tick();
  w.tasks.push({ id: 2, type: 'start', name: 'douyin' });
  await consumer.tick();
  assert.deepEqual(JSON.parse(hits(w, '/watch/start')[0].body), { maxRequests: 5 });
  console.log('✔ maxRequests 可配置');
});

test('用户开关类拒绝：原文进日志，只记一次，后续同类任务跳过', async () => {
  const w = world({ tasks: [], start: { status: 400, body: '{"error":"允许观看已关闭。"}' } });
  const consumer = w.consumer();
  await consumer.tick();
  const baseline = logs(w).length;   // 启动期的「已接入队列」那行不算

  w.tasks.push({ id: 11, type: 'task.start', name: 'douyin' });
  const first = await consumer.tick();
  assert.equal(first.executed, 0);
  const lines = logs(w).slice(baseline);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /允许观看已关闭/);
  assert.match(lines[0], /HTTP 400/);
  assert.equal(consumer.snapshot().blocked.includes('允许观看已关闭'), true);

  w.tasks.push({ id: 12, type: 'task.start', name: 'douyin' });
  await consumer.tick();
  assert.equal(logs(w).length, baseline + 1, '同一句拒绝只记一次');
  // 状态里本来就说「能开」、服务端却照样拒绝：再探一遍状态只会得到同一句话，
  // 所以不再撞同一个开关（否则就是用户不想要的重试轰炸）。
  assert.equal(hits(w, '/watch/start').length, 1, '被挡住后不再撞同一个开关');
  console.log('✔ 用户开关类失败只记一次（不重试轰炸）');
});

test('用户把「允许观看」打开后自动解除跳过', async () => {
  // 真实形态：状态里 video.allowed=false，watch/start 回「允许观看已关闭。」。
  const w = world({
    tasks: [],
    plugin: { video: { allowed: false } },
    start: { status: 400, body: '{"error":"允许观看已关闭。"}' },
  });
  const consumer = w.consumer();
  await consumer.tick();
  w.tasks.push({ id: 21, type: 'task.start', name: 'douyin' });
  await consumer.tick();
  assert.equal(hits(w, '/watch/start').length, 1);
  assert.equal(consumer.snapshot().blocked.length > 0, true);

  // 开关还关着：不再撞。
  w.tasks.push({ id: 22, type: 'task.start', name: 'douyin' });
  await consumer.tick();
  assert.equal(hits(w, '/watch/start').length, 1, '开关没变就不要重复撞');

  // 用户自己把开关打开了（桥接不代改）→ 下一轮恢复执行。
  w.plugin.video.allowed = true;
  w.start = { status: 200, body: '{"ok":true}' };
  w.tasks.push({ id: 23, type: 'task.start', name: 'douyin' });
  await consumer.tick();
  assert.equal(hits(w, '/watch/start').length, 2);
  assert.equal(consumer.snapshot().blocked, '');
  console.log('✔ 用户打开开关后解除跳过');
});

test('enabled=false 时一个请求都不发', async () => {
  const w = world({ tasks: [{ id: 1, type: 'task.start', name: 'douyin' }] });
  const consumer = w.consumer({ enabled: false });
  const result = await consumer.tick();
  assert.equal(result.skipped, 'disabled');
  assert.equal(fetches(w).length, 0, 'enabled=false 必须完全不发请求');
  assert.equal(consumer.start().started, false);
  assert.equal(fetches(w).length, 0);
  // 只留下一行「没连接」的日志，说明它为什么什么都没做。
  assert.equal(logs(w).length, 1);
  assert.match(logs(w)[0], /enabled=false/);
  console.log('✔ enabled=false 不发请求');
});

test('watch 网关：允许观看与提供商/模型都必须就绪', () => {
  assert.equal(watchGateOpen({ video: { allowed: true }, model: { configured: true } }), true);
  assert.equal(watchGateOpen({ video: { allowed: false }, model: { configured: true } }), false);
  assert.equal(watchGateOpen({ video: { allowed: true }, model: { configured: false } }), false);
  assert.equal(watchGateOpen({}), false);
  assert.equal(watchGateOpen({ video: { allowed: true } }), true);
  console.log('✔ watch 网关判定');
});

test('演出页没开：连续 5 次失败只记 1 行（不刷屏）', async () => {
  const w = world({ tasks: [] });
  w.roomDown = 'fetch failed：ECONNREFUSED 127.0.0.1:8780';
  const consumer = w.consumer();
  for (let i = 0; i < 5; i += 1) await consumer.tick();
  assert.equal(logs(w).length, 1, '5 次失败只能有 1 行日志');
  assert.match(logs(w)[0], /拉取书桌任务失败/);
  assert.match(logs(w)[0], /ECONNREFUSED/, '日志要带原文');
  assert.equal(consumer.snapshot().pullFails, 5);
  console.log('✔ 连续 5 次失败只 1 行日志');
});

test('连续失败期间每 10 分钟才补一行（让人看得出还在失败）', async () => {
  const w = world({ tasks: [] });
  w.roomDown = 'fetch failed：ECONNREFUSED 127.0.0.1:8780';
  const consumer = w.consumer();
  for (let i = 0; i < 5; i += 1) await consumer.tick();
  assert.equal(logs(w).length, 1);

  // 第 6 次失败时距上次记日志已满 10 分钟：补一行，能看出还在失败。
  w.clock.now += 10 * 60 * 1000;
  await consumer.tick();
  assert.equal(logs(w).length, 2, '满 10 分钟补 1 行');
  assert.match(logs(w)[1], /已连续失败 6 次/);
  assert.match(logs(w)[1], /ECONNREFUSED/);

  // 再连打 5 次（同一窗口内）：依然只有这 2 行。
  w.clock.now += 5 * 60 * 1000;
  for (let i = 0; i < 5; i += 1) await consumer.tick();
  assert.equal(logs(w).length, 2, '同一 10 分钟窗口内不再补记');
  console.log('✔ 10 分钟补记 1 行');
});

test('恢复成功：记 1 行「已恢复」并把失败计数清零', async () => {
  const w = world({ tasks: [] });
  w.roomDown = 'fetch failed：ECONNREFUSED 127.0.0.1:8780';
  const consumer = w.consumer();
  await consumer.tick();
  await consumer.tick();
  assert.equal(logs(w).length, 1);
  assert.equal(consumer.snapshot().pullFails, 2);

  w.roomDown = null;   // 演出页开起来了
  w.tasks = [{ id: 4, type: 'task.start', name: 'douyin' }];
  const result = await consumer.tick();
  assert.equal(result.ok, true);
  const recovered = logs(w).filter((line) => /已恢复/.test(line));
  assert.equal(recovered.length, 1, '恢复只记 1 行');
  assert.match(recovered[0], /此前连续失败 2 次/);
  assert.equal(consumer.snapshot().pullFails, 0, '计数必须清零');
  assert.equal(consumer.snapshot().pullFailing, false);

  // 清零之后正常路径不再多记恢复日志，也不再执行历史任务（首拉只对齐游标）。
  const before = logs(w).length;
  await consumer.tick();
  assert.equal(logs(w).length, before, '恢复后不再重复记「已恢复」');
  console.log('✔ 恢复记 1 行并清零');
});

test('HTTP 非 2xx 走同一套限流（不会每 2 秒刷屏）', async () => {
  const w = world({ tasks: [] });
  w.roomHttp = { status: 500, body: '{"error":"boom"}' };
  const consumer = w.consumer();
  for (let i = 0; i < 3; i += 1) await consumer.tick();
  assert.equal(logs(w).length, 1, 'HTTP 500 同样只记 1 行');
  assert.match(logs(w)[0], /HTTP 500/);
  assert.match(logs(w)[0], /boom/);

  w.clock.now += 10 * 60 * 1000;
  await consumer.tick();
  assert.equal(logs(w).length, 2);
  assert.match(logs(w)[1], /已连续失败 4 次/);

  w.roomHttp = null;
  await consumer.tick();
  assert.equal(logs(w).filter((line) => /已恢复/.test(line)).length, 1);
  console.log('✔ HTTP 500 同一套限流');
});

