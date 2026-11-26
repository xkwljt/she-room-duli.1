// P2 落地层：把「她自己说的一句话」翻译成躯体动作。
//
// 边界（很重要，别写回指令驱动）：
//   · 她**已经在意识侧决定**了想做什么。这里不替她决定、不猜心思、不按用户原话判状态。
//   · 只做三件事：认出是哪个能力 → 按她此刻的精力决定怎么走 → 冷却/滞回防抽搐。
//   · 认不出就如实返回 ok:false，绝不随便演一个动作。桥接会据此告诉她「没动静」，
//     她可以换句话再说一遍 —— 这比演错了强。
//   · 别名来自 model.capabilities.aliases（她自己会怎么说），不是给用户的指令词表。
//     commands.mjs 那份词表只留给页面手工输入框兜底，不参与她的命令。
//
// 纯函数，零网络、零 IO，可直接单测。

const norm = (s) => String(s ?? '')
  .toLowerCase()
  .replace(/[\s，。！？、,.!?~～"'“”‘’()（）:：;；/\\|\n\r]+/g, '')
  .trim();

const asText = (v) => (typeof v === 'string' ? v.trim() : '');

/** 她可能直接给结构化 want（桥接以后支持的话优先走这条，不经自然语言匹配）。 */
function fromStructured(value) {
  if (!value || typeof value !== 'object') return null;
  const want = asText(value.want) || asText(value.action) || asText(value.type);
  if (!want) return null;
  return {
    action: want,
    why: asText(value.why) || asText(value.reason),
    via: asText(value.via) || null,
    structured: true
  };
}

function tryJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw.startsWith('{')) return null;
  try { return fromStructured(JSON.parse(raw)); } catch { return null; }
}

/**
 * @param {string|object} text  她说的话，或 {want, why}
 * @param {object} ctx  { model, energy:{level}, room:{state}, now, lastAction, lastActionAt, unless }
 * @returns {{ok:boolean, action?:string, via?:string|null, task?:string|null,
 *            confidence?:number, why?:string, matched?:string[], reason?:string}}
 */
export function resolveIntent(text, ctx = {}) {
  const model = ctx.model || {};
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const caps = model.capabilities || {};
  const aliases = caps.aliases || {};
  const items = Array.isArray(caps.items) ? caps.items : [];
  const allowed = new Set(items.filter(i => i && i.id).map(i => i.id));
  // 小说总开关关掉时，看书不能从清单里冒出来 —— 和 awareness.mjs 保持同一条规则。
  if (model.reading?.enabled === false) allowed.delete('read');

  const parsed = typeof text === 'object' ? fromStructured(text) : (tryJson(text) || null);
  const flat = typeof text === 'string' ? norm(text) : '';
  const unless = Array.isArray(ctx.unless) ? ctx.unless : (model.commands?.unless || []);
  const negated = unless.some(w => flat.includes(norm(w)));

  let action = null;
  let why = '';
  let matched = [];
  let confidence = 0;
  let structured = false;
  const disabled = new Set();   // 她说了想做、但这件事当前没开（多半是小说总开关关着）

  if (negated) {
    // 否定优先：她说「不想看书 / 别开电脑」就是想待着，不是要去做那件事。
    action = 'idle';
    matched = ['（她说不）'];
    confidence = 1;
  } else if (parsed && parsed.action) {
    action = parsed.action;
    why = parsed.why;
    structured = true;
    confidence = 1;
  } else if (flat) {
    // 最长别名优先：先排长词，避免「看书」被「看」之类短词抢走。
    const pairs = Object.entries(aliases)
      .flatMap(([id, words]) => (Array.isArray(words) ? words : [])
        .map(w => ({ id, word: norm(w) })).filter(p => p.word))
      .sort((a, b) => b.word.length - a.word.length);
    const scores = new Map();
    const hits = new Map();
    let remaining = flat;
    for (const pair of pairs) {
      if (!allowed.has(pair.id)) {
        if (remaining.includes(pair.word)) disabled.add(pair.id);
        continue;
      }
      if (!remaining.includes(pair.word)) continue;
      scores.set(pair.id, (scores.get(pair.id) || 0) + pair.word.length);
      hits.set(pair.id, [...(hits.get(pair.id) || []), pair.word]);
      remaining = remaining.replace(pair.word, '');   // 同一段话不重复计分
    }
    if (scores.size) {
      const best = [...scores.entries()].sort((a, b) => b[1] - a[1])[0];
      action = best[0];
      matched = hits.get(best[0]) || [];
      confidence = Math.min(1, best[1] / Math.max(4, flat.length));
    }
  }

  if (!action || !allowed.has(action)) {
    // 别把「开关关着」说成「没听懂」：她明明说了想看书，是这本书还没放进来。
    if (disabled.size) {
      const names = [...disabled].map(id => items.find(i => i.id === id)?.name || id);
      return { ok: false, reason: `这件事现在还没开（${names.join('、')}）`, disabled: [...disabled] };
    }
    return { ok: false, reason: structured ? '这个能力不在清单里' : '没听懂这句话' };
  }

  // 滞回：刚做过同一件事、或还不到最短停留，就别再抖一下。
  // 但「抖一下」的前提是她还在那儿 —— 人已经离开（room.state 不是它、也没在去的路上），
  // 再说一次就是「再去做一遍」，不能拿冷却把她拦在床上说「你还在做」。
  const minHold = Number(model.intent?.minHoldMs ?? 60000);
  const stillThere = !ctx.room || !ctx.room.state
    ? true
    : (ctx.room.state === action || ctx.room.goingTo === action);
  if (action !== 'idle' && stillThere && ctx.lastAction === action &&
      Number.isFinite(ctx.lastActionAt) && now - ctx.lastActionAt < minHold) {
    return { ok: false, reason: '她还在做这件事，不重复起头' };
  }

  // 精力只影响「怎么去」，不影响「去不去」—— 她说了要去，累了也得去，只是没那么起劲。
  const level = Number(ctx.energy?.level);
  let via = parsed?.via || null;
  if (action === 'desk' && !via) {
    via = Number.isFinite(level) && level < 55 ? 'reluctant' : 'happy';
  }

  const task = (caps.tasks && caps.tasks[action]) || null;
  const label = items.find(i => i.id === action)?.name || action;

  return {
    ok: true, action, via, task, label,
    why: why || (matched.length ? `她提到「${matched.join('、')}」` : '她直接给了想做的事'),
    confidence, matched, structured
  };
}

/** 变成演出页能直接吃的事件（parseCommand 的 structured 分支会原样透传）。 */
export function toEvent(intent, source = 'she') {
  if (!intent?.ok) return null;
  return {
    type: intent.action,
    task: intent.task || null,
    via: intent.via || null,
    label: intent.label || intent.action,
    source,
    why: intent.why || ''
  };
}
