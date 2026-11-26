// 指令层单测：19 条人话 + 归一化 + 结构化透传 + 误判反例（fix5）+ boost 不叠加（fix6）。
// 用法：node test-commands.mjs            （改后）
//       SHE_BASE=baseline node test-commands.mjs   （抽出来没动过的基线：反例是"已知误判"）
import { checker, loadImpl } from './test-harness.mjs';

const BASELINE = process.env.SHE_BASE === 'baseline';
const { parseCommand, toEvent, normalize, model } = await loadImpl(BASELINE ? './baseline/' : './');
const t = checker('test-commands' + (BASELINE ? '（改前基线）' : ''));

// 一句话 -> 期望的 {type, task}；ok:false 表示"没听懂，不动"。
const COMMON = [
  ['打开电脑看会抖音吧', { type: 'desk', task: 'douyin' }],
  ['刷抖音', { type: 'desk', task: 'douyin' }],
  ['看会短视频', { type: 'desk', task: 'douyin' }],
  ['刷会短视频', { type: 'desk', task: 'douyin' }],
  ['看看电脑', { type: 'desk', task: null }],
  ['开电脑', { type: 'desk', task: null }],
  ['玩会电脑', { type: 'desk', task: null }],
  ['去书桌那', { type: 'desk', task: null }],
  ['带我看会书桌', { type: 'desk', task: null }],
  ['让她休息', { type: 'rest', task: null }],
  ['回来躺着', { type: 'rest', task: null }],
  ['睡吧', { type: 'rest', task: null }],
  ['睡觉', { type: 'rest', task: null }],
  ['别刷了', { type: 'rest', task: null }],
  ['别刷抖音了', { type: 'rest', task: null }],
  ['关机吧', { type: 'rest', task: null }],
  ['算了不看了', { type: 'rest', task: null }],
  ['停一下', { type: 'rest', task: null }],
  ['看手机', { type: 'phone', task: null }],
  ['回个消息', { type: 'phone', task: null }],
  ['QQ 来消息了', { type: 'phone', task: null }],
];

for (const [text, want] of COMMON) {
  const got = parseCommand(text, model);
  t.ok(got.ok, 'ok: ' + text, JSON.stringify(got));
  t.eq([got.type, got.task], [want.type, want.task], '意图: ' + text);
}

// 误判反例（fix5）：宁可漏判，不要误判 —— 这几个必须"没听懂"，绝不能让她走开。
const MISPARSED = ['帮我看看这句话', '我回来了', '睡不着', '不要打开电脑'];
for (const text of MISPARSED) {
  const got = parseCommand(text, model);
  if (BASELINE) {
    // 基线里这四个确实被判成 desk/rest，这就是 fix5 要修的东西。
    t.ok(got.ok && (got.type === 'desk' || got.type === 'rest'), '基线复现误判: ' + text, JSON.stringify(got));
  } else {
    t.ok(!got.ok || (got.type !== 'desk' && got.type !== 'rest'), '不得判成 desk/rest: ' + text, JSON.stringify(got));
  }
}

// boost 叠加（fix6）：同一意图的多条 boost 只取最高一次。
const douyin = parseCommand('打开电脑看会抖音吧', model);
t.eq([douyin.type, douyin.task], ['desk', 'douyin'], '带任务的指令不能被普通 desk 压过');
if (BASELINE) {
  t.eq(douyin.score, 2, '基线：boost 叠加后 score=2（"电脑"与"开电脑"各 0.5）');
} else {
  t.eq(douyin.score, 1.5, 'boost 不再叠加：抖音 1 + 最高 boost 0.5 = 1.5');
  const boosts = douyin.matched.filter(w => String(w).startsWith('+'));
  t.ok(boosts.length >= 1, 'matched 里能看到命中的 boost 词（诊断用，不参与计分）', 'boosts=' + JSON.stringify(boosts));
  t.eq(douyin.score - 1, 0.5, '两条 boost 加起来仍只算 0.5 分');
}

// 归一化：小写 + 去所有空格标点。
t.eq(normalize('  QQ 来消息了！'), 'qq来消息了', '归一化');
t.eq(normalize('打开电脑，看会抖音吧。'), '打开电脑看会抖音吧', '归一化去标点');

// 听不懂 / 空串：如实 ok:false，不动。
t.ok(!parseCommand('', model).ok, '空串 -> ok:false');
t.ok(!parseCommand('今天天气不错', model).ok, '无关的话 -> ok:false');

// 结构化事件原样透传，不走词表。
const structured = parseCommand({ type: 'desk', task: 'douyin' }, model);
t.eq([structured.ok, structured.type, structured.task, structured.structured], [true, 'desk', 'douyin', true], '结构化透传');
t.eq(toEvent(parseCommand('让她休息', model)), { type: 'rest', task: null, label: '回床上休息', text: '让她休息' }, 'toEvent 形状');
t.eq(toEvent(parseCommand('今天天气不错', model)), null, '听不懂 -> toEvent null');

// 词表体检：过短/过泛的词不该留在 any 里（fix5）。
const intents = model.commands.intents;
const flatAny = intents.flatMap(i => i.any || []);
if (!BASELINE) {
  for (const w of ['看看', '回来', '睡', '待着']) {
    t.ok(!flatAny.includes(w), 'any 里不应再有泛词: ' + w);
  }
}

process.exit(t.report() ? 1 : 0);
