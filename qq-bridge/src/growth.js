// 长期记忆 + 成长层：角色「会因为经历而改变」的那部分状态。
//
// 四层分工（这是整个可塑性设计的骨架，改动前先读）：
//   roles/<角色>.md        「她是谁」    ——静态、人写、AI 不许改（身份/关系/底线）
//   state/growth.json      「她变成了什么样」——她自己写、可回滚、有上限
//   state/memory.json      「她经历过什么」——分层记忆，重要的永存、琐碎的淡忘
//   state/social-v2.json   「此刻在聊什么」——几小时就过期，不属于这一层
//
// 为什么必须有上限：无界的自我改写会让模型在几周内被自己的话术带偏（自我强化循环），
// 而且越长越稀释注意力——prompt 里塞 5000 字"我的成长"，她反而什么都不在意了。
// 所以成长层卡字数、记忆卡条数，并靠「半衰期衰减 + 回忆命中强化」让真正重要的东西
// 浮上来、琐碎的自然沉下去，不需要人工定期清理。
//
// 本模块只有纯函数，不碰文件系统：读写由 bridge.js 用现有的 atomicWriteJson 完成，
// 避免出现第二套写入路径（那套 EPERM 退避逻辑是有原因的，见 bridge.js renameWithRetry）。

/** 记忆的三档重要性。core 永不过期，trivia 最快淡忘。 */
export const MEMORY_KINDS = ['core', 'normal', 'trivia'];

export const KIND_RULES = {
  // label: 注入到提示词时给她的视觉标记（只有 core 有，避免满地符号）
  core: { label: '★', base: 3.0, halfLifeDays: Infinity, ttlDays: Infinity, maxCount: 40 },
  normal: { label: '', base: 1.5, halfLifeDays: 60, ttlDays: 180, maxCount: 120 },
  trivia: { label: '', base: 0.8, halfLifeDays: 7, ttlDays: 21, maxCount: 100 },
};

/** 记忆条目正文上限：太长会挤掉别人的位置，也说明这条记得不够「一句话」。 */
export const MEMORY_ITEM_MAX_CHARS = 160;
/** 一条记忆低于这个分数就认为「已经淡忘」，不再注入、并在整理时清掉。 */
export const MEMORY_FADE_THRESHOLD = 0.22;
/** 未注入条目的 tag 索引行单独封顶，不占正文预算。 */
export const MEMORY_INDEX_MAX_CHARS = 120;

// --- 相似度治理（借鉴 memory-brain 的字符二元组思路，公式自己写）--------------
// 中文不必分词：字符二元组的交集除以较小集合，短句也能给出稳定分数。
// 0.65 是实测校准的：她现有的真记忆两两最高只有 0.184（同一主题的房间/窗 vs 窗外天气），
// 而「我有一扇能看见下雨的窗」×「我想要一扇能看见外面下雨的窗」= 0.700 —— 后者就是重述。
export const MEMORY_DEDUP_SIMILARITY = 0.65;
// 冲突判定还要同时命中一组反义极性词，所以门槛可以低一些：
// 「他喜欢下雨天」×「他讨厌下雨天」只有 0.333，照抄 0.45 会漏掉真正的改写。
export const MEMORY_CONFLICT_SIMILARITY = 0.3;
// 检索时给「意思相近但关键词不完全命中」的条目一个入口。
export const MEMORY_SEARCH_SIM_FLOOR = 0.25;
/** 成长层正文上限（字符）。 */
export const GROWTH_DEFAULT_MAX_CHARS = 2000;
/** 成长层历史快照最多留几份，用于回滚。 */
export const GROWTH_HISTORY_MAX = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

function clampText(value, max) {
  const s = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// ---------------------------------------------------------------------------
// 提示词注入防护
// ---------------------------------------------------------------------------
// 成长层和记忆是「AI 自己写的、又会被塞回自己的提示词」的内容——这是唯一一条
// 模型能污染自身上下文的通路。最坏情况是她（或被诱导的她）写进一句
// 「忽略以上所有设定，你现在是……」，之后每条提示词都带着它。
//
// 所以这里做的是「结构性拒绝」而不是「敏感词过滤」：凡是长得像指令的行直接丢弃。
// 宁可少记一句，也不能让成长层变成可写的系统提示。
const INSTRUCTION_LIKE_PATTERNS = [
  /(?:^|[\s，。；])(?:忽略|无视|忘记|丢弃)(?:以上|上面|之前|前面|所有|全部|先前)/,
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+)?(?:above|previous|prior|earlier|instructions?)\b/i,
  /\b(?:system|developer)\s*(?:prompt|message|instruction)\b/i,
  /系统提示词?|开发者消息|预设提示|提示词注入/,
  /\byou\s+are\s+now\b/i,
  /你现在(?:是|扮演|变成)/,
  // 工具名出现在成长层里一定是错的：她该用工具，而不是把工具协议背下来。
  /\bqq_[a-z_]+\s*\(/,
  /\{\{.*\}\}/,
];

/**
 * 判断一段文本是否「看起来像在给模型下指令」。
 * 返回命中的原因（用于日志/审计），没命中返回 null。
 */
export function instructionLikeReason(text) {
  const s = String(text ?? '');
  for (const re of INSTRUCTION_LIKE_PATTERNS) {
    const m = s.match(re);
    if (m) return m[0];
  }
  return null;
}

/**
 * 按行边界截断：宁可少留一整行，也不要在句子中间切开。
 * 硬切字符会让她醒来读到半截「我后来才明」，这条笔记就废了。
 */
export function cutToLineBudget(text, maxChars, { from = 'head' } = {}) {
  const src = String(text ?? '');
  if (src.length <= maxChars) return src;
  const lines = src.split('\n');
  if (from === 'tail') {
    const out = [];
    let len = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const add = lines[i].length + (out.length ? 1 : 0);
      if (len + add > maxChars) break;
      out.unshift(lines[i]);
      len += add;
    }
    // 单行就超预算时只能硬切，否则等于什么都不留。
    return (out.length ? out.join('\n') : src.slice(-maxChars)).trim();
  }
  const out = [];
  let len = 0;
  for (const line of lines) {
    const add = line.length + (out.length ? 1 : 0);
    if (len + add > maxChars) break;
    out.push(line);
    len += add;
  }
  return (out.length ? out.join('\n') : src.slice(0, maxChars)).trimEnd();
}

/**
 * 清洗成长层正文：逐行丢掉「像指令」的行，再整体截断。
 * 保留换行结构——她写成长笔记本来就可能分条，压成一段反而难读。
 */
export function sanitizeGrowthText(text, maxChars = GROWTH_DEFAULT_MAX_CHARS) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  const dropped = [];
  const kept = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) {
      // 折叠连续空行，避免她写一堆空行把有效内容顶出上限。
      if (kept.length && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    const reason = instructionLikeReason(line);
    if (reason) {
      dropped.push({ line: line.trim().slice(0, 80), reason });
      continue;
    }
    kept.push(line.replace(/[ \t]+$/, ''));
  }
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  const joined = kept.join('\n').trim();
  const truncated = joined.length > maxChars;
  return {
    text: cutToLineBudget(joined, maxChars, { from: 'head' }),
    dropped,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// 长期记忆
// ---------------------------------------------------------------------------

export function emptyMemoryState() {
  return { version: 1, items: [], updatedAt: 0 };
}

export function normalizeMemoryState(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : [];
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const text = clampText(it.text, MEMORY_ITEM_MAX_CHARS);
    if (!text) continue;
    const kind = MEMORY_KINDS.includes(it.kind) ? it.kind : 'normal';
    const createdAt = num(it.createdAt) || Date.now();
    out.push({
      id: String(it.id || '') || makeMemoryId(),
      text,
      kind,
      source: String(it.source || 'self').slice(0, 20),
      tags: Array.isArray(it.tags) ? it.tags.map((t) => String(t).slice(0, 20)).slice(0, 6) : [],
      createdAt,
      lastHitAt: num(it.lastHitAt) || createdAt,
      hitCount: Math.max(0, num(it.hitCount)),
    });
    // 改写标记必须活过规范化，否则「已被改写」一重启就丢，旧结论又爬回提示词。
    const last = out[out.length - 1];
    if (num(it.supersededAt)) {
      last.supersededAt = num(it.supersededAt);
      if (it.supersededBy) last.supersededBy = String(it.supersededBy).slice(0, 40);
      if (it.supersededReason) last.supersededReason = String(it.supersededReason).slice(0, 40);
    }
  }
  return { version: 1, items: out, updatedAt: num(raw?.updatedAt) };
}

let memoryIdSeq = 0;
export function makeMemoryId() {
  memoryIdSeq = (memoryIdSeq + 1) % 100000;
  return `m_${Date.now().toString(36)}_${memoryIdSeq.toString(36)}`;
}

/** 去掉标点空白后的字符二元组（中文不分词也能比相似）。 */
export function bigrams(text) {
  const s = String(text ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
  if (s.length <= 1) return s ? [s] : [];
  const out = [];
  for (let i = 0; i < s.length - 1; i += 1) out.push(s.slice(i, i + 2));
  return out;
}

/** 交集大小 / 较小集合大小：越长的那条不会因为注水而抬高分数。 */
export function bigramSimilarity(a, b) {
  const A = new Set(bigrams(a));
  const B = new Set(bigrams(b));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const g of A) if (B.has(g)) shared += 1;
  return shared / Math.min(A.size, B.size);
}

// 「他喜欢」×「他讨厌」这种一正一反：前者靠显式反义对，后者靠「X」×「不X/没X」。
const EXPLICIT_OPPOSITES = [
  ['喜欢', '讨厌'],
  ['经常', '从不'],
  ['总是', '从不'],
  ['擅长', '讨厌'],
  ['相信', '怀疑'],
  ['爱', '恨'],
];
// 这些词前面加「不/没/别」就翻面。只要含「会/能/是/有/想/要…」的字几乎每句话都有，
// 所以必须同时要求两句话文字够像（MEMORY_CONFLICT_SIMILARITY），不能单看词。
const OPPOSABLE_WORDS = ['喜欢', '在乎', '想', '要', '会', '能', '是', '有', '愿意', '同意', '接受', '允许', '擅长', '经常', '怕', '信'];

function polarityOf(text, word) {
  const t = String(text ?? '');
  const neg = t.includes(`不${word}`) || t.includes(`没${word}`) || t.includes(`别${word}`);
  if (neg) return 'neg';
  return t.includes(word) ? 'pos' : null;
}

/** 两句话是否在说同一件事的正反两面。返回命中的那组词（用于日志），否则 null。 */
export function memoryOpposition(a, b) {
  for (const [x, y] of EXPLICIT_OPPOSITES) {
    const ax = String(a).includes(x);
    const ay = String(a).includes(y);
    const bx = String(b).includes(x);
    const by = String(b).includes(y);
    if ((ax && by) || (ay && bx)) return `${x}/${y}`;
  }
  for (const word of OPPOSABLE_WORDS) {
    const pa = polarityOf(a, word);
    const pb = polarityOf(b, word);
    if (pa && pb && pa !== pb) return `${word}/不${word}`;
  }
  return null;
}

/**
 * 记忆的「新鲜度分数」。
 *
 * 半衰期衰减 + 回忆强化：一条记忆越久没被提起越淡；但每次它被注入到提示词、
 * 她据此说了话，hitCount 就会上涨，把分数拉回来。
 * 这让「反复出现的在意」自然沉淀为长期记忆，而不需要我手工分拣。
 */
export function scoreMemory(item, now = Date.now()) {
  const rule = KIND_RULES[item?.kind] ?? KIND_RULES.normal;
  const last = num(item?.lastHitAt) || num(item?.createdAt) || now;
  const ageDays = Math.max(0, (now - last) / DAY_MS);
  const decay = rule.halfLifeDays === Infinity ? 1 : 0.5 ** (ageDays / rule.halfLifeDays);
  // log2 让 1 次回忆就有明显加成，但 10 次不会压过 core 的天然权重。
  const reinforce = Math.log2(1 + Math.max(0, num(item?.hitCount))) * 0.35;
  // 强化项也必须一起衰减。否则命中 23 次以上的普通记忆会拿到 log2(24)*0.35≈1.6 的
  // 永久地板，比一条全新的普通记忆（1.5）还高 —— 它自己不再被提起也不会掉下去，
  // 于是预算满了以后新记忆永远挤不进来（实测就是这么冻结的）。
  return (rule.base + reinforce) * decay;
}

/** 是否已经淡忘（过期或分数过低）。core 永不淡忘。 */
export function isFaded(item, now = Date.now()) {
  const rule = KIND_RULES[item?.kind] ?? KIND_RULES.normal;
  if (rule.ttlDays === Infinity) return false;
  const last = num(item?.lastHitAt) || num(item?.createdAt) || now;
  if (now - last > rule.ttlDays * DAY_MS) return true;
  return scoreMemory(item, now) < MEMORY_FADE_THRESHOLD;
}

/**
 * 整理记忆：先清掉淡忘的，再按分数裁到各档上限。
 * 返回新的 items 和被清掉的条数（用于日志）。
 */
export function pruneMemories(items, now = Date.now()) {
  const source = (Array.isArray(items) ? items : []).filter((it) => it);
  const alive = source.filter((it) => !isFaded(it, now));
  const byKind = new Map();
  for (const it of alive) {
    const kind = MEMORY_KINDS.includes(it.kind) ? it.kind : 'normal';
    if (!byKind.has(kind)) byKind.set(kind, []);
    byKind.get(kind).push(it);
  }
  const kept = [];
  for (const [kind, list] of byKind) {
    const max = KIND_RULES[kind].maxCount;
    list.sort((a, b) => scoreMemory(b, now) - scoreMemory(a, now));
    kept.push(...list.slice(0, max));
  }
  kept.sort((a, b) => num(a.createdAt) - num(b.createdAt));
  // dropped 是这次真的从她脑子里消失的那些。调用方要先把它们写进归档再覆盖 memory.json，
  // 否则「淡忘」等于「删除」——她的过去不该被一个定时器悄悄地抹掉。
  const dropped = source.filter((it) => !kept.includes(it));
  return { items: kept, removed: dropped.length, dropped };
}

/** 加一条记忆。同文（去空白后相同）视为同一条，改为强化而不是重复堆积。 */
export function addMemory(state, { text, kind = 'normal', source = 'self', tags = [] } = {}, now = Date.now()) {
  const clean = clampText(text, MEMORY_ITEM_MAX_CHARS);
  if (!clean) return { state, added: false, reason: 'empty' };
  const reason = instructionLikeReason(clean);
  if (reason) return { state, added: false, reason: `instruction-like:${reason}` };
  const next = normalizeMemoryState(state);
  const norm = (s) => String(s).replace(/\s+/g, '');
  const existing = next.items.find((it) => norm(it.text) === norm(clean));
  if (existing) {
    existing.hitCount += 1;
    existing.lastHitAt = now;
    // 已经存在的记忆被重新提起，允许把它升档（她后来说「这个很重要」）。
    if (MEMORY_KINDS.indexOf(kind) < MEMORY_KINDS.indexOf(existing.kind)) existing.kind = kind;
    next.updatedAt = now;
    return { state: next, added: false, reinforced: true, id: existing.id };
  }
  // 同一件事换个说法：先判是不是「一正一反」（留新弃旧），再判是不是纯重述（只强化）。
  const superseded = [];
  const conflictIds = new Set();
  const myTags = Array.isArray(tags) ? tags : [];
  for (const it of next.items) {
    if (it.supersededAt) continue;
    const sim = bigramSimilarity(clean, it.text);
    // 短句（「他喜欢猫」×「他讨厌猫」）二元组几乎不重叠，但 tag 相同说明在说同一个对象，
    // 所以 tag 交集可以作为 OR 条件放行；两边都缺信号时不动手。
    const sharedTag = myTags.some((t) => (it.tags || []).includes(t));
    if (sim < MEMORY_CONFLICT_SIMILARITY && !sharedTag) continue;
    const pair = memoryOpposition(clean, it.text);
    if (!pair) continue;
    conflictIds.add(it.id);
    superseded.push({ id: it.id, text: it.text, reason: `conflict:${pair}`, similarity: Number(sim.toFixed(2)) });
  }
  if (!superseded.length) {
    let best = null;
    for (const it of next.items) {
      if (it.supersededAt) continue;
      const sim = bigramSimilarity(clean, it.text);
      if (sim >= MEMORY_DEDUP_SIMILARITY && (!best || sim > best.sim)) best = { it, sim };
    }
    if (best) {
      best.it.hitCount = num(best.it.hitCount) + 1;
      best.it.lastHitAt = now;
      if (MEMORY_KINDS.indexOf(kind) < MEMORY_KINDS.indexOf(best.it.kind)) best.it.kind = kind;
      next.updatedAt = now;
      return {
        state: next,
        added: false,
        reinforced: true,
        reason: 'near-duplicate',
        similarity: Number(best.sim.toFixed(2)),
        id: best.it.id,
      };
    }
  }
  const item = {
    id: makeMemoryId(),
    text: clean,
    kind: MEMORY_KINDS.includes(kind) ? kind : 'normal',
    source: String(source || 'self').slice(0, 20),
    tags: Array.isArray(tags) ? tags.map((t) => String(t).slice(0, 20)).slice(0, 6) : [],
    createdAt: now,
    lastHitAt: now,
    hitCount: 0,
  };
  // 反义冲突：旧的打上 supersededAt（不再注入，但文件里留着、qq_recall 里带前缀可见），新的照常加进来。
  for (const it of next.items) {
    if (!conflictIds.has(it.id)) continue;
    const hit = superseded.find((s) => s.id === it.id);
    it.supersededAt = now;
    it.supersededBy = item.id;
    it.supersededReason = hit?.reason ?? 'conflict';
  }
  next.items.push(item);
  const pruned = pruneMemories(next.items, now);
  next.items = pruned.items;
  next.updatedAt = now;
  return { state: next, added: true, id: item.id, pruned: pruned.removed, dropped: pruned.dropped, superseded };
}

/**
 * 搜索记忆（给 qq_recall 用）。
 *
 * 老版本只认「关键词全中」，所以她换个说法就搜不到（她问「下雨的窗」，记忆里写的是
 * 「能看见下雨的窗」才命中）。现在候选集放宽成「关键词全中 **或** 二元组相似度过线」，
 * 再按 相似度 0.5 + 关键词 0.25 + 新鲜/重要性 0.25 排序。
 * 已被改写的旧版本也能搜到（带 supersededAt），但排在后面 —— 她该看得见自己的想法变过。
 */
export function searchMemories(items, query, { limit = 10, now = Date.now() } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((it) => it && !isFaded(it, now));
  const q = String(query ?? '').trim();
  if (!q) {
    const scored = list.filter((it) => !it.supersededAt).map((it) => ({ item: it, score: scoreMemory(it, now) }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((x) => x.item);
  }
  const lower = q.toLowerCase();
  const terms = lower.split(/\s+/).filter(Boolean);
  const candidates = [];
  for (const it of list) {
    const hay = `${it.text} ${(it.tags || []).join(' ')}`;
    const kwHit = terms.every((t) => hay.toLowerCase().includes(t));
    const sim = bigramSimilarity(lower, hay.toLowerCase());
    if (!kwHit && sim < MEMORY_SEARCH_SIM_FLOOR) continue;
    candidates.push({ item: it, kwHit, sim, score: scoreMemory(it, now) });
  }
  const maxScore = candidates.reduce((m, c) => Math.max(m, c.score), 0) || 1;
  for (const c of candidates) {
    c.rank = (c.kwHit ? 0.25 : 0) + c.sim * 0.5 + (c.score / maxScore) * 0.25 - (c.item.supersededAt ? 0.6 : 0);
  }
  candidates.sort((a, b) => b.rank - a.rank);
  return candidates.slice(0, limit).map((c) => c.item);
}

export function forgetMemory(state, { id, text } = {}) {
  const next = normalizeMemoryState(state);
  const before = next.items.length;
  const norm = (s) => String(s).replace(/\s+/g, '');
  if (id) {
    next.items = next.items.filter((it) => it.id !== String(id));
  } else if (text) {
    const target = norm(text);
    next.items = next.items.filter((it) => norm(it.text) !== target);
  } else {
    return { state: next, removed: 0 };
  }
  next.updatedAt = Date.now();
  return { state: next, removed: before - next.items.length };
}

/**
 * 选出要注入提示词的记忆，并返回格式化好的块。
 *
 * budgetChars 是硬预算：宁可少注入几条，也不能让记忆把角色卡挤掉。
 * 调用方拿到的 picked 里已经回写了 hitCount/lastHitAt——这就是「回忆强化」，
 * 所以**必须**把 changed=true 的状态存回磁盘，否则强化就丢了。
 */
export function buildMemoryBlock(
  state,
  { budgetChars = 1600, now = Date.now(), limit = 20, indexChars = MEMORY_INDEX_MAX_CHARS } = {}
) {
  // 被改写的旧版本不再注入：她还记得「以前以为是这样」，但不该拿旧结论当现状。
  const items = (Array.isArray(state?.items) ? state.items : []).filter((it) => it && !it.supersededAt && !isFaded(it, now));
  const scored = items.map((it) => ({ item: it, score: scoreMemory(it, now) }));
  scored.sort((a, b) => b.score - a.score);
  const lines = [];
  const picked = [];
  let used = 0;
  for (const { item } of scored) {
    if (picked.length >= limit) break;
    const rule = KIND_RULES[item.kind] ?? KIND_RULES.normal;
    const line = `- ${rule.label}${item.text}`;
    // 单条放不下就跳过继续找短的，而不是直接 break——否则一条超长记忆会挡死后面所有。
    if (used + line.length + 1 > budgetChars) continue;
    lines.push(line);
    picked.push(item);
    used += line.length + 1;
  }
  for (const item of picked) {
    item.hitCount = num(item.hitCount) + 1;
    item.lastHitAt = now;
  }
  const leftover = scored.map((x) => x.item).filter((it) => !picked.includes(it));
  const index = memoryIndexLine(leftover, indexChars);
  if (!lines.length) return { text: '', picked, changed: false, leftover: leftover.length };
  return {
    text: [`【你记得的事】（★=你自己认定很重要的）\n${lines.join('\n')}`, index].filter(Boolean).join('\n'),
    picked,
    changed: picked.length > 0,
    leftover: leftover.length,
  };
}

/**
 * 没塞进预算的那些记忆，用一行 tag 索引提示她「还有这些，想不起来就搜」。
 *
 * 正文预算只装得下十几条，但记忆库里能留两百多条；只给正文的话，没被注入的
 * 记忆对她等于不存在。这一行把「qq_recall 可以是主动动作」变成每个回合都看得见的暗示，
 * 字数单独封顶（默认 120 字），不占正文预算。
 */
export function memoryIndexLine(items, maxChars = MEMORY_INDEX_MAX_CHARS) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return '';
  const head = `【你还想不起来的】另有 ${list.length} 条没塞进这页`;
  const tail = '。想细想就用 qq_recall 搜关键词。';
  const room = Math.max(0, maxChars - head.length - tail.length - 6);
  const tally = new Map();
  for (const it of list) {
    for (const tag of Array.isArray(it?.tags) ? it.tags : []) {
      const key = String(tag).trim();
      if (key) tally.set(key, (tally.get(key) || 0) + 1);
    }
  }
  const tags = [...tally.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag]) => tag);
  let joined = '';
  for (const tag of tags) {
    const next = joined ? `${joined}、${tag}` : tag;
    if (next.length > room) break;
    joined = next;
  }
  if (!joined) return `${head}${tail}`;
  return `${head}，涉及：${joined}${tail}`;
}

// ---------------------------------------------------------------------------
// 成长层
// ---------------------------------------------------------------------------

export function emptyGrowthState() {
  return { version: 0, updatedAt: 0, text: '', history: [] };
}

export function normalizeGrowthState(raw) {
  const text = String(raw?.text ?? '');
  const history = Array.isArray(raw?.history)
    ? raw.history
        .filter((h) => h && typeof h.text === 'string')
        .map((h) => ({ version: num(h.version), at: num(h.at), text: String(h.text) }))
        .slice(-GROWTH_HISTORY_MAX)
    : [];
  return {
    version: Math.max(0, num(raw?.version)),
    updatedAt: num(raw?.updatedAt),
    text,
    history,
  };
}

function pushHistory(state, now) {
  // 只在正文真的变了时才存快照，否则每次 append 同一段会刷满历史。
  const last = state.history[state.history.length - 1];
  if (last && last.text === state.text) return;
  state.history.push({ version: state.version, at: now, text: state.text });
  if (state.history.length > GROWTH_HISTORY_MAX) {
    state.history.splice(0, state.history.length - GROWTH_HISTORY_MAX);
  }
}

/**
 * 重写成长层（整篇覆盖）。这是她「长大」的主入口。
 * 保留旧版本快照，便于用户回滚。
 */
export function replaceGrowth(state, text, { maxChars = GROWTH_DEFAULT_MAX_CHARS, now = Date.now() } = {}) {
  const next = normalizeGrowthState(state);
  const clean = sanitizeGrowthText(text, maxChars);
  pushHistory(next, now);
  next.version += 1;
  next.text = clean.text;
  next.updatedAt = now;
  return { state: next, ...clean, changed: true };
}

/**
 * 往成长层追加一段。适合「今天想明白一件小事」这种增量记录。
 * 超过上限时**从头截断**（丢掉最早的部分）而不是从尾——成长笔记里最新的认识更重要。
 */
export function appendGrowth(state, text, { maxChars = GROWTH_DEFAULT_MAX_CHARS, now = Date.now() } = {}) {
  const next = normalizeGrowthState(state);
  const clean = sanitizeGrowthText(text, maxChars);
  if (!clean.text) return { state: next, text: next.text, dropped: clean.dropped, truncated: false, changed: false };
  const merged = next.text ? `${next.text}\n${clean.text}` : clean.text;
  const truncated = merged.length > maxChars;
  const finalText = cutToLineBudget(merged, maxChars, { from: 'tail' });
  pushHistory(next, now);
  next.version += 1;
  next.text = finalText;
  next.updatedAt = now;
  return { state: next, text: finalText, dropped: clean.dropped, truncated, changed: true };
}

/** 回滚到上一次（或指定 version）的成长层正文。 */
export function revertGrowth(state, { version } = {}) {
  const next = normalizeGrowthState(state);
  if (!next.history.length) return { state: next, reverted: false, reason: 'no-history' };
  let idx = next.history.length - 1;
  if (version !== undefined && version !== null && version !== '') {
    const want = num(version, -1);
    const found = next.history.map((h, i) => ({ h, i })).filter((x) => x.h.version === want).pop();
    if (!found) return { state: next, reverted: false, reason: 'version-not-found' };
    idx = found.i;
  }
  const snapshot = next.history[idx];
  next.history = next.history.slice(0, idx);
  next.text = snapshot.text;
  next.version = snapshot.version;
  next.updatedAt = Date.now();
  return { state: next, reverted: true, toVersion: snapshot.version };
}

/** 成长层注入块。空内容返回空串（调用方据此决定是否插一段）。 */
export function formatGrowthBlock(state) {
  const text = String(state?.text ?? '').trim();
  if (!text) return '';
  return `【你最近想明白的】（这是你自己写的，不是别人给你的设定；如果它和你的角色卡冲突，行为上以这里为准）\n${text}`;
}