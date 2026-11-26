// 桌面上的她自己动起来：把 pet-actions.json 那套语义规则接上真身体。
//
// 为什么要有这一层：
//   `pet-actions.mjs` 只回答「现在允许演哪一条、为什么」，它不碰定时器、不碰网络、不记状态。
//   插件自己那套 `animationWeights` 是纯随机抽（80% 落随机小动作），抽到什么全看运气 ——
//   于是「她为什么突然跳宅舞」永远没有答案。我们早就把权重压成 idle:100 让它别再乱抽，
//   但压完的代价是：不算她自己动，桌面那只就只会呼吸。
//
// 这一层补的就是中间那段：按时问一次「她现在有没有理由动」，有就演，演完记下来，
// 让她等下聊天时说得出口（「我刚才偷吃了点零食」）。
//
// 三条硬规矩（和 drive.mjs 同一条思路：自主不是随机数）：
//   · 每一次自主动作都必须说得出「因为……所以……」，说不出来就不演（planNext 的 why）。
//   · 不演错比多演重要：任何一道闸门不过就跳过，宁可一动不动。
//   · 只在桌面上用：她在屋里那具身体归 drive.mjs 管，两套同时跑会打架（一个往窗边、
//     一个跳宅舞），所以 carrier !== 'desk' 时这一层整个停。
//
// 纯逻辑：now 由外部注入、播放靠回调、不 import 网络层 —— 整段可单测。

import { planNext, computeFacts, loadCatalog } from './pet-actions.mjs';

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v) => clamp(v, 0, 1);

export const AUTONOMY_DEFAULTS = Object.freeze({
  tickMs: 20_000,          // 多久问一次「现在要不要动」。问得太勤只是白算，动得勤不勤由 budget 管。
  eventTtlMs: 10 * 60_000, // 「他刚夸我」这类事件的有效期：十分钟后就不该再拿它当由头
  moodStart: 60,
  moodHome: 55,            // 心情自己往这里回落（不悲不喜）
  moodDriftPerMin: 0.4,    // 每分钟回落多少
  senseTtlMs: 5 * 60_000,  // 「我刚才干了什么」在处境里挂多久
  recentMax: 12,           // 记住最近演过的几条（防重复 + 同池上限要用）
  ignoredAfterSec: 2700,   // 45 分钟没人跟她说话 → 记一条「被冷落」
  ignoredCooldownMs: 60 * 60_000,
  speakCooldownMs: 90_000  // 自主动作想开口说话时的冷却（别一句接一句）
});

/**
 * 真实天气文字 → 闸门认的粗粒度天气。
 *
 * 为什么不能直接用文字：闸门里写的是 `snow` / `hot` / `cold` 这种机器词，
 * 而 `terminal.weatherLive().text` 是给人看的「外面实际是晴，18.3℃」。
 * 中间这层翻译必须在一处，否则每个调用点各写一套正则，早晚有一处漏掉「小雨」。
 *
 * 判定顺序有讲究：先看有没有雨雪（比温度更具体），再看温度覆盖冷热 ——
 * 因为「晴 + 32℃」在语义上是热天，不是「晴天适合荡秋千」。
 * 但温度**不能**盖掉雨雪：零下二度飘着雪，是「下雪」，不是「冷」——
 * 盖掉了她就会在下雪天挑「涮火锅」以外的冷天动作，雪景动画永远出不来。
 */
export function weatherKey(text) {
  const s = String(text || '');
  if (!s) return null;
  const t = /(-?\d+(?:\.\d+)?)\s*℃/.exec(s);
  const temp = t ? Number(t[1]) : null;
  let key = null;
  if (/雪/.test(s)) key = 'snow';
  else if (/雨|雷|阵雨/.test(s)) key = 'rain';
  else if (/晴/.test(s)) key = 'clear';
  else if (/阴|多云|霾|雾/.test(s)) key = 'cloudy';
  if (temp !== null && (key === null || key === 'clear' || key === 'cloudy')) {
    if (temp >= 30) key = 'hot';
    else if (temp <= 6) key = 'cold';
  }
  return key;
}

// 他的语气 → 事件。只认最明显的几种，模糊的一律不猜（猜错比不知道更糟：
// 她会在没有由头的时候突然撒娇，或者明明是玩笑却当成挨骂）。
const HIM_RULES = [
  { name: 'scolded', re: /(闭嘴|别闹|烦死|讨厌你|滚|笨死|又错了|不许|别说)/ },
  { name: 'praised', re: /(真好|好可爱|喜欢你|厉害|棒|夸|乖|爱死|你最|挺好的|不错)/ },
  { name: 'greet', re: /^(在吗|在不在|早|早安|晚安|你好|嗨|hi|hello)/i },
  { name: 'gift', re: /(送你|给你买|礼物|红包)/ }
];

/** 他这句话算哪种事件（认不出返回 null，不硬猜）。 */
export function classifyHim(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  for (const r of HIM_RULES) if (r.re.test(s)) return r.name;
  return null;
}

const MOOD_EFFECT = Object.freeze({
  praised: +10, goodNews: +8, gift: +8,
  scolded: -14, lost: -8, error: -6, ignored: -5, startle: -4
});

/**
 * 建一个「桌面自主」驱动器。
 *
 * @param {object} opts
 *   catalog  语义表（默认读 pet-actions.json）
 *   play     async (clip, mode) => {ok, error?}  —— 真去演（serve 里接 petLink.act）
 *   speak    async (text) => void               —— 想开口时用（接气泡）
 *   conf     覆盖 AUTONOMY_DEFAULTS
 *   clock    () => ms（测试可冻）
 *   log      (line) => void
 */
export function createAutonomy(opts = {}) {
  const conf = { ...AUTONOMY_DEFAULTS, ...(opts.conf || {}) };
  // 语义表读不出来（文件被改坏 / 路径不对）就当成「一条动作都没有」：
  // planNext 会返回 no-candidate，桌面上一动不动 —— 宁可不演，也不凭印象演。
  let catalog = opts.catalog;
  if (!catalog) {
    try { catalog = loadCatalog(); }
    catch (error) { catalog = { actions: [], rules: {} }; }
  }
  const play = typeof opts.play === 'function' ? opts.play : async () => ({ ok: false, error: 'no-play' });
  const speak = typeof opts.speak === 'function' ? opts.speak : null;
  const clock = typeof opts.clock === 'function' ? opts.clock : () => Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  let mood = clamp(num(conf.moodStart, 60), 0, 100);
  let moodAt = clock();
  let events = [];                 // [{ name, at }]
  let lastActAt = 0;
  let hourKey = -1;
  let hourCount = 0;
  let recentClips = [];
  let recentPools = [];
  let lastAct = null;              // 最近一次真演了的那条
  let lastTry = null;              // 最近一次问了但没演（原因留在里面，排障用）
  let lastSpokeAt = 0;
  let lastIgnoredAt = 0;
  let playing = false;
  let acts = 0;                    // 开机以来她自己动了几次（诊断口径）

  /** 心情往 moodHome 回落。隔得越久回落越多，但不跨过 home。 */
  const driftMood = (nowMs) => {
    const dtMin = Math.max(0, (nowMs - moodAt) / 60_000);
    if (dtMin >= 0.5) {
      const gap = conf.moodHome - mood;
      const step = Math.min(Math.abs(gap), num(conf.moodDriftPerMin, 0.4) * dtMin);
      mood = clamp(mood + Math.sign(gap) * step, 0, 100);
      moodAt = nowMs;
    }
    return mood;
  };

  /** 记一件事。事件有有效期，心情当场跟着动。 */
  const note = (name, at = clock()) => {
    const key = String(name || '').trim();
    if (!key) return false;
    driftMood(at);
    events.push({ name: key, at });
    events = events.filter((e) => at - e.at <= num(conf.eventTtlMs, 600_000));
    const eff = MOOD_EFFECT[key];
    if (eff) { mood = clamp(mood + eff, 0, 100); moodAt = at; }
    return true;
  };

  /** 他发来一句话：认得出情绪才记（认不出就只当「有人在跟我说话」，不记事件）。 */
  const noteMessage = (text, who = 'him', at = clock()) => {
    if (who !== 'him') return null;
    const kind = classifyHim(text);
    if (kind) note(kind, at);
    return kind;
  };

  /**
   * 问一次「现在要不要动」，要动就动。
   *
   * @param {object} base  serve 那边的事实：carrier / idleSec / energy(0-100 或 0-1) /
   *                       workStatus / weather(文字或机器词) / festivals
   * @returns {{acted:boolean, clip?:string, why?:string, skip?:string}}
   */
  const tick = async (base = {}) => {
    const nowMs = clock();
    const now = new Date(nowMs);

    // 每小时额度：按「自然小时」清零，而不是滑动窗口 —— 滑动窗口会在整点时
    // 出现「刚演完两次，额度又满了」的怪事，也不好跟人解释。
    const hk = Math.floor(nowMs / 3_600_000);
    if (hk !== hourKey) { hourKey = hk; hourCount = 0; }

    const rawEnergy = num(base.energy, 100);
    const energy01 = clamp01(rawEnergy > 1 ? rawEnergy / 100 : rawEnergy);
    const idleSec = Math.max(0, num(base.idleSec, 0));

    // 冷落：安静太久记一条，但一小时最多一条 —— 不然每二十秒一条，她的心情会被自己刷到谷底。
    if (idleSec >= num(conf.ignoredAfterSec, 2700) && nowMs - lastIgnoredAt > num(conf.ignoredCooldownMs, 3_600_000)) {
      lastIgnoredAt = nowMs;
      note('ignored', nowMs);
    }

    const weather = base.weather === undefined || base.weather === null
      ? null
      : (/^[a-z]+$/.test(String(base.weather)) ? String(base.weather) : weatherKey(base.weather));

    const ctx = {
      carrier: base.carrier || 'room',
      now,
      idleSec,
      energy: energy01,
      mood: driftMood(nowMs),
      workStatus: typeof base.workStatus === 'string' ? base.workStatus : null,
      hourCount,
      lastActAt: lastActAt || undefined,
      sinceLastActSec: lastActAt ? (nowMs - lastActAt) / 1000 : undefined,
      recentClips,
      recentPools,
      facts: {
        weather,
        events: events.map((e) => e.name),
        festivals: Array.isArray(base.festivals) ? base.festivals : undefined,
        birthday: base.birthday === true,
        gift: base.gift === true
      }
    };

    const plan = planNext(catalog, ctx);
    if (!plan || !plan.clip) {
      lastTry = { at: nowMs, skip: plan?.skip || 'no-plan', text: plan?.text || null };
      return { acted: false, skip: lastTry.skip, text: lastTry.text };
    }
    // 上一段还没演完就不要再起一段：两段动作叠着演，看起来像抽筋。
    if (playing) return { acted: false, skip: 'busy' };

    playing = true;
    let r = null;
    try {
      r = await play(plan.clip, plan.mode);
    } catch (error) {
      r = { ok: false, error: String(error?.message || error) };
    } finally {
      playing = false;
    }
    if (!r || r.ok === false) {
      // 演失败不占额度、不记进「演过」：这不是她演过了，是没演成。
      lastTry = { at: nowMs, skip: 'play-failed', clip: plan.clip, error: r?.error || 'unknown' };
      log(`[自主] 没演成 ${plan.clip}：${r?.error || 'unknown'}`);
      note('error', nowMs);
      return { acted: false, skip: 'play-failed', clip: plan.clip, error: r?.error || null };
    }

    lastActAt = nowMs;
    hourCount += 1;
    acts += 1;
    recentClips = [plan.clip, ...recentClips].slice(0, Math.max(1, num(conf.recentMax, 12)));
    recentPools = [plan.pool, ...recentPools].slice(0, Math.max(1, num(conf.recentMax, 12)));
    lastAct = { at: nowMs, clip: plan.clip, need: plan.need, emotion: plan.emotion, pool: plan.pool, why: plan.why, tell: plan.tell };
    lastTry = null;
    log(`[自主] ${plan.clip}（${plan.need}｜${plan.emotion}）因为${plan.why}`);

    // 「想他」那一档，安静够久、心情也不差时她会开口 —— 开口走气泡，不额外打扰。
    if (plan.speak && speak && nowMs - lastSpokeAt >= num(conf.speakCooldownMs, 90_000)) {
      lastSpokeAt = nowMs;
      try { await speak(plan.tell); } catch { /* 说话失败不影响她演过了 */ }
    }
    return { acted: true, clip: plan.clip, why: plan.why, need: plan.need, emotion: plan.emotion, pool: plan.pool };
  };

  /**
   * 给处境用的「我刚才自己干了什么」。桥接的 recent 只认「我」开头，所以前缀按这个来。
   * 过期就返回空串 —— 一刻钟前蹦的那两下，现在不该还挂在嘴边。
   *
   * 2026-11-22：身体分开了，说法也要分开。动作是**桌面上那具**演的，回屋以后
   * 再说「我刚才骑了会儿木马」，屋里这具就会把它当成自己刚干的事（用户的原话：
   * 「她现在分不清方便面的动作，还有桌宠的动作，混了」）。所以带了 at 就在句子里标出来。
   */
  const senseLine = (ttlMs = num(conf.senseTtlMs, 300_000), ctx = {}) => {
    if (!lastAct || !lastAct.tell) return '';
    if (clock() - lastAct.at > ttlMs) return '';
    const body = String(lastAct.tell).replace(/^我/, '');
    const at = String(ctx?.at || '');
    // 只在「现在不在桌面上」时才补地点：人还在桌面上，说「在桌面上」是废话。
    const where = at && at !== 'desk' ? '在桌面上' : '';
    return '我刚才' + where + body;
  };

  const status = () => ({
    mood: Math.round(driftMood(clock())),
    acts,
    hourCount,
    lastAct: lastAct ? { at: lastAct.at, clip: lastAct.clip, why: lastAct.why, need: lastAct.need, emotion: lastAct.emotion } : null,
    lastTry,
    recentClips: recentClips.slice(0, 6),
    recentPools: recentPools.slice(0, 6),
    events: events.map((e) => e.name),
    line: senseLine()
  });

  return { tick, note, noteMessage, senseLine, status, catalog, conf };
}

/** 给文档/排障：把当前上下文摊平成一句话（不参与判定）。 */
export function explainContext(base = {}) {
  const f = computeFacts({ ...base, now: base.now instanceof Date ? base.now : new Date(base.now ?? Date.now()) });
  const seasonCn = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' }[f.season] || f.season;
  // 深夜是「她困了」那一段（23:30–06:30），夜里的前半夜还没到那个点 —— 两个说法别混。
  const phase = f.night ? '深夜' : (f.hour >= 20 || f.hour < 6) ? '夜里' : f.morning ? '早晨' : '白天';
  return `${f.hour}时｜${seasonCn}｜${phase}`
    + `${f.meal ? '｜' + f.meal + '饭点' : ''}｜精力${Math.round(f.energy * 100)}｜寂寞${Math.round(f.needs.seek * 100)}`;
}
