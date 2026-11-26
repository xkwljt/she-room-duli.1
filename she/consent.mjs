// 「他要我做的事，我这会儿接不接。」—— 她说不的权利。
//
// 以前这条线是单向的：他一句「你等下画一张」，身体立刻起身。哪怕她刚躺下、刚画完、
// 累得眼睛都睁不开。那不是「她听话」，是她根本没有「不去」这个动作。
//
// 这里补的就是那一个动作。边界写死，免得又滑回「指令驱动」：
//   · 只审「要她出力 / 挪地方」的几件事（draw / desk / read / window）。
//     去拿手机看消息、睡下、醒来这些是接口语义，拒了就是链路断了，不在这儿审。
//   · 只审「应他要求」的那种。她自己想去的（「我去翻两页书」）不问，问也多余。
//   · 拒绝必须有理由，而且理由是她能说出口的：累、刚做过、被支使太密、心里正想着别的。
//     不带理由的随机拒绝叫「抽风」，不叫脾气 —— 所以随机项最多 8 分，永远不够单独拒绝。
//   · 拒绝率要克制：精力正常、没被连番支使时，接受度默认很高。她是可以说不，不是不肯动。
//   · 同一件事连着拒两次之后，第三次放行：否则他会被一堵软墙挡住，叫什么都叫不动。
//
// 纯函数，零网络、零 IO，可直接单测。

const DEFAULTS = Object.freeze({
  enabled: true,
  // 只审这三种「要他批准的」事。idle / rest / sleep / wake / phone 不审。
  judged: ['draw', 'desk', 'read', 'window'],
  at: 62,                    // 分数到这儿才真的不去（0-100）
  hardTiredAt: 32,           // 精力低到这儿，不用算分，直接不去（眼睛睁不开那种）
  tiredAt: { mid: 45, low: 55 },   // 45 以下重、55 以下轻
  score: {
    tiredHard: 40, tiredMid: 30, tiredLow: 12,
    sameAction: 32,            // 刚做过同一件
    crowdedHeavy: 34, crowdedMid: 14,
    conflict: 34,              // 她心里正想着别的
    keen: -45,                 // 她此刻正好想做这件事
    noise: 8                   // 人格里的那点懒，最多 8 分
  },
  sameActionMs: 8 * 60_000,
  crowdedWindowMs: 30 * 60_000,
  crowdedAt: [3, 5],           // 窗口内被安排 3 次起算热闹，5 次起算连番
  repeatRefusalMs: 3 * 60_000, // 拒了之后三分钟内同一个要求再来一次，沿用上次那句
  forgiveAfterRefusals: 2      // 连拒两次之后放行一次，别把他关在门外
});

/** 动作 → 她嘴里的说法。不要把能力 id 漏进台词里。 */
const WORDS = Object.freeze({
  draw: { verb: '画', short: '画一张', ask: '他让你画一张' },
  desk: { verb: '去电脑前坐着', short: '去电脑前坐坐', ask: '他让你去电脑前' },
  read: { verb: '看书', short: '翻两页书', ask: '他让你翻两页书' },
  window: { verb: '去窗边站着', short: '去窗边站会儿', ask: '他让你去窗边' }
});

const norm = (s) => String(s ?? '').replace(/\s+/g, '');
const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * 这句话是不是「他在指使她」。他自己开口发的（user_message）算；
 * 她把自己要做的事写进 say 时带上了来源（「他要我画一张」「你让我去电脑前」）也算。
 * 剩下的（「我去翻两页书」）是她自己的念头，不审。
 */
const ASKED_RE = /(他|你)(刚才|刚刚|又|一直|非要|突然)?(让|叫|要|说让|说叫|想让我|希望|命令|吩咐|安排)(我|人家)?/;

export function looksAsked(text) {
  const s = norm(text);
  if (!s) return false;
  return ASKED_RE.test(s);
}

/** 一处配置来源：model.consent 缺字段逐项退回默认，写漏不整段失效。 */
export function consentConf(model = {}) {
  const raw = model?.consent && typeof model.consent === 'object' ? model.consent : {};
  const judged = Array.isArray(raw.judged) && raw.judged.length
    ? raw.judged.map((v) => String(v || '').trim()).filter(Boolean)
    : DEFAULTS.judged.slice();
  const at = num(raw.at, DEFAULTS.at);
  const tier = raw.tiredAt && typeof raw.tiredAt === 'object' ? raw.tiredAt : {};
  const score = raw.score && typeof raw.score === 'object' ? raw.score : {};
  const pick = (key) => num(score[key], DEFAULTS.score[key]);
  return {
    enabled: raw.enabled !== false,
    judged,
    at: Math.max(0, Math.min(100, at)),
    hardTiredAt: Math.max(0, Math.min(100, num(raw.hardTiredAt, DEFAULTS.hardTiredAt))),
    tiredAt: {
      mid: num(tier.mid, DEFAULTS.tiredAt.mid),
      low: num(tier.low, DEFAULTS.tiredAt.low)
    },
    score: {
      tiredHard: pick('tiredHard'), tiredMid: pick('tiredMid'), tiredLow: pick('tiredLow'),
      sameAction: pick('sameAction'),
      crowdedHeavy: pick('crowdedHeavy'), crowdedMid: pick('crowdedMid'),
      conflict: pick('conflict'), keen: pick('keen'), noise: pick('noise')
    },
    sameActionMs: num(raw.sameActionMs, DEFAULTS.sameActionMs),
    crowdedWindowMs: num(raw.crowdedWindowMs, DEFAULTS.crowdedWindowMs),
    crowdedAt: Array.isArray(raw.crowdedAt) && raw.crowdedAt.length >= 2
      ? [num(raw.crowdedAt[0], 3), num(raw.crowdedAt[1], 5)]
      : DEFAULTS.crowdedAt.slice(),
    repeatRefusalMs: num(raw.repeatRefusalMs, DEFAULTS.repeatRefusalMs),
    forgiveAfterRefusals: num(raw.forgiveAfterRefusals, DEFAULTS.forgiveAfterRefusals)
  };
}

function lineFor(main, action) {
  const w = WORDS[action] || { verb: '动', short: '挪地方', ask: '他让你动一动' };
  if (main === 'hard') return `我眼睛都快睁不开了，${w.short}的事先搁一搁。`;
  if (main === 'tired') return `这会儿真没力气${w.verb}，让我再歪一会儿。`;
  if (main === 'same') return '这才刚做完，让我缓一缓。';
  if (main === 'crowded') return '你一会儿一个主意，我还没喘匀呢。';
  if (main === 'conflict') return '我本来想干点别的，这会儿不想改主意。';
  return `这会儿不太想${w.verb}。`;
}

/**
 * 他让她去做一件事，她接不接。
 *
 * @param {object} input
 *   action   要她做的能力 id
 *   text     原始那句话（判「是不是他指使的」）
 *   source   来源：user_message / she_said / ...（他自己发的直接算指使）
 *   energy   精力 0-100
 *   wish     drive.lastWish（她此刻冒出来的念头，可空）
 *   asks     近 crowdedWindowMs 内被安排过几次
 *   actedAt  同一动作上次真做的时间（history[action]）
 *   refusals 同一动作最近被拒的时刻数组
 *   now, rand
 * @returns {{judged:boolean, accept:boolean, mode:'accept'|'refuse'|'repeat',
 *            score:number, why:string, line:string, ask:string, reasons:string[]}}
 */
export function judgeDirective(input = {}, model = {}) {
  const conf = consentConf(model);
  const action = String(input.action || '').trim();
  const now = num(input.now, Date.now());
  const words = WORDS[action] || { short: '这件事', verb: '做', ask: '他让你做事' };
  const out = (extra) => ({
    judged: false, accept: true, mode: 'accept', score: 0, why: '', line: '',
    ask: words.ask, reasons: [], ...extra
  });

  if (!conf.enabled) return out({ why: '拒绝权关着' });
  if (!action || !conf.judged.includes(action)) return out({ why: '这件事不归她拍板' });

  // 是不是他提出来的。他自己发的消息一律算；她自己写的 say 要看有没有带上来源。
  const source = String(input.source || '');
  const fromHim = /^(user|him|user_message)/.test(source);
  if (!fromHim && !looksAsked(input.text)) return out({ why: '这是她自己想做的' });

  const energy = num(input.energy, NaN);
  const c = conf.score;
  const reasons = [];
  const parts = [];            // 每条理由各贡献了几分 —— 台词只说最重的那个
  let score = 0;
  let hard = false;
  const add = (key, points) => {
    if (!points) return;
    score += points;
    reasons.push(key);
    parts.push({ key, points });
  };

  // 累：最硬的一条，也是她说得出口的那条。
  if (Number.isFinite(energy)) {
    if (energy <= conf.hardTiredAt) { hard = true; add('hard', c.tiredHard); }
    else if (energy <= conf.tiredAt.mid) add('tired', c.tiredMid);
    else if (energy <= conf.tiredAt.low) add('tired', c.tiredLow);
  }

  // 同一件事刚做过：她刚放下笔，别紧接着又一张。
  const lastSame = num(input.actedAt, 0);
  if (lastSame > 0 && now - lastSame < conf.sameActionMs) add('same', c.sameAction);

  // 被支使太密：半小时里一会儿一个。
  const asks = num(input.asks, 0);
  const [mid, heavy] = conf.crowdedAt;
  if (asks >= heavy) add('crowded', c.crowdedHeavy);
  else if (asks >= mid) add('crowded', c.crowdedMid);

  // 她心里正想着别的：这会儿让她掉头，她不愿意。
  const wish = input.wish && typeof input.wish === 'object' ? input.wish : null;
  const wishAction = String(wish?.action || '');
  const wishStrength = num(wish?.strength, 0);
  if (wishAction && wishAction === action) {
    add('keen', c.keen);                 // 正想做，乐得去
  } else if (wishAction && wishStrength >= 70) {
    add('conflict', c.conflict);
  }

  // 人格里的那点懒：最多 8 分，单独永远不够拒绝（不然就是抽风）。
  const rand = num(input.rand, 0);
  score += Math.min(c.noise, Math.max(0, Math.min(1, rand)) * c.noise);

  // 连拒两次之后放行一次：她能说不，但不能把他挡在门外一整晚。
  const refusals = Array.isArray(input.refusals) ? input.refusals : [];
  const recentSame = refusals.filter((r) => r && r.action === action && now - num(r.at, 0) < 10 * 60_000);
  if (recentSame.length >= conf.forgiveAfterRefusals) {
    return out({ score: Math.round(score), why: '连着拒了几次，这次不再拦' });
  }
  // 三分钟内同一个要求又来了：沿用上次那句，不重新掷一次，免得翻来覆去。
  const fresh = recentSame.find((r) => now - num(r.at, 0) < conf.repeatRefusalMs);
  if (fresh) {
    return {
      judged: true, accept: false, mode: 'repeat', score: Math.round(score),
      why: fresh.why || '刚说过不去', line: fresh.line || lineFor('tired', action),
      ask: words.ask, reasons: ['repeat']
    };
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const accepted = !hard && clamped < conf.at;
  if (accepted) {
    return out({ judged: true, score: clamped, why: hard ? '累透了' : '这会儿还愿意' });
  }
  // 台词只挑最主要的那一条理由说，别一口气抱怨三句：
  // 谁在这件事上占的分最多就说谁 —— 累到 20 分和「刚做完」同分时，说的是累。
  const top = parts.filter((p) => p.key !== 'keen').sort((a, b) => b.points - a.points)[0];
  const main = hard ? 'hard' : (top?.key || 'tired');
  const whyText = {
    hard: '累透了', tired: '没力气', same: '刚做过', crowded: '被支使太密', conflict: '心里想着别的'
  }[main] || '不想动';
  return {
    judged: true, accept: false, mode: 'refuse', score: clamped, why: whyText,
    line: lineFor(main, action), ask: words.ask, reasons
  };
}
