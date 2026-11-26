// 上下文自动重置的单测：判断逻辑 + 节流 + 调度器都不碰 DSH、不读真账本。
// 为什么值得测：它会在没人看着的时候重置她的会话（= 她会忘掉最近的细节），
// 判错方向要么白烧钱（该重置时不重置），要么让她莫名其妙失忆（不该重置时重置）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { createContextResetScheduler, dailyOccurrence, lastStepContextTokens, parseDailyAt, shouldReset, CONTEXT_RESET_DEFAULTS } from '../src/context-reset.js';

const T = (y, mo, d, h, mi, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

test('parseDailyAt：只认 HH:MM', () => {
  assert.deepEqual(parseDailyAt('05:00'), { hour: 5, minute: 0 });
  assert.deepEqual(parseDailyAt('23:59'), { hour: 23, minute: 59 });
  assert.deepEqual(parseDailyAt('0:07'), { hour: 0, minute: 7 });
  for (const bad of ['24:00', '05:60', '5', '05:0', 'abc', '', undefined, null]) {
    assert.equal(parseDailyAt(bad), null, `parseDailyAt(${JSON.stringify(bad)}) 必须是 null`);
  }
});

test('lastStepContextTokens：取最后一步的 miss+hit，不是累加', () => {
  const text = [
    JSON.stringify({ k: 'turn', b: { cacheMiss: 100, cacheHit: 900 } }),
    JSON.stringify({ k: 'chat', b: { cacheMiss: 999999, cacheHit: 999999 } }),
    '{坏行',
    JSON.stringify({ k: 'turn', b: { cacheMiss: 5000, cacheHit: 755000 } }),
  ].join('\n');
  assert.equal(lastStepContextTokens(text), 760000);
  assert.equal(lastStepContextTokens(''), 0);
  assert.equal(lastStepContextTokens('{"k":"turn"}'), 0);
});

const CFG = { ...CONTEXT_RESET_DEFAULTS, enabled: true, dailyAt: '05:00', maxContextTokens: 250000, idleMs: 600000, minIntervalMs: 21600000 };

test('shouldReset：开关关掉就什么都不做', () => {
  assert.deepEqual(shouldReset({ now: T(2026, 11, 3, 6, 0), cfg: { ...CFG, enabled: false }, ctxTokens: 9e9, lastActiveAt: 0 }), { reset: false, reason: 'disabled' });
  assert.deepEqual(shouldReset({ now: T(2026, 11, 3, 6, 0), cfg: {}, ctxTokens: 9e9 }), { reset: false, reason: 'disabled' });
});

test('shouldReset：她正在用就不动', () => {
  assert.deepEqual(shouldReset({ now: T(2026, 11, 3, 6, 0), cfg: CFG, ctxTokens: 9e9, busy: true }), { reset: false, reason: 'busy' });
});

test('shouldReset：两次重置之间必须隔够 minIntervalMs', () => {
  const now = T(2026, 11, 3, 9, 0);
  const d = shouldReset({ now, cfg: CFG, ctxTokens: 9e9, lastActiveAt: 0, lastResetAt: now - 3600_000 });
  assert.deepEqual(d, { reset: false, reason: 'too-soon' });
});

test('shouldReset：到点就重置，同一天不重复', () => {
  const now = T(2026, 11, 3, 5, 0, 30);
  const first = shouldReset({ now, cfg: CFG, ctxTokens: 1000, lastResetAt: T(2026, 11, 2, 5, 0, 10) });
  assert.deepEqual(first, { reset: true, reason: 'daily' });
  // 同一天再到点也不会重来一遍：上一次重置刚过去 30 秒，先被最短间隔挡住。
  const again = shouldReset({ now, cfg: CFG, ctxTokens: 1000, lastResetAt: dailyOccurrence(now, '05:00') });
  assert.deepEqual(again, { reset: false, reason: 'too-soon' });
});

test('shouldReset：没到点也不越过阈值时保持安静', () => {
  const now = T(2026, 11, 3, 3, 0);
  assert.deepEqual(shouldReset({ now, cfg: CFG, ctxTokens: 1000, lastActiveAt: 0 }), { reset: false, reason: 'idle' });
});

test('shouldReset：涨过阈值且闲置够久才重置', () => {
  const now = T(2026, 11, 3, 12, 0);
  // 今天那次到点已经过去了（否则命中的是 daily，测不到阈值这条）。
  const lastResetAt = dailyOccurrence(now, '05:00');
  assert.deepEqual(
    shouldReset({ now, cfg: CFG, ctxTokens: 260000, lastActiveAt: now - 60_000, lastResetAt }),
    { reset: false, reason: 'idle' },
    '刚聊完，就算超了也不该把她重置掉',
  );
  assert.deepEqual(
    shouldReset({ now, cfg: CFG, ctxTokens: 260000, lastActiveAt: now - CFG.idleMs, lastResetAt }),
    { reset: true, reason: 'threshold' },
  );
});

test('调度器：命中时只重置一次，且只记一行日志', async () => {
  let clock = T(2026, 11, 3, 5, 0, 30);
  const resets = [];
  const logs = [];
  const s = createContextResetScheduler({
    cfg: CFG,
    getCtxTokens: async () => 120000,
    getLastActiveAt: async () => clock - 3600_000,
    isBusy: () => false,
    reset: (reason) => { resets.push(reason); },
    log: (line) => logs.push(line),
    now: () => clock,
  });
  assert.equal((await s.tick()).reset, true);
  assert.deepEqual(resets, ['daily']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /自动重置上下文：reason=daily ctxTokens=120000/);
  clock += 60_000;
  assert.equal((await s.tick()).reason, 'too-soon');
  assert.deepEqual(resets, ['daily'], '六小时内不该再来一次');
});

test('调度器：重置抛错也记一行，且不会每分钟重试', async () => {
  const clock = T(2026, 11, 3, 5, 0, 30);
  const logs = [];
  let calls = 0;
  const s = createContextResetScheduler({
    cfg: CFG,
    getCtxTokens: async () => 0,
    getLastActiveAt: async () => 0,
    isBusy: () => false,
    reset: () => { calls += 1; throw new Error('DSH 拒绝'); },
    log: (line) => logs.push(line),
    now: () => clock,
  });
  await s.tick();
  assert.equal(calls, 1);
  assert.equal(logs.length, 2);
  assert.match(logs[1], /自动重置失败：DSH 拒绝/);
  assert.equal((await s.tick()).reason, 'too-soon');
  assert.equal(calls, 1);
});

test('调度器：start/stop 用注入的定时器，不留真实 interval', () => {
  const timers = [];
  const s = createContextResetScheduler({
    cfg: CFG,
    getCtxTokens: async () => 0,
    getLastActiveAt: async () => 0,
    isBusy: () => false,
    reset: () => {},
    setIntervalImpl: (fn, ms) => { const handle = { fn, ms, unref() {} }; timers.push(handle); return handle; },
    clearIntervalImpl: (t) => { t.cleared = true; },
    intervalMs: 60000,
  });
  s.start();
  s.start();
  assert.equal(timers.length, 1, 'start 两次只应有一个定时器');
  assert.equal(timers[0].ms, 60000);
  s.stop();
  assert.equal(timers[0].cleared, true);
});

test('真配置：contextReset 已打开且旋钮值正确', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  const conf = cfg?.socialV2?.contextReset;
  assert.ok(conf, 'config.json 必须带 socialV2.contextReset');
  assert.equal(conf.enabled, true);
  assert.deepEqual(parseDailyAt(conf.dailyAt), { hour: 5, minute: 0 });
  assert.ok(conf.maxContextTokens >= 100000 && conf.maxContextTokens <= 400000, '阈值应在 10 万~40 万 token 之间');
  assert.ok(conf.idleMs >= 300000, '闲置门槛至少 5 分钟');
  assert.ok(conf.minIntervalMs >= 3600000, '两次重置至少隔 1 小时');
});

test('桥接真的把调度器接上了（源码断言，防接线被删）', () => {
  const src = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  assert.match(src, /import \{ CONTEXT_RESET_DEFAULTS, createContextResetScheduler, lastStepContextTokens \} from '\.\/context-reset\.js';/);
  assert.match(src, /function startContextReset\(\)/);
  assert.match(src, /\n  startContextReset\(\);/);
  assert.match(src, /async function resetSessionContext\(key, \{ reason = 'console' \} = \{\}\)/);
  // 控制台那条路必须仍在用同一个函数（不能各写一份）。
  assert.match(src, /const result = await resetSessionContext\(key, \{ reason: 'console' \}\);/);
  // 上次重置时间必须落盘，否则每次重启桥接都会立刻命中 daily 分支、把她重置一遍。
  assert.match(src, /context-reset\.json/);
  assert.match(src, /lastResetAt/);
});