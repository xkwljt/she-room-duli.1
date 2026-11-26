/**
 * 桌宠动作语义层：把「随机抽一个动作」换成「先有理由，再挑一个含义对得上的动作」。
 *
 * 背景（2026-11-21）：
 *   插件原本是 animationWeights + 池内等概率乱抽。80 条随机小动作里，
 *   冬天会抽到「堆雪人」、夏天会抽到「涮火锅」、刚被冷落会抽到「可爱宅舞」——
 *   动作本身没错，错在**没有因为**。他问「你干嘛呢」，她答不出理由。
 *
 * 这套东西干三件事：
 *   1. 给 106 条素材逐条写明：画面在做什么 / 表达什么 / 什么时候能用 / 什么时候不能用；
 *   2. 把「什么时候能用」变成可执行的闸门（gate），事实不成立就不演；
 *   3. 挑动作时先算需求（无聊/累/馋/想他/想显摆/在干活），
 *      再从「满足这个需求 + 闸门都过」的动作里挑，并生成一句「因为……所以……」。
 *
 * 所有判断都是纯函数，时间由调用方传（ctx.now），可在测试里冻住。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CATALOG_PATH = path.join(HERE, 'pet-actions.json');

/** 情绪词表（固定，多一个都要先加到这里，否则校验不过）。 */
export const EMOTIONS = Object.freeze(['喜', '娇', '羞', '闷', '怒', '惊', '困', '闲', '馋', '庄', '暖']);
export const POOLS = Object.freeze(['idle', 'turn', 'drag', 'clicks', 'moves', '小动作', '玩耍', '吃什么', '时节', '文字', 'balance', 'whisper', 'workStatus']);
export const ENERGY = Object.freeze(['low', 'mid', 'high']);
export const SOCIAL = Object.freeze(['solo', 'him', 'work']);
export const PROPS = Object.freeze(['none', 'imagine', 'world']);

/** 需求：她的「想干什么」只有这六种，动作必须挂在其中一种下面。 */
export const NEEDS = Object.freeze(['bore', 'rest', 'hunger', 'seek', 'brag', 'work']);

const REQ_FIELDS = ['clip', 'pool', 'emotion', 'does', 'means', 'when', 'notWhen', 'gate', 'tell'];
const ENUM_FIELDS = { emotion: EMOTIONS, energy: ENERGY, social: SOCIAL, props: PROPS, pool: POOLS };

// ─────────────────────────────────────────────────────────────
// 读配置
// ─────────────────────────────────────────────────────────────

/** JSONC → JSON（去注释、去尾逗号）。插件配置是 JSONC，不能直接 JSON.parse。 */
export function stripJsonc(src) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 1; continue; }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/**
 * 从插件配置里抽出全部素材名（去重前的原始数组）。
 * 用途只有一个：校验我们的语义表没有编造动作、也没有漏掉动作。
 */
export function readPluginClips(configPath) {
  const cfg = JSON.parse(stripJsonc(fs.readFileSync(configPath, 'utf8')));
  const a = cfg.animations || {};
  const groups = {
    idle: a.idle || [],
    turn: a.turn || [],
    drag: a.drag || [],
    clicks: a.clicks || [],
    moves: (a.moves?.actions || []).map((x) => x.name)
  };
  for (const c of a.categories || []) groups[c.id] = c.actions || [];
  for (const [k, v] of Object.entries(a.events || {})) groups[k] = v || [];
  return groups;
}

export function loadCatalog(file = CATALOG_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ─────────────────────────────────────────────────────────────
// 校验：语义表 vs 真实素材
// ─────────────────────────────────────────────────────────────

/**
 * @param {object} catalog  pet-actions.json
 * @param {object} [opts]   { clips: Set<string>|string[], modes: string[] }
 * @returns {{ok:boolean, errors:string[], warnings:string[], stats:object}}
 */
export function validateCatalog(catalog, opts = {}) {
  const errors = [];
  const warnings = [];
  const list = Array.isArray(catalog?.actions) ? catalog.actions : null;
  if (!list) return { ok: false, errors: ['catalog.actions 不是数组'], warnings, stats: {} };

  const seen = new Map();
  for (const [i, a] of list.entries()) {
    const at = `#${i} ${a?.clip || '(无 clip)'}`;
    for (const f of REQ_FIELDS) {
      if (typeof a?.[f] !== 'string' || !a[f].trim()) errors.push(`${at}：缺字段 ${f}`);
    }
    if (typeof a?.auto !== 'boolean') errors.push(`${at}：auto 必须是布尔`);
    for (const [f, vocab] of Object.entries(ENUM_FIELDS)) {
      if (a?.[f] && !vocab.includes(a[f])) errors.push(`${at}：${f}=${a[f]} 不在词表里`);
    }
    if (a?.mode !== null && typeof a?.mode !== 'string') errors.push(`${at}：mode 必须是字符串或 null`);
    if (typeof a?.clip === 'string') {
      if (seen.has(a.clip)) errors.push(`${at}：clip 重复（另一条在 #${seen.get(a.clip)}）`);
      else seen.set(a.clip, i);
    }
    // 自主的动作必须挂在某个需求下，否则「为什么演」这一栏是空的。
    if (a?.auto === true) {
      if (!NEEDS.includes(a.need)) errors.push(`${at}：自主动作必须写 need（bore/rest/hunger/seek/brag/work）`);
      if (a?.gate === 'never') errors.push(`${at}：auto=true 但 gate=never，自相矛盾`);
      // 穿帮线：需要外部事实的动作，闸门里必须真有一条事实条件，不能只写 always/quiet。
      if (a?.props === 'world' && a?.auto === true && !/season:|festival:|meal:|weather:|snow|cold|hot|clear|gift|birthday/.test(a.gate)) {
        errors.push(`${at}：props=world 却没在 gate 里绑事实（会凭空演出穿帮）`);
      }
    }
    // 她事后说的那句话要能进 recent 行：桥接只收「我」开头的句子。
    if (typeof a?.tell === 'string' && a.tell && !a.tell.startsWith('我')) errors.push(`${at}：tell 必须以「我」开头`);
    if (typeof a?.tell === 'string' && a.tell && !/[。！？]$/.test(a.tell)) warnings.push(`${at}：tell 末尾没有句号`);
  }

  if (opts.clips) {
    const real = opts.clips instanceof Set ? opts.clips : new Set(opts.clips);
    for (const clip of seen.keys()) if (!real.has(clip)) errors.push(`语义表里的「${clip}」在插件素材里不存在`);
    for (const clip of real) if (!seen.has(clip)) errors.push(`插件素材「${clip}」没有语义条目（会掉回随机）`);
  }
  if (Array.isArray(opts.modes)) {
    const mset = new Set(opts.modes);
    for (const a of list) {
      if (a?.mode && !mset.has(a.mode)) errors.push(`#${a.clip}：mode=${a.mode} 在 actMap 里没有`);
    }
  }

  const stats = {
    total: list.length,
    auto: list.filter((a) => a.auto).length,
    manual: list.filter((a) => !a.auto).length,
    byPool: list.reduce((m, a) => { m[a.pool] = (m[a.pool] || 0) + 1; return m; }, {}),
    byNeed: list.filter((a) => a.auto).reduce((m, a) => { m[a.need] = (m[a.need] || 0) + 1; return m; }, {}),
    byEmotion: list.reduce((m, a) => { m[a.emotion] = (m[a.emotion] || 0) + 1; return m; }, {})
  };
  return { ok: errors.length === 0, errors, warnings, stats };
}

// ─────────────────────────────────────────────────────────────
// 事实与需求
// ─────────────────────────────────────────────────────────────

const clamp01 = (n) => Math.max(0, Math.min(1, n));
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

export function seasonOf(month) {
  if (month >= 3 && month <= 5) return 'spring';
  if (month >= 6 && month <= 8) return 'summer';
  if (month >= 9 && month <= 11) return 'autumn';
  return 'winter';
}

/** 固定公历节日（农历的必须由外部 facts.festivals 给，猜不准就干脆不演）。 */
const FIXED_FESTIVALS = [
  { name: '元旦', md: [1, 1], span: 1 },
  { name: '圣诞', md: [12, 25], span: 7 },
  { name: '万圣', md: [10, 31], span: 2 },
  { name: '情人节', md: [2, 14], span: 0 }
];

function fixedFestivalsOn(date) {
  const out = new Set();
  const m = date.getMonth() + 1;
  const d = date.getDate();
  for (const f of FIXED_FESTIVALS) {
    const [fm, fd] = f.md;
    if (m !== fm) continue;
    if (Math.abs(d - fd) <= f.span) out.add(f.name);
  }
  return out;
}

/**
 * 把原始上下文摊平成一组「事实」，闸门只认这些事实。
 *
 * @param {object} ctx
 *   now: Date          —— 必传，时间由调用方给（测试可冻）
 *   carrier: 'desk'|'room'
 *   idleSec: number    —— 距上次说话多久（她一个人待了多久）
 *   energy: 0..1       —— 精力
 *   mood: 0..100       —— 心情（默认 55：不特别高兴也不闷）
 *   workStatus: string|null —— thinking/working/waiting/success/error
 *   facts: { weather, festivals[], events[], gift, birthday, seenCat }
 *   hourCount, lastActAt, recentClips[], recentPools[]
 */
export function computeFacts(ctx = {}) {
  const now = ctx.now instanceof Date ? ctx.now : new Date(ctx.now ?? Date.now());
  const hour = now.getHours();
  const minutes = hour * 60 + now.getMinutes();
  const season = seasonOf(now.getMonth() + 1);
  const events = new Set(Array.isArray(ctx.facts?.events) ? ctx.facts.events : []);
  const festivals = new Set([
    ...fixedFestivalsOn(now),
    ...(Array.isArray(ctx.facts?.festivals) ? ctx.facts.festivals : [])
  ]);
  const idleSec = Math.max(0, num(ctx.idleSec, 0));
  const energy = clamp01(num(ctx.energy, 1));
  const mood = Math.max(0, Math.min(100, num(ctx.mood, 55)));
  const workStatus = typeof ctx.workStatus === 'string' ? ctx.workStatus : null;
  const weather = typeof ctx.facts?.weather === 'string' ? ctx.facts.weather : null;

  const night = minutes >= 1410 || minutes <= 390;      // 23:30–06:30
  const morning = minutes >= 390 && minutes <= 570;     // 06:30–09:30
  const meal = minutes >= 390 && minutes <= 570 ? '早'
    : minutes >= 660 && minutes <= 810 ? '午'
      : minutes >= 1020 && minutes <= 1200 ? '晚' : null;

  const needs = {
    bore: clamp01(idleSec / 1200),                      // 20 分钟没人说话 → 满
    rest: clamp01(1 - energy),
    hunger: clamp01(meal ? 0.8 : (minutes >= 600 && minutes <= 1260 ? 0.3 : 0.15)),
    seek: clamp01(idleSec / 1800),                      // 30 分钟 → 满
    brag: clamp01((mood - 55) / 45) * (events.has('praised') || events.has('goodNews') ? 1 : 0.35),
    work: workStatus === 'thinking' || workStatus === 'working' ? 1 : 0
  };

  return {
    now, hour, minutes, season, night, morning, meal,
    idleSec, energy, mood, workStatus, weather,
    busy: workStatus === 'thinking' || workStatus === 'working',
    events, festivals, needs,
    quiet: idleSec >= 45,
    tired: energy <= 0.45,
    exhausted: energy <= 0.25,
    hungry: needs.hunger >= 0.5,
    hot: weather === 'hot' || season === 'summer',
    cold: weather === 'cold' || season === 'winter',
    snow: weather === 'snow',
    clearWeather: weather === 'clear' && season !== 'winter',
    longIdle: idleSec >= 600,
    wakeup: events.has('wakeup')
  };
}

/** 单个 gate 原子的真值。认不出来 → 当不成立（宁可少演，不猜）。 */
function atomOk(atom, f, ctx) {
  const a = atom.trim();
  if (!a) return false;
  const [rawKey, arg] = a.includes(':') ? [a.slice(0, a.indexOf(':')), a.slice(a.indexOf(':') + 1)] : [a, ''];

  if (rawKey === 'always') return true;
  if (rawKey === 'never') return false;
  if (rawKey === 'quiet') return f.quiet;
  if (rawKey === 'work') return f.busy;
  if (rawKey === 'night') return f.night;
  if (rawKey === 'morning') return f.morning;
  if (rawKey === 'wakeup') return f.wakeup;
  if (rawKey === 'longIdle') return f.longIdle;
  if (rawKey === 'tired') return f.tired;
  if (rawKey === 'exhausted') return f.exhausted;
  if (rawKey === 'hungry') return f.hungry;
  if (rawKey === 'hot') return f.hot;
  if (rawKey === 'cold') return f.cold;
  if (rawKey === 'snow') return f.snow;
  if (rawKey === 'clearWeather') return f.clearWeather;
  if (rawKey === 'greet') return f.events.has('greet') || ctx.greeted === true;
  if (rawKey === 'gift') return f.events.has('gift') || ctx.facts?.gift === true;
  if (rawKey === 'birthday') return ctx.facts?.birthday === true || f.events.has('birthday');
  if (rawKey === 'seek') return f.needs.seek >= 0.6;
  if (rawKey === 'season') return f.season === arg;
  if (rawKey === 'meal') return f.meal === arg;
  if (rawKey === 'festival') return f.festivals.has(arg);
  if (rawKey === 'weather') return f.weather === arg;
  if (rawKey === 'age') return false; // 占位，没实现就永远不成立
  if (rawKey === 'mood') {
    const m = /^([<>]=?)(\d+)$/.exec(arg);
    if (!m) return false;
    const v = Number(m[2]);
    return m[1] === '>=' ? f.mood >= v : m[1] === '<=' ? f.mood <= v : m[1] === '>' ? f.mood > v : f.mood < v;
  }
  // 其余一律当事件名：praised / scolded / lost / ignored / gift / tokenTalk / startle ...
  return f.events.has(a);
}

/**
 * gate 表达式：`|` 或，`&` 且（`&` 优先级高）。
 * 例：`quiet&mood:>=50`、`season:winter|snow`、`meal:早`
 */
export function evalGate(gate, facts, ctx = {}) {
  if (typeof gate !== 'string' || !gate.trim()) return false;
  return gate.split('|').some((orPart) => orPart.split('&').every((andPart) => atomOk(andPart, facts, ctx)));
}

// ─────────────────────────────────────────────────────────────
// 挑动作
// ─────────────────────────────────────────────────────────────

/** 把 tell（「我蹲着玩魔方，打发时间。」）变成能塞进「因为…所以…」的短句。 */
export function whatOf(entry) {
  return String(entry?.tell || '').replace(/^我/, '').replace(/[。！？]$/, '');
}

function energyFloor(level) {
  if (level === 'high') return 0.55;
  if (level === 'mid') return 0.3;
  return 0;
}

/**
 * 单条动作能不能演。返回 blockedBy 便于排障（为什么今天没动）。
 */
export function gateAction(entry, ctx = {}) {
  const f = ctx.factsComputed || computeFacts(ctx);
  if (!entry || entry.auto !== true) return { ok: false, blockedBy: 'manual-only' };
  if (!evalGate(entry.gate, f, ctx)) return { ok: false, blockedBy: `gate:${entry.gate}` };
  if (f.energy < energyFloor(entry.energy)) return { ok: false, blockedBy: `energy:${entry.energy}` };
  if (f.night) {
    // 深夜只做低耗 + 歇着/发呆两件事。半夜突然跳宅舞是最典型的「AI 没有作息」。
    const nightNeeds = Array.isArray(ctx.nightNeeds) ? ctx.nightNeeds : ['rest', 'bore'];
    if (entry.energy !== 'low') return { ok: false, blockedBy: 'night-energy' };
    if (!nightNeeds.includes(entry.need)) return { ok: false, blockedBy: 'night-need' };
  }
  if (entry.social === 'him' && f.busy) return { ok: false, blockedBy: 'busy-him' };
  // 情绪一致：
  //   怒 —— 必须有由头（被骂/输了/被晾着），或者心情本来就已经很差；
  //   闷 —— 门槛低一档：心情不痛快时可以有，但不能在兴头上突然闷下来。
  // 以前一刀切「闷/怒都要负面事件」，把「被落叶淹没」这种秋天萧索也一起毙了。
  const negative = ['scolded', 'lost', 'ignored', 'error', 'tired'].some((e) => f.events.has(e));
  if (entry.emotion === '怒' && !negative && f.mood > 45) return { ok: false, blockedBy: 'no-anger-cause' };
  if (entry.emotion === '闷' && !negative && f.mood > 55) return { ok: false, blockedBy: 'no-sulk-cause' };
  if (['喜', '娇'].includes(entry.emotion) && f.mood < 40) return { ok: false, blockedBy: 'mood-low' };
  return { ok: true };
}

const SKIP_TEXT = {
  'not-on-desk': '她不在桌面上（在屋里那具身体里）',
  budget: '这一小时的打扰额度用完了',
  gap: '刚演完，间隔不够',
  'not-alone': '他刚说完话，她不该自顾自玩起来',
  'no-candidate': '眼下没有一条动作是「有理由」的',
  'all-manual': '候选全是被动动作（只能他动手触发）'
};

/**
 * 决定「现在她自己可以做什么」。
 *
 * 关键设计：不是「取最急的那个需求」，而是**按急迫度轮盘抽一个需求**再在里面挑。
 * 取最急会让「无聊」永远赢（没人说话时它恒为 1.0），一天到晚只有玩魔方；
 * 轮盘让「有点馋」「有点想他」也有机会，但概率仍与急迫度成正比 —— 这就叫有理由的随机。
 *
 * @returns {{clip,mode,need,why,tell,score,facts}|{skip:string,text:string}}
 */
export function planNext(catalog, ctx = {}, rand = Math.random) {
  if ((ctx.carrier || 'room') !== 'desk') return { skip: 'not-on-desk', text: SKIP_TEXT['not-on-desk'] };

  const rules = catalog?.rules || {};
  const budget = rules.budget || {};
  const nightCfg = rules.night || {};
  let maxPerHour = num(budget.maxPerHour, 6);
  let minGapSec = num(budget.minGapSec, 75);
  const minIdleSec = num(budget.minIdleSec, 45);
  const repeatWindow = num(budget.repeatWindow, 6);
  const samePoolMax = num(budget.samePoolMax, 2);

  if (num(ctx.hourCount, 0) >= maxPerHour) return { skip: 'budget', text: SKIP_TEXT.budget };

  const facts = ctx.factsComputed || computeFacts(ctx);

  // 深夜不是「白天那套节奏放慢」，而是另一套节奏：她困了，只该有安静的、少的动作。
  // 白天一小时六次、间隔七十五秒；夜里压到两次、间隔四分钟 —— 否则屏幕上会一直有东西在动，
  // 那不是「她陪着熬夜」，是「她在你困的时候闹腾」。
  if (facts.night) {
    maxPerHour = Math.min(maxPerHour, num(nightCfg.maxPerHour, 2));
    minGapSec = Math.max(minGapSec, num(nightCfg.minGapSec, 240));
    if (num(ctx.hourCount, 0) >= maxPerHour) return { skip: 'budget-night', text: SKIP_TEXT['budget'] };
  }
  // 他刚说完话她就跑去玩，是最容易被看穿的「假陪伴」——先等她一个人待够。
  if (facts.idleSec < minIdleSec) return { skip: 'not-alone', text: SKIP_TEXT['not-alone'] };

  const sinceLast = ctx.lastActAt ? (Date.now() - num(ctx.lastActAt, 0)) / 1000 : Infinity;
  const gapSec = Number.isFinite(num(ctx.sinceLastActSec, NaN)) ? num(ctx.sinceLastActSec) : sinceLast;
  if (gapSec < minGapSec) return { skip: 'gap', text: SKIP_TEXT.gap };

  const recent = Array.isArray(ctx.recentClips) ? ctx.recentClips.slice(0, repeatWindow) : [];
  const recentPools = Array.isArray(ctx.recentPools) ? ctx.recentPools.slice(0, samePoolMax) : [];

  const list = Array.isArray(catalog?.actions) ? catalog.actions : [];

  // 1) 先把每个需求下「现在真能演」的候选挑出来（闸门 + 不重复 + 同池上限）
  const buckets = [];
  for (const need of NEEDS) {
    const urgency = facts.needs[need] || 0;
    if (urgency < 0.25) continue;
    const pool = [];
    for (const a of list) {
      if (!a.auto || a.need !== need) continue;
      if (recent.includes(a.clip)) continue;
      if (recentPools.filter((p) => p === a.pool).length >= samePoolMax) continue;
      if (!gateAction(a, { ...ctx, factsComputed: facts }).ok) continue;
      pool.push(a);
    }
    if (pool.length) buckets.push({ need, urgency, pool });
  }
  if (!buckets.length) return { skip: 'no-candidate', text: SKIP_TEXT['no-candidate'] };

  // 2) 按急迫度抽一个需求（急的更常被抽到，但不是必中）
  const total = buckets.reduce((s, b) => s + b.urgency, 0);
  let cut = rand() * total;
  let picked = buckets[buckets.length - 1];
  for (const b of buckets) {
    cut -= b.urgency;
    if (cut <= 0) { picked = b; break; }
  }

  // 3) 在这个需求里挑适配度最高的（朝他的动作，他不在看就降权）
  let best = null;
  let bestScore = -1;
  for (const a of picked.pool) {
    const fit = a.social === 'him' ? (facts.quiet ? 1 : 0.7) : 1;
    const jitter = 0.9 + rand() * 0.2;   // 只在同分附近抖动，不主导选择
    const score = picked.urgency * fit * jitter;
    if (score > bestScore) { bestScore = score; best = a; }
  }

  const tpl = rules.whyTemplates?.[picked.need] || '{what}';
  return {
    clip: best.clip,
    mode: best.mode,
    need: picked.need,
    emotion: best.emotion,
    pool: best.pool,
    tell: best.tell,
    why: tpl.replace('{what}', whatOf(best)),
    score: Number(bestScore.toFixed(3)),
    candidates: picked.pool.length,
    options: buckets.length,
    speak: picked.need === 'seek' && facts.quiet && facts.mood >= 50
  };
}

/** 给日志/文档用的一行摘要。 */
export function describe(entry) {
  return `${entry.clip}（${entry.emotion}｜${entry.energy}｜${entry.props}）— ${entry.means}`;
}

/** 按需求分组，生成给文档/控制台看的表。 */
export function groupByNeed(catalog) {
  const out = new Map();
  for (const a of catalog?.actions || []) {
    if (!a.auto) continue;
    if (!out.has(a.need)) out.set(a.need, []);
    out.get(a.need).push(a);
  }
  return out;
}
