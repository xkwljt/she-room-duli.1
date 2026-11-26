// 长期记忆（src/growth.js）的离线单测。
// 守三件事：①回忆强化不能变成「永久地板」把新记忆挤出去 ②预算真的按条数/字数生效、
// 超长条目只跳过不挡路 ③没塞进预算的条目要留一行可检索的索引，且索引单独封顶。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  KIND_RULES,
  MEMORY_CONFLICT_SIMILARITY,
  MEMORY_DEDUP_SIMILARITY,
  MEMORY_INDEX_MAX_CHARS,
  addMemory,
  bigramSimilarity,
  bigrams,
  buildMemoryBlock,
  emptyMemoryState,
  isFaded,
  memoryIndexLine,
  memoryOpposition,
  normalizeMemoryState,
  pruneMemories,
  scoreMemory,
  searchMemories,
} from '../src/growth.js';

const DAY = 86400000;

function item({ id, text, kind = 'normal', hit = 0, ageDays = 0, tags = [] } = {}) {
  const at = Date.now() - ageDays * DAY;
  return { id: id ?? text, text, kind, tags, createdAt: at, lastHitAt: at, hitCount: hit };
}

test('新记忆的分数就是它那一档的底分', () => {
  assert.equal(scoreMemory(item({ text: 'a', kind: 'normal' })).toFixed(3), '1.500');
  assert.equal(scoreMemory(item({ text: 'b', kind: 'core' })).toFixed(3), '3.000');
  assert.equal(scoreMemory(item({ text: 'c', kind: 'trivia' })).toFixed(3), '0.800');
});

test('回忆强化也随时间衰减：命中无数次也不再有永久地板', () => {
  const now = Date.now();
  const old = item({ text: 'a', hit: 233, ageDays: 200 });
  const fresh = item({ text: 'b', hit: 0 });
  assert.ok(
    scoreMemory(old, now) < scoreMemory(fresh, now),
    '被命中 233 次但 200 天没再提起的普通记忆，分数必须低于一条全新的普通记忆'
  );
  // 旧实现在这里会被 reinforce 的固定 1.60 顶住，永远比 1.5 高的那一档更靠前。
  assert.notEqual(KIND_RULES.normal.halfLifeDays, Infinity);
});

test('core 永不衰减（它靠 TTL/半衰期同时为 Infinity 保住位置）', () => {
  const now = Date.now();
  const a = item({ text: 'a', kind: 'core', hit: 5, ageDays: 5000 });
  const b = item({ text: 'b', kind: 'core', hit: 5 });
  assert.equal(scoreMemory(a, now).toFixed(6), scoreMemory(b, now).toFixed(6));
  assert.equal(isFaded(a, now), false);
});

test('普通记忆超过 TTL 会被判为淡忘，trivia 更早', () => {
  const now = Date.now();
  assert.equal(isFaded(item({ text: 'a', ageDays: KIND_RULES.normal.ttlDays + 1 }), now), true);
  // 强化过的普通记忆能撑到 TTL 附近；没被强化过的会先因为分数过低淡忘（约 166 天）。
  assert.equal(isFaded(item({ text: 'b', hit: 4, ageDays: KIND_RULES.normal.ttlDays - 1 }), now), false);
  assert.equal(isFaded(item({ text: 'd', hit: 0, ageDays: KIND_RULES.normal.ttlDays - 1 }), now), true);
  assert.equal(isFaded(item({ text: 'c', kind: 'trivia', ageDays: KIND_RULES.trivia.ttlDays + 1 }), now), true);
});

test('预算按字数生效，超长条目跳过而不是挡死后面的短条目', () => {
  const state = normalizeMemoryState({
    items: [
      item({ text: '很'.repeat(150), hit: 9 }),
      item({ text: '短的', hit: 0 }),
      item({ text: '也很短', hit: 0 }),
    ],
  });
  const out = buildMemoryBlock(state, { budgetChars: 40, limit: 20 });
  assert.ok(out.text.includes('短的'), '预算被长条目占满时，后面的短条目仍然要被注入');
  assert.equal(out.text.includes('很'.repeat(150)), false);
  assert.ok(out.picked.length >= 1);
});

test('条数上限生效', () => {
  const items = Array.from({ length: 30 }, (_, i) => item({ text: '第' + i + '条', hit: 30 - i }));
  const out = buildMemoryBlock(normalizeMemoryState({ items }), { budgetChars: 1600, limit: 5 });
  assert.equal(out.picked.length, 5);
});

test('注入后回写强化计数（changed=true 才让调用方存盘）', () => {
  const state = normalizeMemoryState({ items: [item({ text: '小蛋糕约定', hit: 2 })] });
  const out = buildMemoryBlock(state, { budgetChars: 1600 });
  assert.equal(out.changed, true);
  assert.equal(state.items[0].hitCount, 3);
});

test('没塞进预算的条目留一行 tag 索引，且不超过封顶字数', () => {
  const items = [
    item({ text: '正文占位一', hit: 9 }),
    item({ text: '房间的窗', hit: 1, tags: ['房间', '窗'] }),
    item({ text: '养鱼开销', hit: 1, tags: ['抖音'] }),
  ];
  const out = buildMemoryBlock(normalizeMemoryState({ items }), { budgetChars: 40, limit: 1 });
  assert.equal(out.leftover, 2);
  assert.ok(out.text.includes('【你还想不起来的】'), '有条目被预算跳过时必须出现索引行');
  assert.ok(out.text.includes('房间'));
  assert.ok(out.text.includes('qq_recall'));
  const indexLine = out.text.split('\n').find((l) => l.startsWith('【你还想不起来的】'));
  assert.ok(indexLine.length <= MEMORY_INDEX_MAX_CHARS, '索引行 ' + indexLine.length + ' 字超过封顶');
});

test('全部条目都注入时不出索引行（空索引不占字数）', () => {
  const out = buildMemoryBlock(normalizeMemoryState({ items: [item({ text: '只有这一条' })] }), { budgetChars: 1600 });
  assert.equal(out.leftover, 0);
  assert.equal(out.text.includes('【你还想不起来的】'), false);
});

test('索引行对空列表/超多 tag 都 fail-closed', () => {
  assert.equal(memoryIndexLine([]), '');
  assert.equal(memoryIndexLine(undefined), '');
  const many = Array.from({ length: 40 }, (_, i) => item({ text: 't' + i, tags: ['标签' + i] }));
  const line = memoryIndexLine(many, 60);
  assert.ok(line.length <= 60, line.length + ' 字超过给定上限');
});

test('索引提示指向的工具真的存在（qq_recall 在工具目录里）', () => {
  const repo = path.resolve(import.meta.dirname, '..');
  const cfg = JSON.parse(fs.readFileSync(path.join(repo, 'config.json'), 'utf8'));
  assert.equal(cfg.socialV2?.tools?.growth, true, '索引行让她去调 qq_recall，工具必须是开着的');
  const src = fs.readFileSync(path.join(repo, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  assert.ok(src.includes("'qq_recall'") || src.includes('"qq_recall"'), 'qq_recall 必须在 MCP 工具清单里');
});

test('真实配置：预算已从 700 提到 1600，条数同步提到 20', () => {
  const repo = path.resolve(import.meta.dirname, '..');
  const cfg = JSON.parse(fs.readFileSync(path.join(repo, 'config.json'), 'utf8'));
  assert.ok(cfg.socialV2.memory.budgetChars >= 1600, '配置里的 budgetChars 应该 >= 1600');
  assert.ok(cfg.socialV2.memory.limit >= 20, '配置里的 limit 应该 >= 20');
});

// ---------------------------------------------------------------------------
// 相似度治理（2026-10-30 借鉴 memory-brain 的字符二元组思路，公式自己实现）
// 守三件事：①重述不该记两遍 ②一正一反要留新弃旧、旧的不能继续被注入
// ③被淡忘/被改写的旧条目先归档再消失，而不是被定时器直接抹掉。

test('二元组相似度：相同为 1、无关为 0、重述过线、真记忆互不干扰', () => {
  assert.equal(bigramSimilarity('我有一扇窗', '我有一扇窗'), 1);
  assert.equal(bigramSimilarity('小蛋糕', '养鱼开销'), 0);
  assert.deepEqual(bigrams('a b，c'), ['ab', 'bc']);
  const reword = bigramSimilarity('我有一扇能看见下雨的窗', '我想要一扇能看见外面下雨的窗');
  assert.ok(reword >= MEMORY_DEDUP_SIMILARITY, `重述对相似度 ${reword.toFixed(3)} 应当 >= 去重门槛`);
  // 她真实的记忆之间不该互相吃掉：同一主题（房间/窗 与 窗外天气）也只有 0.184。
  const real = normalizeMemoryState(
    JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'state', 'memory.json'), 'utf8'))
  );
  let worst = 0;
  for (let i = 0; i < real.items.length; i += 1) {
    for (let j = i + 1; j < real.items.length; j += 1) {
      worst = Math.max(worst, bigramSimilarity(real.items[i].text, real.items[j].text));
    }
  }
  assert.ok(worst < MEMORY_DEDUP_SIMILARITY, `真实记忆两两最高 ${worst.toFixed(3)}，去重门槛却只有 ${MEMORY_DEDUP_SIMILARITY}`);
});

test('一正一反能认出来（喜欢/讨厌、会/不会、X/不X）', () => {
  assert.equal(memoryOpposition('他喜欢下雨天', '他讨厌下雨天'), '喜欢/讨厌');
  assert.equal(memoryOpposition('他会画画', '他不会画画'), '会/不会');
  assert.equal(memoryOpposition('他喜欢安静', '他喜欢热闹'), null, '没有反义关系的不该判成冲突');
});

test('同一件事换个说法：不新增，只把已有那条强化一次', () => {
  let state = addMemory(emptyMemoryState(), { text: '我有一扇能看见下雨的窗', tags: ['窗'] }).state;
  const before = state.items.length;
  const out = addMemory(state, { text: '我想要一扇能看见外面下雨的窗', tags: ['窗'] });
  assert.equal(out.added, false);
  assert.equal(out.reinforced, true);
  assert.equal(out.reason, 'near-duplicate');
  assert.equal(out.state.items.length, before, '重述不该多出一条记忆');
  assert.equal(out.state.items[0].hitCount, 1);
});

test('一正一反：旧版本打上「已被改写」、不再注入，新版本进来', () => {
  let state = addMemory(emptyMemoryState(), { text: '他喜欢下雨天，说雨声让人安静', tags: ['下雨'] }).state;
  const out = addMemory(state, { text: '他讨厌下雨天，说下雨很烦', tags: ['下雨'] });
  assert.equal(out.added, true);
  assert.equal(out.superseded.length, 1);
  state = out.state;
  const old = state.items.find((it) => it.text.includes('喜欢'));
  const fresh = state.items.find((it) => it.text.includes('讨厌'));
  assert.ok(old.supersededAt, '旧版本必须留下被改写的时间');
  assert.equal(old.supersededBy, fresh.id);
  const block = buildMemoryBlock(state, { budgetChars: 1600 });
  assert.equal(block.text.includes('他喜欢下雨天'), false, '旧结论不该被继续注入');
  assert.ok(block.text.includes('他讨厌下雨天'));
  // 但旧版本不该凭空消失：只给关键词时仍能搜到（排在后面）。
  const hits = searchMemories(state.items, '下雨天');
  assert.ok(hits.some((it) => it.text.includes('他喜欢下雨天')), '被改写的旧版本仍然搜得到');
});

test('被淡忘的条目从 pruneMemories 里交出来（给归档用），不是静默丢弃', () => {
  const now = Date.now();
  const faded = { ...item({ text: '早就忘了的事', ageDays: KIND_RULES.normal.ttlDays + 5 }) };
  const alive = item({ text: '还记得的事' });
  const out = pruneMemories([faded, alive], now);
  assert.equal(out.removed, 1);
  assert.equal(out.dropped.length, 1);
  assert.equal(out.dropped[0].text, '早就忘了的事');
  assert.equal(out.items.length, 1);
});

test('检索：关键词全不中的意译问法也能捞到（靠相似度）', () => {
  const state = normalizeMemoryState({
    items: [
      item({ text: '10月27日中午他跟我说：要给我那间屋子窗外的景色接上他本地的天气' }),
      item({ text: '他答应过我：等哪天人工智能进化到能给我情感和味觉触觉，他就请我吃小蛋糕' }),
    ],
  });
  const hits = searchMemories(state.items, '那间屋子外面', { limit: 5 });
  assert.ok(hits.length >= 1, '这次查询里没有任何一个原词被完整命中，但仍应召回到「那间屋子」那条');
  assert.ok(hits[0].text.includes('那间屋子'));
  // 负例：库里没有的事，不该硬凑一条出来。
  assert.equal(searchMemories(state.items, '他养的猫叫什么', { limit: 5 }).length, 0);
});

test('评估集本身可用：格式合法、脚本跑得通、结果不倒退', () => {
  const repo = path.resolve(import.meta.dirname, '..');
  const evalFile = path.join(repo, 'state', 'memory-eval.jsonl');
  assert.ok(fs.existsSync(evalFile), 'state/memory-eval.jsonl 必须存在（评估集）');
  const rows = fs
    .readFileSync(evalFile, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  assert.ok(rows.length >= 12, `评估集只有 ${rows.length} 条，太少说明不了问题`);
  for (const row of rows) {
    assert.equal(typeof row.query, 'string');
    assert.ok(Array.isArray(row.expect), 'expect 必须是数组（空数组 = 负例）');
  }
  assert.ok(rows.some((r) => !r.expect.length), '评估集里必须有负例，否则召回门槛只会一路放松');
  const run = spawnSync(process.execPath, [path.join(repo, 'scripts', 'eval-memory.mjs')], { encoding: 'utf8' });
  assert.equal(run.status, 0, `评估集有失败用例：\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /recall@1 100%/);
});

test('旧条目真的被归档：bridge.js 两个清理点都走 archiveMemoryItems', () => {
  const repo = path.resolve(import.meta.dirname, '..');
  const src = fs.readFileSync(path.join(repo, 'src', 'bridge.js'), 'utf8');
  assert.match(src, /const MEMORY_ARCHIVE_FILE = path\.join\(STATE_DIR, 'memory-archive\.jsonl'\)/);
  assert.match(src, /function archiveMemoryItems\(/, '归档函数必须存在');
  const calls = src.match(/archiveMemoryItems\(/g) ?? [];
  assert.ok(calls.length >= 3, `archiveMemoryItems 只被调用了 ${calls.length - 1} 次（启动清理/写入时裁剪/改写 三处都要）`);
  assert.match(src, /archiveMemoryItems\(pruned\.dropped, 'faded-or-over-cap'\)/);
  assert.match(src, /archiveMemoryItems\(out\.superseded, 'superseded'\)/);
});

test('真提示词集成：被改写的旧版本不再出现在唤醒提示词里', async () => {
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  const now = Date.now();
  const memory = {
    version: 1,
    updatedAt: now,
    items: [
      { id: 'm_old', text: '他喜欢下雨天，说雨声让人安静', kind: 'normal', source: 'self', tags: ['下雨'], createdAt: now - 86400000, lastHitAt: now - 86400000, hitCount: 0, supersededAt: now, supersededBy: 'm_new', supersededReason: 'conflict:喜欢/讨厌' },
      { id: 'm_new', text: '他讨厌下雨天，说下雨很烦', kind: 'normal', source: 'self', tags: ['下雨'], createdAt: now, lastHitAt: now, hitCount: 0 },
    ],
  };
  const h = await bridgeHarness({ config: { ownerQQ: 10001 }, files: { 'state/memory.json': memory } });
  try {
    const prompt = h.buildWakePromptV2('private:10001', 'atMention');
    assert.match(prompt, /【你记得的事】/, '记忆块仍然要进提示词');
    assert.ok(prompt.includes('他讨厌下雨天'), '新版本要在');
    assert.ok(!prompt.includes('他喜欢下雨天'), '被改写的旧版本不能继续注入，否则她会自相矛盾');
  } finally {
    await h.close();
  }
});

test('端到端：启动时被淡忘的记忆落进 memory-archive.jsonl，而不是消失', async () => {
  const { bridgeHarness } = await import('./audit-bridge-harness.mjs');
  const now = Date.now();
  const fadedAt = now - 400 * 86400000;
  const memory = {
    version: 1,
    updatedAt: now,
    items: [
      { id: 'm_gone', text: '很久以前说过的一件小事', kind: 'trivia', source: 'self', tags: ['旧事'], createdAt: fadedAt, lastHitAt: fadedAt, hitCount: 0 },
      { id: 'm_keep', text: '还记得的事', kind: 'normal', source: 'self', tags: [], createdAt: now, lastHitAt: now, hitCount: 0 },
    ],
  };
  const h = await bridgeHarness({ config: { ownerQQ: 10001 }, files: { 'state/memory.json': memory } });
  try {
    const archivePath = path.join(h.temp, 'state', 'memory-archive.jsonl');
    assert.ok(fs.existsSync(archivePath), '启动整理必须把淡忘的条目写进归档文件');
    const rows = fs.readFileSync(archivePath, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].text, '很久以前说过的一件小事');
    assert.equal(rows[0].reason, 'faded-or-over-cap');
    assert.ok(rows[0].atIso, '归档要带可读时间戳');
    const kept = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'memory.json'), 'utf8'));
    assert.equal(kept.items.length, 1, 'memory.json 里只剩还活着的');
  } finally {
    await h.close();
  }
});
