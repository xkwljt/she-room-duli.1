// 指令解析：把一句话变成一个演出事件。零 token，纯规则，可预测。
//
// 设计要点：
// 1. 意图按 model.commands.intents 的数组顺序判 —— 越靠前优先级越高。
//    所以「别刷了」必须先于「刷抖音」，否则一句话里同时有「刷」和「别刷」会判反。
// 2. 打分而不是命中断：命中的词越多越可信，boost 词（电脑/开机）额外加分。
//    但同一条意图的多条 boost 只取最高一次、不叠加 —— 「电脑」和「开电脑」说的是同一件事，
//    不该给两分。这样「打开电脑看会抖音吧」（1 + 0.5）照样压过单纯的「去电脑前」（1）。
// 3. 上层（DeepSeek harness）可以直接发结构化事件 {type,task}，跳过这里。
//    这里只负责「人话 -> 事件」这一段。
//
// 返回：{ ok, type, task, label, score, matched, text }
// ok=false 表示没听懂 —— 调用方应如实说没听懂，不要猜一个动作演。

const PUNCT = /[\s，。！？、,.!?~～"'“”‘’()（）:：;；/\\|]+/g;
const BOOST = 0.5;                       // 单条 boost 的分值（同一意图内只加一次）

export function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(PUNCT, '')
    .trim();
}

export function parseCommand(input, model) {
  // 已经是结构化事件了（harness 直接发的），原样透传。
  if (input && typeof input === 'object' && input.type) {
    return {
      ok: true,
      type: input.type,
      task: input.task ?? null,
      via: input.via ?? null,          // v9：看电脑开心 / 犹豫的入边分支
      label: input.label ?? input.type,
      score: 99,
      matched: [],
      text: input.text ?? '',
      structured: true
    };
  }

  const text = String(input ?? '');
  const flat = normalize(text);
  if (!flat) return { ok: false, type: null, task: null, label: null, score: 0, matched: [], text };

  const intents = model?.commands?.intents || [];
  const unless = model?.commands?.unless || [];
  let best = null;

  for (const intent of intents) {
    // 带否定的说法不往书桌引：「不要打开电脑」不是「去电脑前」。
    // 只拦正向意图（desk）；「别刷了」这类否定本来就写在 rest 的 any 里。
    if (intent.type === 'desk') {
      if ((intent.unless || unless).some(w => flat.includes(normalize(w)))) continue;
    }
    const matched = [];
    let score = 0;
    for (const word of intent.any || []) {
      if (flat.includes(normalize(word))) { score += 1; matched.push(word); }
    }
    if (!score) continue;                       // 这条意图一个词都没命中
    // boost 只取最高一次：电脑 / 开电脑 / 桌上 撞在一起也只加一次分。
    let boost = 0;
    for (const word of intent.boost || []) {
      if (flat.includes(normalize(word))) { boost = BOOST; matched.push(`+${word}`); }
    }
    score += boost;
    // 并列时取靠前的（数组顺序 = 优先级），所以用 > 而不是 >=
    if (!best || score > best.score) {
      best = { ok: true, type: intent.type, task: intent.task ?? null, label: intent.label, score, matched, text };
    }
  }

  if (!best) return { ok: false, type: null, task: null, label: null, score: 0, matched: [], text };
  return best;
}

// 指令 -> 引擎事件。引擎只认 type，task 单独带（进入书桌时启动插件）。
export function toEvent(parsed) {
  if (!parsed?.ok) return null;
  return { type: parsed.type, task: parsed.task ?? null, label: parsed.label, text: parsed.text };
}
