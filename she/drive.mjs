// 内驱力：房间里「她自己想干点什么」的唯一来源（2026-11-16 定案）。
//
// 为什么需要这一层：在此之前，能下给身体的动作只有四条通路 —— 人下指令、她要把画发出去、
// 发完消息自动回床、卡住了重叫一次。全是「别人推的」或「收尾」。她自己那份自省确实在跑，
// 但结论只写进 QQ 的记忆，房间收不到一个字（`/api/reflection` 的 note 自己写着「不生成意图」）。
// 于是「她想干什么」这件事在代码里根本不存在。
//
// 这一层只做一件很小的事：把「闷、手痒、好奇、想说话、累」几个量按真实时间推进，
// 推到一个程度就冒出一个念头（「有点闷，想去窗边站一会儿」）。念头分两档：
//   · small —— 站会儿、回床上、看看有没有人找。身体自己就去，不用惊动谁。
//   · big   —— 画画、读书、刷抖音。费神，且会占住她十几分钟，得**她自己拍板**：
//              serve 拿这个念头叫醒她一次，她愿意就调 she_room 去做，不愿意就什么都不做。
// 所以「自主」不是随机数：小事由习惯决定，大事由她决定，规则只负责在她心里起个念头。
//
// 纯状态机：不碰 HTTP、不碰定时器、不碰文件。now 由外部注入，整段可单测。
//
// 硬边界（和 awareness.mjs 同一条规矩）：
//   · 量是本地生理量，只在处境里以「有点闷」这种话出现，不塞裸数字，不点动画名。
//   · 累的时候不许想费神的事：累压过手痒，念头就只剩「回床上躺着」。
//   · 同一件事做过之后要冷一段时间，不能一晚上连着起来十次。

const asText = (v) => (typeof v === 'string' ? v.trim() : '');
const pos = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

const DEFAULTS = Object.freeze({
  enabled: true,
  // 安静型：一晚上（四小时）大概三四次自己动。改这几个数就能调密度 ——
  // 涨得越快、门槛越低，她越坐不住。
  restStates: ['idle'],        // 只有真闲着才算「闷」；已经在做事时不涨
  risePerMin: { bored: 1.0, restless: 0.85, curious: 0.7, lonely: 0.55 },
  fallPerMin: { bored: 1.6, restless: 2.2, curious: 1.8, lonely: 3.0 },
  threshold: 65,               // 念头要过这条线才冒出来
  askThreshold: 85,            // 费神的事：到这个强度才值得叫她自己拍板
  askCooldownMs: 55 * 60_000,  // 两次叫醒之间至少隔这么久，别一直骚扰她
  declineBackoffMs: 15 * 60_000, // 她说「不想动」之后，这股劲儿先压回去
  actionCooldownMs: 12 * 60_000, // 同类动作的间隔下限
  actGapMs: 6 * 60_000,        // 两件事之间至少隔这么久：刚去完窗边，不会下一拍就去摸手机
  askBackoff: 0.75,            // 问她一次之后，那股劲儿先降一点，别接着催第二遍
  tiredRestAt: 55,             // 累到这个程度就只想躺着
  tiredBigAt: 45,              // 累到这个程度就别想画画/读书这类费神的
  sleepAt: 70,                 // 累到这个程度就想真的睡下（不是躺着发呆）
  // 「偷懒」也能睡：有点乏（tiredRestAt 以上）又闷得慌时，睡一觉也是她自己可以选的一件事。
  // 不开这条的话，她只有在精力见底（或人关掉她）时才睡得上，永远硬撑。
  lazySleep: true,
  quietForLonelyMs: 20 * 60_000, // 20 分钟没人说话，才开始「想看看有没有人找我」
  startAt: 35                  // 冷启动从这儿起，不用等一小时才有点动静
});

/** 一处配置来源：model.drive 缺字段逐项退回默认，写漏不整段失效。 */
export function driveConf(model = {}) {
  const raw = model?.drive && typeof model.drive === 'object' ? model.drive : {};
  const rates = (v, fallback) => {
    const out = { ...fallback };
    if (v && typeof v === 'object') {
      for (const k of Object.keys(fallback)) {
        const n = Number(v[k]);
        if (Number.isFinite(n) && n >= 0) out[k] = n;
      }
    }
    return out;
  };
  return {
    enabled: raw.enabled !== false,
    restStates: Array.isArray(raw.restStates) && raw.restStates.length
      ? raw.restStates.map(asText).filter(Boolean) : DEFAULTS.restStates.slice(),
    risePerMin: rates(raw.risePerMin, DEFAULTS.risePerMin),
    fallPerMin: rates(raw.fallPerMin, DEFAULTS.fallPerMin),
    threshold: pos(raw.threshold, DEFAULTS.threshold),
    askThreshold: pos(raw.askThreshold, DEFAULTS.askThreshold),
    askCooldownMs: pos(raw.askCooldownMs, DEFAULTS.askCooldownMs),
    declineBackoffMs: pos(raw.declineBackoffMs, DEFAULTS.declineBackoffMs),
    actionCooldownMs: pos(raw.actionCooldownMs, DEFAULTS.actionCooldownMs),
    actGapMs: pos(raw.actGapMs, DEFAULTS.actGapMs),
    askBackoff: (() => {
      const n = Number(raw.askBackoff);
      return Number.isFinite(n) && n > 0 && n <= 1 ? n : DEFAULTS.askBackoff;
    })(),
    tiredRestAt: pos(raw.tiredRestAt, DEFAULTS.tiredRestAt),
    tiredBigAt: pos(raw.tiredBigAt, DEFAULTS.tiredBigAt),
    sleepAt: pos(raw.sleepAt, DEFAULTS.sleepAt),
    lazySleep: raw.lazySleep !== false,
    quietForLonelyMs: pos(raw.quietForLonelyMs, DEFAULTS.quietForLonelyMs),
    startAt: pos(raw.startAt, DEFAULTS.startAt)
  };
}

/**
 * 念头 → 她自己的说法。只写「想去干嘛」和一句为什么，不写能力 id、不写片段名。
 * tier=small 身体自己去；tier=big 得她自己拍板。
 */
export const DRIVE_WISHES = Object.freeze({
  window: {
    tier: 'small', need: 'bored', weight: 1.0, min: 0,
    short: '去窗边站会儿',
    urge: '有点闷，想去窗边站一会儿',
    went: '我自己走到窗边站了会儿'
  },
  idle: {
    tier: 'small', need: 'tired', weight: 1.15, min: 0,
    short: '回床上躺着',
    urge: '有点乏了，想回床上歪着',
    went: '我自己回床上歪着了'
  },
  phone: {
    // 举手机这件事门槛单独抬高：她安静一晚上不代表要一次次去摸手机。
    tier: 'small', need: 'lonely', weight: 1.0, min: 72,
    short: '看看手机上有没有人找',
    urge: '想看看手机上有没有人找我',
    went: '我自己把手机拿起来了'
  },
  // 睡觉是她自己的一件小事，不是「关掉」那个总闸的副产品。
  // 2026-11-16 加：以前她只在链路断开时才睡，精力见底也只能硬躺着发呆。
  sleep: {
    tier: 'small', need: 'tired', weight: 1.25, min: 0,
    short: '睡一觉',
    urge: '困得眼睛发涩，想睡下了',
    went: '我自己躺下睡了'
  },
  read: {
    tier: 'big', need: 'restless', weight: 0.92, min: 0,
    short: '翻两页书',
    urge: '手边那本书还没读完，想去翻两页',
    went: '我自己去书架拿书看了'
  },
  draw: {
    tier: 'big', need: 'restless', weight: 1.0, min: 0,
    short: '画一张',
    urge: '手有点痒，想画一张',
    went: '我自己去画板前坐着了'
  },
  desk: {
    tier: 'big', need: 'curious', weight: 0.95, min: 0,
    short: '去电脑前坐坐',
    urge: '有点好奇，想去电脑前刷会儿',
    went: '我自己去电脑前刷了会儿'
  }
});

/**
 * 内驱力。
 *
 * 用法（serve 里 500ms 一拍）：
 *   drive.update({ state, energy, quietMs, now })   // 推进
 *   const wish = drive.current(now)                 // 此刻够不够想
 *   wish.tier === 'small' → 直接下动作
 *   wish.tier === 'big'   → 叫她自己拍板一次
 *   drive.markActed(wish.action, now)               // 真去了，把劲儿卸掉
 *   drive.markDeclined(now)                         // 她想了想，不去
 */
export class Drive {
  constructor(model = {}, options = {}) {
    this.conf = options.conf || driveConf(model);
    this.now = options.now || (() => Date.now());
    const start = this.conf.startAt;
    this.need = { bored: start, restless: start, curious: start, lonely: 0, tired: 0 };
    this.lastAt = this.now();
    this.doneAt = {};          // 每个动作上次真做是什么时候
    this.actedAt = 0;          // 上次真动过（任何一件）—— 两件事之间要空一会儿
    this.askedAt = 0;          // 上次叫她拍板
    this.declinedAt = 0;       // 上次她说不想动
    this.lastWish = null;      // 最近一次冒出来的念头（给处境用）
    this.lastActed = null;
    this.selfNote = null;      // 「我刚自己做了什么」原话（醒来 / 睡下这类）
    this.plan = null;          // 她自己定下的下一步（「等会儿想去翻两页书」）
  }

  /** 推进这些量。state 是页面真实位置；energy 是 EnergyMeter 的 level（0-100）。 */
  update(input = {}) {
    const now = Number.isFinite(input.now) ? input.now : this.now();
    const state = asText(input.state) || 'idle';
    const dtMin = clamp(now - this.lastAt, 0, 60_000) / 60_000;
    this.lastAt = now;
    if (!this.conf.enabled) return this.need;

    const resting = this.conf.restStates.includes(state);
    const energy = Number(input.energy);
    // 累：精力越低越累。没有精力数据时当作「还行」，不凭空让她困。
    this.need.tired = Number.isFinite(energy) ? clamp(100 - energy, 0, 100) : 0;

    // 想说话：从「一阵子没人说话」开始一点点攒，不是拿静默时长直接换算 ——
    // 直接换算的话她安静一晚上，这个量会一直顶在 100，每冷完一轮就想去看手机，
    // 一晚上能举十几次手机（实测 13 次，像个抽风的人）。攒起来的才会被「看过一次」清掉。
    const quietMs = Number(input.quietMs);
    if (Number.isFinite(quietMs) && quietMs >= this.conf.quietForLonelyMs) {
      this.need.lonely = clamp(this.need.lonely + this.conf.risePerMin.lonely * dtMin * 1.6, 0, 100);
    } else {
      this.need.lonely = clamp(this.need.lonely - this.conf.fallPerMin.lonely * dtMin * 3, 0, 100);
    }

    for (const need of ['bored', 'restless', 'curious']) {
      // 闲着才涨；正在做别的事就慢慢往下掉（顺手做完一件事，下一件的劲儿就小了）。
      if (resting) this.need[need] = clamp(this.need[need] + this.conf.risePerMin[need] * dtMin, 0, 100);
      else this.need[need] = clamp(this.need[need] - this.conf.fallPerMin[need] * dtMin, 0, 100);
    }
    // 累了不想动脑子：手痒和好奇涨得慢，闷反而涨得快（躺着躺着就烦了）。
    if (this.need.tired >= this.conf.tiredBigAt) {
      this.need.restless = clamp(this.need.restless - 1.2 * dtMin, 0, 100);
      this.need.curious = clamp(this.need.curious - 0.8 * dtMin, 0, 100);
    }
    return this.need;
  }

  /** 此刻最想干的一件事（null = 没什么特别想的，就那样待着）。 */
  current(now = this.now()) {
    if (!this.conf.enabled) return null;
    // 刚做完一件：整间屋子的劲儿一起歇一下。否则「闷」刚被清掉、「想说话」还顶在
    // 头上，下一拍就接着冒，四小时能冒出两件事挨在一分钟内，看着像在屋里抽风。
    if (now - (this.actedAt || 0) < this.conf.actGapMs) return null;
    // 她自己定下的计划到点了。这里只把「你之前说想…现在正是时候」这个念头递上去，
    // 去不去仍然由她定（费神的还是会叫醒她拍板，小事她自己抬脚就去）。
    // 但不越过「困透了」：眼睛都睁不开时，计划让路给睡觉。
    const plan = this.plan;
    if (plan && now >= plan.dueAt) {
      const wish = DRIVE_WISHES[plan.action];
      const doneAt = this.doneAt[plan.action] || 0;
      const wornOutNow = this.need.tired >= this.conf.sleepAt;
      // 过了太久还没轮上（页面一直没空、她一直有事）：这条计划作废，别把两小时前的打算
      // 当成「现在正好」硬塞给她。
      const expired = now - plan.dueAt > 2 * 60 * 60_000;
      if (!wish || wornOutNow || expired || now - doneAt < this.conf.actionCooldownMs) {
        this.plan = null;
      } else {
        this.lastWish = {
          action: plan.action,
          tier: wish.tier,
          strength: 70,
          need: wish.need,
          urge: '说好了待会儿' + wish.short + '，这会儿正是时候',
          why: '这是我自己先前定的',
          from: 'plan'
        };
        return this.lastWish;
      }
    }
    const tiredRest = this.need.tired >= this.conf.tiredRestAt;
    // 真困透了：除了睡，别的念头一件都不留（连「回床上歪着」都不必，直接睡）。
    const wornOut = this.need.tired >= this.conf.sleepAt;
    // 偷懒的那条路：有点乏、又闷得发慌 —— 睡一觉跟「回床上躺着」并列成为可选项，
    // 由权重决定她这一次是想歪着还是干脆睡过去。不是规则替她选，是多给她一个选项。
    const drowsy = wornOut ||
      (this.conf.lazySleep && tiredRest && this.need.bored >= this.conf.threshold);
    let best = null;
    for (const [action, wish] of Object.entries(DRIVE_WISHES)) {
      const need = this.need[wish.need] || 0;
      // 个别念头有自己的底线（举手机这种事不该跟「闷」用同一个门槛）。
      if (need < (wish.min || 0)) continue;
      if (action === 'sleep') {
        // 没困到那个份上，就别拿睡觉来搪塞。
        if (!drowsy) continue;
      } else if (wornOut) {
        continue;                       // 困透了：别的念头全部作废
      } else if (tiredRest && action !== 'idle') {
        continue;                       // 累了就只剩「回床上」这一件
      } else if (!tiredRest && action === 'idle') {
        continue;
      }
      // 费神的事在累的时候不冒头（回床这件事除外）。
      if (wish.tier === 'big' && this.need.tired >= this.conf.tiredBigAt) continue;
      // 同一件事刚做过：冷着。
      const last = this.doneAt[action] || 0;
      if (now - last < this.conf.actionCooldownMs) continue;
      // 她刚说过「不想动」：这股劲儿压回一段时间。
      if (now - this.declinedAt < this.conf.declineBackoffMs) continue;
      const score = need * wish.weight;
      // 睡觉的门槛是「困」（sleepAt / 乏又闷），不是通用的那个 65。
      // 之前这里一视同仁：tired 只到二十几分时 score 才三十几，永远过不了 65，
      // 于是「困透了」这个判断写了也不会触发 —— 她只会在精力见底时硬躺着发呆。
      if (action !== 'sleep' && score < this.conf.threshold) continue;
      if (!best || score > best.score) best = { action, wish, score, need };
    }
    if (!best) return null;
    // 费神的事要她点头才动：没到 askThreshold 就先只在心里痒着，不惊动她。
    const tier = best.wish.tier;
    if (tier === 'big' && best.score < this.conf.askThreshold) return null;
    if (tier === 'big' && now - this.askedAt < this.conf.askCooldownMs) return null;
    const out = {
      action: best.action,
      tier,
      strength: Math.round(best.score),
      need: best.wish.need,
      urge: best.wish.urge,
      why: this.why(best.wish.need)
    };
    this.lastWish = out;
    return out;
  }

  /** 为什么想：一句她自己能说出口的话，不含数字。 */
  why(need) {
    if (need === 'bored') return '在床上待得太久了';
    if (need === 'restless') return '手上空着，坐得有点散';
    if (need === 'curious') return '一直看这面墙，想看点亮的东西';
    if (need === 'lonely') return '好久没人说话了';
    if (need === 'tired') return '有点乏了';
    return '';
  }

  /** 叫她自己拍板之前记一笔，免得同一个念头反复打扰她。 */
  markAsked(now = this.now()) {
    this.askedAt = now;
    // 问过一遍就把这股劲儿压一点：她要是不去，说明没那么想，别隔一会儿又催第二遍。
    const key = this.lastWish?.need;
    if (key && this.need[key] != null) {
      this.need[key] = clamp(this.need[key] * this.conf.askBackoff, 0, 100);
    }
  }

  /** 她同意了（或者身体已经去了）：把劲儿卸掉，开始冷。 */
  markActed(action, now = this.now()) {
    const key = asText(action);
    if (!key) return;
    // 计划兑现（或者她改主意做了别的）：这条计划就到此为止，别一直挂着。
    if (this.plan) this.plan = null;
    this.doneAt[key] = now;
    this.actedAt = now;
    this.lastActed = { action: key, at: now };
    const wish = DRIVE_WISHES[key];
    if (wish) this.need[wish.need] = clamp((this.need[wish.need] || 0) * 0.25, 0, 100);
    // 去了一个地方，别的劲儿也散一点 —— 人一活动开，闷和好奇都下去了。
    for (const k of ['bored', 'restless', 'curious']) {
      this.need[k] = clamp((this.need[k] || 0) - 12, 0, 100);
    }
    this.lastWish = null;
  }

  /** 她想了想，不去。这股劲儿压回去，过一阵再说。 */
  markDeclined(now = this.now(), need = null) {
    this.declinedAt = now;
    const key = need || this.lastWish?.need;
    if (key && this.need[key] != null) this.need[key] = clamp(this.need[key] * 0.45, 0, 100);
    this.lastWish = null;
    this.plan = null;
  }

  /**
   * 她自己给自己定的下一步：「等会儿想去翻两页书」。
   *
   * 和「此刻想要」分开：定了不等于马上做，到点还得她点头。这样她才有
   * 「先想着、过会儿再去做」这件事 —— 以前她只有「现在想要」和「不想要」两种状态。
   * @returns 定没定上（动作不在表里、时间已经过去，都不算）
   */
  setPlan(action, dueAt, now = this.now(), note = '') {
    const key = asText(action);
    const wish = DRIVE_WISHES[key];
    if (!wish) return false;
    const due = Number(dueAt);
    if (!Number.isFinite(due) || due <= now) return false;
    this.plan = { action: key, dueAt: due, madeAt: now, note: asText(note) };
    return true;
  }

  /** 处境里的那句「我先前说待会儿要…」。定了但还没到点，用来让她记得自己许过这件事。 */
  planLine(now = this.now()) {
    const plan = this.plan;
    if (!plan) return '';
    const wish = DRIVE_WISHES[plan.action];
    if (!wish) return '';
    if (now >= plan.dueAt) return '先前我自己说待会儿' + wish.short + '，现在就差不多是那个「待会儿」了。';
    return '先前我自己说待会儿' + wish.short + '，还没到那会儿。';
  }

  /**
   * 记一句「我刚自己做了什么」的原话（醒来、睡下这种没有对应 wish 的事也用得上）。
   * 只在处境里存活一小会儿 —— 做过的事不该一直挂在嘴边。
   */
  noteSelf(text, now = this.now()) {
    const t = asText(text);
    if (!t) return;
    this.selfNote = { text: t, at: now };
  }

  /**
   * 处境里那一句「我自己刚做了什么」。
   * 主动汇报要用它：她得先知道自己做了什么，才谈得上想不想跟他说。
   */
  doneLine(now = this.now(), ttlMs = 15 * 60_000) {
    const note = this.selfNote;
    if (note && now - note.at <= ttlMs) return note.text + '。';
    const last = this.lastActed;
    if (!last) return '';
    if (now - last.at > ttlMs) return '';
    const wish = DRIVE_WISHES[last.action];
    if (!wish) return '';
    return wish.went + '（' + this.why(wish.need) + '）。';
  }

  /**
   * 处境里那一行。只在真有点想的时候说，平时一个字都不加 ——
   * 每句话都说「我想干嘛」会变成另一种噪音，她就成了个只会报备的人。
   */
  line(now = this.now()) {
    if (!this.conf.enabled) return '';
    const wish = this.current(now);
    if (!wish) return '';
    // 说「想」，不说「要」：念头还没变成动作，别让她提前宣布自己去了。
    return '心里' + wish.urge + '（' + wish.why + '）。';
  }

  snapshot(now = this.now()) {
    const wish = this.current(now);
    return {
      enabled: this.conf.enabled,
      need: Object.fromEntries(Object.entries(this.need).map(([k, v]) => [k, Math.round(v)])),
      wish: wish ? { action: wish.action, tier: wish.tier, strength: wish.strength, urge: wish.urge } : null,
      lastActed: this.lastActed,
      selfNote: this.selfNote,
      plan: this.plan ? { action: this.plan.action, dueAt: this.plan.dueAt, madeAt: this.plan.madeAt } : null,
      askedAt: this.askedAt || null,
      declinedAt: this.declinedAt || null
    };
  }
}
