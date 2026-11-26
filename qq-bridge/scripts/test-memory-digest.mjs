// 记忆整理的单测：纯函数判错方向 + 接线检查，全程不碰 DSH、不读真 memory.json。
// 为什么值得测：它会在没人看着的时候给她写长期记忆。判错要么写进一堆噪音（她越记越糊涂），
// 要么一条都不写（功能看着在跑、记忆永远 4 条），两种都不报错。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  MEMORY_DIGEST_DEFAULTS,
  buildDigestPrompt,
  collectDigestEntries,
  dailyOccurrence,
  formatDigestTranscript,
  parseDigestItems,
  parseDigestLog,
  shouldDigest,
} from '../src/memory-digest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
const T = (y, mo, d, h, mi, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();
const line = (at, role, text, key = 'private:1') => JSON.stringify({ at, key, role, text });

test('parseDigestLog：坏行跳过、按时间排序、role 归一', () => {
  const text = [
    line(T(2026, 11, 3, 22, 0), 'assistant', '我先睡了'),
    '{坏行',
    '',
    line(T(2026, 11, 3, 21, 0), 'user', '今天下雨'),
    JSON.stringify({ at: 'abc', role: 'user', text: '时间坏了' }),
    JSON.stringify({ at: T(2026, 11, 3, 21, 30), role: 'weird', text: '  多余空格  换行\n  ' }),
  ].join('\n');
  const rows = parseDigestLog(text);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.text), ['今天下雨', '多余空格 换行', '我先睡了']);
  assert.equal(rows[1].role, 'user', 'role 不是 assistant 时一律当 user');
  assert.deepEqual(parseDigestLog(''), []);
  assert.deepEqual(parseDigestLog('不是 JSON'), []);
});

test('collectDigestEntries：只留上次整理之后的行', () => {
  const text = [
    line(T(2026, 11, 3, 10, 0), 'user', '早上那句'),
    line(T(2026, 11, 3, 10, 5), 'user', '整理之后那句'),
    line(T(2026, 11, 3, 10, 6), 'assistant', '整理之后她说的'),
  ].join('\n');
  assert.equal(collectDigestEntries(text, T(2026, 11, 3, 10, 2)).length, 2);
  assert.equal(collectDigestEntries(text, 0).length, 3);
  assert.equal(collectDigestEntries(text, T(2026, 11, 4, 0, 0)).length, 0);
});

test('formatDigestTranscript：他/她 分栏，超预算留最近的', () => {
  const entries = [
    { at: T(2026, 11, 3, 21, 3), role: 'user', text: '今天下雨了' },
    { at: T(2026, 11, 3, 21, 4), role: 'assistant', text: '那我把窗开一条缝' },
  ];
  const out = formatDigestTranscript(entries);
  assert.match(out, /^\[21:03\] 他：今天下雨了/m);
  assert.match(out, /^\[21:04\] 她：那我把窗开一条缝/m);

  const many = [];
  for (let i = 0; i < 40; i += 1) many.push({ at: T(2026, 11, 3, 20, i), role: 'user', text: '第' + i + '句话' + '啊'.repeat(20) });
  const kept = formatDigestTranscript(many, { maxChars: 400 });
  assert.ok(kept.length <= 440, '必须守住字数预算');
  assert.match(kept, /第39句话/, '超预算时要保留最近的，不是最早的');
  assert.doesNotMatch(kept, /第0句话/);
  assert.equal(formatDigestTranscript([]), '');
});

test('buildDigestPrompt：带聊天记录、已有记忆、条数上限与输出形状', () => {
  const prompt = buildDigestPrompt({
    transcript: '[21:03] 他：今天下雨了',
    existing: ['她答应每天睡前说一句晚安'],
    maxItems: 3,
  });
  assert.match(prompt, /\[21:03\] 他：今天下雨了/);
  assert.match(prompt, /她答应每天睡前说一句晚安/);
  assert.match(prompt, /3/, '条数上限要出现在提示词里');
  assert.match(prompt, /"items"/);
  assert.match(prompt, /"text"/);
  assert.match(prompt, /"kind"/);
  assert.match(prompt, /"tags"/);
  assert.match(prompt, /不要重复|不许重复|已有/, '要明确禁止重复已有记忆');
});

test('parseDigestItems：围栏 / 裸数组 / items 对象都能吃', () => {
  const fenced = '好的，整理如下：\n```json\n{"items":[{"text":"她怕打雷","kind":"normal","tags":["怕雷"]}]}\n```';
  assert.deepEqual(parseDigestItems(fenced), [{ text: '她怕打雷', kind: 'normal', tags: ['怕雷'] }]);
  const bare = '[{"text":"他答应周末带她看海","kind":"core","tags":["约定"]}]';
  assert.deepEqual(parseDigestItems(bare), [{ text: '他答应周末带她看海', kind: 'core', tags: ['约定'] }]);
  const strings = '["她说睡不着的时候想听雨声","太短"]';
  assert.deepEqual(parseDigestItems(strings).map((i) => i.text), ['她说睡不着的时候想听雨声']);
});

test('parseDigestItems：过滤噪音、去重、kind 白名单、截断', () => {
  const reply = JSON.stringify({
    items: [
      { text: '她喜欢下雨天', kind: 'core', tags: ['下雨'] },
      { text: '她喜欢下雨天。', kind: 'normal', tags: [] },
      { text: '嗯', kind: 'normal' },
      { text: '她讨厌香菜', kind: '胡说', tags: ['香菜', '吃饭', '口味', '多余'] },
      { text: '她'.repeat(300), kind: 'normal' },
    ],
  });
  const items = parseDigestItems(reply);
  assert.equal(items.length, 3, '去重 + 太短丢弃 + 超长那条仍保留（截断）');
  assert.equal(items[0].kind, 'core');
  assert.equal(items[1].kind, 'normal', '非法 kind 归 normal');
  assert.equal(items[1].tags.length, 3, 'tags 最多 3 个');
  assert.ok(items[2].text.length <= 120, 'text 截到 120 字');
  assert.deepEqual(parseDigestItems('抱歉，我无法整理'), []);
  assert.deepEqual(parseDigestItems(''), []);
});

test('parseDigestItems：条数上限', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ text: '第' + i + '条关于她的记住了的事', kind: 'normal' }));
  assert.equal(parseDigestItems(JSON.stringify({ items }), { maxItems: 4 }).length, 4);
  assert.equal(parseDigestItems(JSON.stringify({ items })).length, MEMORY_DIGEST_DEFAULTS.maxItems);
});

test('shouldDigest：关掉 / 记录太少 / 太频繁 / 没到点 / 今天已整理 / 该跑', () => {
  const now = T(2026, 11, 3, 5, 0);
  const cfg = { ...MEMORY_DIGEST_DEFAULTS, dailyAt: '04:30' };
  assert.deepEqual(shouldDigest({ now, cfg: { ...cfg, enabled: false }, messageCount: 99 }), { run: false, reason: 'disabled' });
  assert.deepEqual(shouldDigest({ now, cfg, messageCount: 2 }).reason, 'too-few-messages');
  assert.equal(shouldDigest({ now, cfg, lastRunAt: now - 3600000, messageCount: 99 }).reason, 'too-soon');
  assert.equal(shouldDigest({ now: T(2026, 11, 3, 3, 0), cfg, messageCount: 99 }).reason, 'not-yet');
  assert.equal(shouldDigest({ now, cfg: { ...cfg, dailyAt: '25:00' }, messageCount: 99 }).reason, 'bad-daily-at');
  // 今天已经整理过：这条要在最短间隔之外单独验证，所以把 minIntervalMs 关掉。
  assert.equal(shouldDigest({ now, cfg: { ...cfg, minIntervalMs: 0 }, lastRunAt: T(2026, 11, 3, 4, 31), messageCount: 99 }).reason, 'done-today');
  assert.deepEqual(shouldDigest({ now, cfg, lastRunAt: T(2026, 11, 2, 4, 31), messageCount: 99 }), { run: true, reason: 'daily' });
  // 用户作息：23:30 关机、12:00 开机。04:30 那个点在机器关着时永远不成立，
  // 所以「开机后补跑」是这条功能能不能用起来的关键，单独立一条钉住。
  const boot = T(2026, 11, 3, 12, 0);
  assert.deepEqual(
    shouldDigest({ now: boot, cfg: { ...MEMORY_DIGEST_DEFAULTS, dailyAt: '12:30' }, lastRunAt: T(2026, 11, 2, 12, 30), messageCount: 40 }),
    { run: false, reason: 'not-yet' },
    '12:00 开机、到点是 12:30：先等半小时',
  );
  assert.deepEqual(
    shouldDigest({ now: T(2026, 11, 3, 12, 31), cfg: { ...MEMORY_DIGEST_DEFAULTS, dailyAt: '12:30' }, lastRunAt: T(2026, 11, 2, 12, 30), messageCount: 40 }),
    { run: true, reason: 'daily' },
    '12:30 之后开机补跑',
  );
});

test('dailyOccurrence：当天 04:30，跨天跟着走', () => {
  assert.equal(dailyOccurrence(T(2026, 11, 3, 23, 0), '04:30'), T(2026, 11, 3, 4, 30));
  assert.equal(dailyOccurrence(T(2026, 11, 4, 1, 7), '04:30'), T(2026, 11, 4, 4, 30));
  assert.equal(dailyOccurrence(T(2026, 11, 4, 1, 7), '4:30'), T(2026, 11, 4, 4, 30));
  assert.equal(dailyOccurrence(T(2026, 11, 4, 1, 7), 'abc'), 0);
});

test('接线：聊天记录两侧都喂、启动接着上下文重置、只写经 rememberForV2', () => {
  assert.match(BRIDGE_SRC, /from '\.\/memory-digest\.js'/);
  assert.ok(BRIDGE_SRC.includes('cfg.socialV2.memoryDigest = {'), '配置要合并默认值');
  const feeds = BRIDGE_SRC.match(/feedDigestLog\(/g) ?? [];
  assert.ok(feeds.length >= 6, `喂日志的调用点至少 6 处（2 入站 + 3 出站 + 定义），实际 ${feeds.length}`);
  assert.ok(BRIDGE_SRC.includes("feedDigestLog(key, 'user', textContent);"), '入站要记');
  assert.ok(BRIDGE_SRC.includes("feedDigestLog(key, 'assistant', part);"), '出站要记');
  assert.match(BRIDGE_SRC, /startContextReset\(\);\s*\n\s*startMemoryDigest\(\);/, '启动时要一起起来');
  assert.ok(BRIDGE_SRC.includes("rememberForV2(item.text, { kind: item.kind, source: 'digest', tags: item.tags })"), '写记忆必须走现有入口（去重/归档/落盘都在里面）');
  assert.ok(BRIDGE_SRC.includes("url.pathname === '/api/memory/digest'"), '要能手动触发与查看');
});

test('接线：她正在说话时不插进去整理；整理本身的成本有上限', () => {
  const start = BRIDGE_SRC.slice(BRIDGE_SRC.indexOf('function startMemoryDigest()'));
  const body = start.slice(0, start.indexOf('// 上下文自动重置（2026-11-03）'));
  assert.ok(body.includes('pending.has('), '有人在说话时要让路');
  assert.ok(body.includes('sessionPromises.size > 0'), '回合在跑时要让路');
  assert.ok(BRIDGE_SRC.includes('waitLearnerTurn(sessionId, 180000)'), '整理回合要有超时，不能挂死');
  assert.ok(BRIDGE_SRC.includes('DIGEST_LOG_MAX_LINES = 4000'), '日志要封顶');
  // 裁剪必须以「这次读文件的时间」为基准：用 lastRunAt 会把刚处理完的那批留下，
  // 第二天又被当成新材料再整理一遍（联调时真踩过，6 行留了 6 行）。
  assert.ok(BRIDGE_SRC.includes('trimDigestLog(startedAt)'), '裁剪基准必须是 startedAt');
  assert.ok(BRIDGE_SRC.includes('const startedAt = Date.now();'), 'runMemoryDigest 要记录开始时间');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const md = cfg.socialV2?.memoryDigest ?? {};
  assert.equal(md.enabled, true, '默认要开');
  assert.match(String(md.dailyAt), /^\d{1,2}:\d{2}$/);
  assert.ok(Number(md.maxItems) >= 1 && Number(md.maxItems) <= 12);
  assert.ok(Number(md.maxTranscriptChars) <= 20000, '一次整理读进去的聊天记录要有预算');
});
