/**
 * 动作语义层测试：一条素材都不能漏、一条动作都不能「没有理由地演」。
 *   node test-pet-actions.mjs
 */
import fs from 'node:fs';
import { petPluginDir } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATALOG_PATH, EMOTIONS, NEEDS, POOLS, loadCatalog, readPluginClips, validateCatalog,
  computeFacts, evalGate, gateAction, planNext, whatOf, seasonOf, groupByNeed
} from './pet-actions.mjs';

let pass = 0; let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
};

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_CFG = path.join(petPluginDir(), 'assets', 'config.jsonc');
const catalog = loadCatalog();
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const actMap = model?.petLink?.actMap || {};
const modes = Object.keys(actMap).filter((k) => !k.startsWith('_'));
const byClip = new Map(catalog.actions.map((a) => [a.clip, a]));

const ctxOf = (over = {}) => {
  const { facts, ...rest } = over;
  return {
    carrier: 'desk', idleSec: 900, energy: 0.9, mood: 60, hourCount: 0,
    sinceLastActSec: 3600, recentClips: [], recentPools: [],
    now: new Date('2026-07-15T15:00:00'),
    facts: { weather: 'clear', ...(facts || {}) },
    ...rest
  };
};
const fixed = () => 0.5;   // 固定抖动，结果可复现

// ── 1. 与真实素材逐条对齐 ───────────────────────────────────────────
console.log('\n[1] 106 条素材一条不多一条不少');
const groups = readPluginClips(PLUGIN_CFG);
const realClips = Object.values(groups).flat();
ok('插件素材解析出 106 条', realClips.length === 106, String(realClips.length));
ok('素材名无重复', new Set(realClips).size === realClips.length);
ok('语义表条数 = 素材数', catalog.actions.length === realClips.length, `${catalog.actions.length} vs ${realClips.length}`);
const v = validateCatalog(catalog, { clips: realClips, modes });
ok('语义表校验通过（无编造 / 无遗漏 / 字段齐全）', v.ok, v.errors.slice(0, 6).join(' ｜ '));
ok('每个池的条数和插件配置一致',
  POOLS.every((p) => (groups[p] || []).length === catalog.actions.filter((a) => a.pool === p).length),
  POOLS.filter((p) => (groups[p] || []).length !== catalog.actions.filter((a) => a.pool === p).length).join(','));

// ── 2. 语义完整度 ──────────────────────────────────────────────────
console.log('\n[2] 每条都有明确含义');
ok('每条都写了「画面上在做什么」', catalog.actions.every((a) => a.does && a.does.length >= 6));
ok('每条都写了「不适用场景」', catalog.actions.every((a) => a.notWhen && a.notWhen.length >= 6));
ok('每条 tell 都以「我」开头（进得了 recent 行）', catalog.actions.every((a) => a.tell.startsWith('我')));
ok('11 种情绪每种都有动作在表达',
  EMOTIONS.every((e) => catalog.actions.some((a) => a.emotion === e)),
  EMOTIONS.filter((e) => !catalog.actions.some((a) => a.emotion === e)).join(','));
ok('notWhen 各不相同（不是复制粘贴的套话）',
  new Set(catalog.actions.map((a) => a.notWhen)).size > catalog.actions.length * 0.9,
  `${new Set(catalog.actions.map((a) => a.notWhen)).size}/${catalog.actions.length}`);

// ── 3. 自主权的边界 ────────────────────────────────────────────────
console.log('\n[3] 哪些能自己演、哪些只能被动');
const autoList = catalog.actions.filter((a) => a.auto);
const manual = catalog.actions.filter((a) => !a.auto);
ok('被动动作（不许自己演）都写了 mode 或明确属于事件类',
  manual.every((a) => a.mode || ['idle', 'clicks', 'drag', 'balance', 'workStatus', '文字', '小动作', '时节', '吃什么', '玩耍', 'whisper'].includes(a.pool)),
  manual.filter((a) => !a.mode && !['idle', 'clicks', 'drag', 'balance', 'workStatus', '文字', '小动作', '时节', '吃什么', '玩耍', 'whisper'].includes(a.pool)).map((a) => a.clip).join(','));
ok('自主动作都有 need（能说出「为什么」）', autoList.every((a) => NEEDS.includes(a.need)));
ok('自主动作没有 gate=never 的自相矛盾', !autoList.some((a) => a.gate === 'never'));
ok('需要外部事实的动作（world）都绑了事实条件',
  autoList.filter((a) => a.props === 'world').every((a) => /season:|festival:|meal:|weather:|clear|snow|cold|hot|gift|birthday/.test(a.gate)),
  autoList.filter((a) => a.props === 'world' && !/season:|festival:|meal:|weather:|clear|snow|cold|hot|gift|birthday/.test(a.gate)).map((a) => a.clip).join(','));
ok('每个需求下至少 3 条动作',
  NEEDS.every((n) => autoList.filter((a) => a.need === n).length >= 3),
  NEEDS.map((n) => n + ':' + autoList.filter((a) => a.need === n).length).join(' '));
ok('点击回应里 4 条纯被动 + 「元气挥手」兼作招手可自主',
  catalog.actions.filter((a) => a.pool === 'clicks' && !a.auto).length === 4
  && byClip.get('点击回应-元气挥手').auto === true);

// ── 4. 闸门求值 ────────────────────────────────────────────────────
console.log('\n[4] 闸门按事实开关');
const summer = computeFacts(ctxOf({ now: new Date('2026-07-15T15:00:00') }));
const winter = computeFacts(ctxOf({ now: new Date('2026-01-10T15:00:00') }));
const midnight = computeFacts(ctxOf({ now: new Date('2026-07-15T02:00:00') }));
const morning = computeFacts(ctxOf({ now: new Date('2026-07-15T07:30:00') }));
ok('季节算对（7 月=夏，1 月=冬）', summer.season === 'summer' && winter.season === 'winter');
ok('seasonOf 四季都对', ['2026-04-01', '2026-07-01', '2026-10-01', '2026-12-01']
  .map((d) => seasonOf(new Date(d).getMonth() + 1)).join(',') === 'spring,summer,autumn,winter');
ok('夏天不放堆雪人', evalGate('season:winter|snow', summer) === false);
ok('冬天放堆雪人', evalGate('season:winter|snow', winter) === true);
ok('「或」生效：season:winter|snow 在冬天成立', evalGate('season:winter|snow', winter));
ok('「且」生效：clearWeather&quiet&mood:>=55 三缺一即不成立',
  evalGate('clearWeather&quiet&mood:>=55', computeFacts(ctxOf({ idleSec: 5 }))) === false);
ok('深夜判定 02:00', midnight.night === true);
ok('早晨判定 07:30', morning.morning === true && morning.meal === '早');
ok('饭点：中午 12:00 = 午', computeFacts(ctxOf({ now: new Date('2026-07-15T12:00:00') })).meal === '午');
ok('mood:>=50 在 mood=60 成立、在 mood=40 不成立',
  evalGate('mood:>=50', computeFacts(ctxOf({ mood: 60 }))) && !evalGate('mood:>=50', computeFacts(ctxOf({ mood: 40 }))));
ok('事件名当闸门：praised 只在事件列表里成立',
  evalGate('praised', computeFacts(ctxOf({ facts: { events: ['praised'] } }))) &&
  !evalGate('praised', computeFacts(ctxOf({ facts: { events: [] } }))));
ok('农历节日不自己猜：fact 里没有就不成立',
  evalGate('festival:中秋', computeFacts(ctxOf({ facts: { festivals: [] } }))) === false);
ok('外部给了中秋就成立', evalGate('festival:中秋', computeFacts(ctxOf({ facts: { festivals: ['中秋'] } }))));
ok('公历节日内置（圣诞 12/25）', evalGate('festival:圣诞', computeFacts(ctxOf({ now: new Date('2026-12-25T15:00:00') }))));
ok('认不出的闸门一律当不成立', evalGate('whatever:xx', summer) === false);

// ── 5. 单条动作拦不拦 ──────────────────────────────────────────────
console.log('\n[5] 单条动作的四道闸');
const dance = byClip.get('优雅女仆舞');
const snowman = byClip.get('堆雪人');
const tail = byClip.get('用鲸鱼尾巴拍打地面');
const yawn = byClip.get('哈欠连天');
ok('夏天拦下堆雪人', gateAction(snowman, ctxOf()).ok === false);
ok('冬天放行堆雪人', gateAction(snowman, ctxOf({ now: new Date('2026-01-10T15:00:00') })).ok === true);
ok('精力 0.2 时拦下跳舞', gateAction(dance, ctxOf({ energy: 0.2 })).blockedBy?.startsWith('energy'));
ok('深夜拦下跳舞（不是「累了才不跳」，是作息）',
  gateAction(dance, ctxOf({ now: new Date('2026-07-15T02:00:00') })).blockedBy === 'night-energy');
ok('他正忙时拦下「朝他演」的动作', gateAction(dance, ctxOf({ workStatus: 'working' })).blockedBy === 'busy-him');
ok('心情好又没有由头时，拦下闹脾气（无端发火）', gateAction(tail, ctxOf({ mood: 80 })).ok === false);
ok('被冷落时可以闹脾气', gateAction(tail, ctxOf({ mood: 80, facts: { events: ['ignored'] } })).ok === true);
ok('心情低谷时不演「喜」', gateAction(byClip.get('轻快摇摆舞'), ctxOf({ mood: 25 })).ok === false);
ok('拦下时说得清是哪一道闸',
  typeof gateAction(byClip.get('轻快摇摆舞'), ctxOf({ mood: 25 })).blockedBy === 'string');
ok('深夜只做低耗：哈欠可以', gateAction(yawn, ctxOf({ now: new Date('2026-07-15T02:00:00'), energy: 0.9 })).ok === true);
ok('被动动作永远不自主', gateAction(byClip.get('点击回应-开心跃动'), ctxOf()).blockedBy === 'manual-only');

// ── 6. 整体调度 ────────────────────────────────────────────────────
console.log('\n[6] 什么时候她才能自己动');
ok('不在桌面上 → 不演', planNext(catalog, ctxOf({ carrier: 'room' }), fixed).skip === 'not-on-desk');
ok('这一小时额度用完 → 不演', planNext(catalog, ctxOf({ hourCount: 6 }), fixed).skip === 'budget');
ok('刚演完 → 不演', planNext(catalog, ctxOf({ sinceLastActSec: 10 }), fixed).skip === 'gap');
ok('刚说完话（45 秒内）不会自己找事做',
  planNext(catalog, ctxOf({ idleSec: 5, energy: 0.9, facts: { events: ['praised'] } }), fixed).skip === 'not-alone');
const p = planNext(catalog, ctxOf(), fixed);
ok('正常情况下能挑出一个动作', Boolean(p.clip), JSON.stringify(p).slice(0, 120));
ok('挑出来的动作一定带「因为…所以…」', typeof p.why === 'string' && p.why.startsWith('我') && p.why.length > 8, p.why);
ok('挑出来的动作一定是自主动作', byClip.get(p.clip)?.auto === true);
ok('why 里用的就是这条动作的意思',
  p.why.includes(whatOf(byClip.get(p.clip))), p.why + ' ⊃ ' + whatOf(byClip.get(p.clip)));

const night = planNext(catalog, ctxOf({ now: new Date('2026-07-15T02:30:00'), idleSec: 2400 }), fixed);
ok('深夜只会歇着 / 发呆（低耗）',
  !night.clip || (byClip.get(night.clip).energy === 'low' && ['rest', 'bore'].includes(byClip.get(night.clip).need)),
  night.clip + ' ' + byClip.get(night.clip)?.need);

// ── 7. 大规模抽样：不许穿帮、不许语义漂移 ────────────────────────────
console.log('\n[7] 2000 次模拟（按季节 / 心情 / 时段各抽）');
const runs = { summer: [], winter: [], midnight: [], lowMood: [], highMood: [] };
for (let i = 0; i < 400; i += 1) {
  runs.summer.push(planNext(catalog, ctxOf({ idleSec: 600 + i * 3 }), Math.random));
  runs.winter.push(planNext(catalog, ctxOf({ now: new Date('2026-01-10T15:00:00'), idleSec: 600 + i * 3 }), Math.random));
  runs.midnight.push(planNext(catalog, ctxOf({ now: new Date('2026-07-15T02:30:00'), idleSec: 600 + i * 3 }), Math.random));
  runs.lowMood.push(planNext(catalog, ctxOf({ mood: 20, idleSec: 600 + i * 3 }), Math.random));
  runs.highMood.push(planNext(catalog, ctxOf({ mood: 90, idleSec: 600 + i * 3 }), Math.random));
}
const clipsOf = (arr) => arr.filter((r) => r.clip).map((r) => r.clip);
const uniq = (arr) => [...new Set(arr)];

const summerClips = clipsOf(runs.summer);
ok('夏天 400 抽里没有一次堆雪人 / 涮火锅 / 大闸蟹',
  !summerClips.some((c) => ['堆雪人', '涮火锅', '吃大闸蟹', '吃糖葫芦'].includes(c)),
  summerClips.filter((c) => ['堆雪人', '涮火锅', '吃大闸蟹', '吃糖葫芦'].includes(c)).join(','));
ok('夏天也不会冒农历节日动作（端午/中秋/春节）',
  !summerClips.some((c) => ['吃粽子', '中秋赏月吃月饼', '收红包', '舞狮头'].includes(c)));
ok('深夜 400 抽全在 low/rest/bore 里',
  clipsOf(runs.midnight).every((c) => {
    const a = byClip.get(c);
    return a.energy === 'low' && ['rest', 'bore'].includes(a.need);
  }));
ok('心情 20 时不会演「喜」「娇」',
  !clipsOf(runs.lowMood).some((c) => ['喜', '娇'].includes(byClip.get(c).emotion)),
  uniq(clipsOf(runs.lowMood).filter((c) => ['喜', '娇'].includes(byClip.get(c).emotion))).join(','));
ok('心情 90 且无负面事件时不会闹脾气',
  !clipsOf(runs.highMood).some((c) => ['闷', '怒'].includes(byClip.get(c).emotion)),
  uniq(clipsOf(runs.highMood).filter((c) => ['闷', '怒'].includes(byClip.get(c).emotion))).join(','));
ok('不集中在少数几条（400 抽至少 25 种不同动作）', uniq(summerClips).length >= 25, String(uniq(summerClips).length));
ok('也不会均匀到「什么都演」（单条最多不超 12%）',
  Math.max(...Object.values(summerClips.reduce((m, c) => { m[c] = (m[c] || 0) + 1; return m; }, {}))) <= summerClips.length * 0.12);

// ── 8. 不重复与同池上限 ────────────────────────────────────────────
console.log('\n[8] 刚演过的不会再演');
const repeated = planNext(catalog, ctxOf({ recentClips: ['原地专心玩魔方', '照镜子', '下五子棋'] }), fixed);
ok('最近演过的不会重播', !['原地专心玩魔方', '照镜子', '下五子棋'].includes(repeated.clip), repeated.clip);
const poolCapped = planNext(catalog, ctxOf({ recentPools: ['玩耍', '玩耍'] }), fixed);
ok('同一个池连着两次后不再给第三次', poolCapped.pool !== '玩耍', poolCapped.pool || poolCapped.skip);

// ── 9. 每个自主动作都真的能演出来（不是被闸门锁死） ────────────────────
console.log('\n[9] 自主动作不是摆设');
const loose = [
  ctxOf({ now: new Date('2026-01-10T12:00:00'), idleSec: 3000, energy: 1, mood: 60, facts: { weather: 'snow', festivals: ['春节', '中秋', '端午', '元宵', '腊八', '重阳', '七夕', '清明', '万圣', '冬至'], events: ['praised', 'gift', 'task'] } }),
  ctxOf({ now: new Date('2026-07-15T12:00:00'), idleSec: 3000, energy: 1, mood: 60, facts: { weather: 'hot', festivals: ['春节', '中秋', '端午', '元宵', '腊八', '重阳', '七夕', '清明', '万圣', '冬至'], events: ['praised', 'gift', 'task'] } }),
  ctxOf({ now: new Date('2026-10-15T12:00:00'), idleSec: 3000, energy: 1, mood: 60, facts: { weather: 'clear', festivals: ['春节', '中秋', '端午', '元宵', '腊八', '重阳', '七夕', '清明', '万圣', '冬至'], events: ['praised', 'gift', 'task'] } }),
  ctxOf({ now: new Date('2026-04-15T12:00:00'), idleSec: 3000, energy: 1, mood: 60, facts: { weather: 'clear', festivals: ['春节', '中秋', '端午', '元宵', '腊八', '重阳', '七夕', '清明', '万圣', '冬至'], events: ['praised', 'gift', 'task'] } }),
  ctxOf({ now: new Date('2026-04-15T02:00:00'), idleSec: 3000, energy: 0.2, mood: 30, facts: { weather: 'rain', events: ['ignored'] } }),
  ctxOf({ now: new Date('2026-04-15T09:00:00'), idleSec: 3000, energy: 0.9, mood: 80, workStatus: 'working', facts: { weather: 'clear', events: ['praised'] } }),
  ctxOf({ now: new Date('2026-04-15T18:30:00'), idleSec: 3000, energy: 0.9, mood: 40, facts: { weather: 'clear', events: ['ignored', 'lost'] } }),
  ctxOf({ now: new Date('2026-04-15T12:00:00'), idleSec: 3000, energy: 0.9, mood: 70, facts: { weather: 'clear', birthday: true, events: ['gift'] } }),
  ctxOf({ now: new Date('2026-12-25T12:00:00'), idleSec: 3000, energy: 0.9, mood: 70, facts: { weather: 'cold' } })
];
const unreachable = autoList.filter((a) => !loose.some((c) => gateAction(a, c).ok));
ok('每条自主动作至少有一种语境能演（没有死条目）', unreachable.length === 0, unreachable.map((a) => a.clip + '/' + a.gate).join(' , '));

// ── 10. 需求分布合理 ───────────────────────────────────────────────
console.log('\n[10] 需求分布');
const grouped = groupByNeed(catalog);
ok('六个需求都有动作', NEEDS.every((n) => (grouped.get(n) || []).length > 0));
ok('「无聊」最多（一个人待着是常态）',
  (grouped.get('bore') || []).length >= (grouped.get('brag') || []).length);
ok('「想他」有动作但不多（多了就烦人）',
  (grouped.get('seek') || []).length <= 20, String((grouped.get('seek') || []).length));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
console.log(`素材 ${catalog.actions.length} 条｜能自己演 ${autoList.length} 条｜只能被动 ${manual.length} 条`);
process.exit(fail ? 1 : 0);
