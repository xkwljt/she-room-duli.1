// 设备归属：发消息 / 分享这个能力只挂在手机和电脑上（用户 2026-11-12 定案）。
//
// 为什么单独一层：以前她人在窗边、画板前，也能隔着 QQ 工具把消息发出去，
// 房间里的身体既不用起身、发完也不回床 —— 和上一轮「隔着提示词拿到天气」是同款分裂。
// 现在：
//   · 她读到的处境里，只有手机在手 / 坐在电脑前才「发得出消息」；
//   · 她真的发了消息，身体要同步去拿手机（或坐到电脑前）；
//   · 说完话自己回床上发呆，不杵在窗边。
//
// 纯函数、零 IO、零网络：awareness.mjs（她读到的那一行）、serve.mjs（真的发了消息）
// 共用同一份判定和措辞，避免两边各写一版以后漂移。

const DEFAULTS = Object.freeze({
  sendSpots: ['phone', 'desk'],
  lines: {
    phone: '手机就在手边，能看见你发的消息，也能给你发消息、把刚看见的东西分享给你',
    desk: '电脑就在面前，能刷抖音，也能在上面给你发消息、把刚看见的东西分享给你'
  },
  elsewhere: '手机和电脑都不在手边，这会儿发不出消息；想说什么、想分享什么，得先拿起手机或去电脑前。没走过去之前，别说自己发过了',
  returnEnabled: true,
  returnAfterMs: 9000,       // 已经在设备前：最后一条发出后多久回床
  travelGraceMs: 0,          // 不在设备前：等身体真的到位再开始计时（由 /api/room 上报触发）
  fallbackMs: 45000,         // 页面没上报 / 动画卡住，最多等这么久也要回床
  senseMaxAgeMs: 180000      // 「我刚才发了条消息」只算三分钟内的经历，不变成事后日报
});

const asText = (v) => (typeof v === 'string' ? v.trim() : '');
const positive = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** 一处配置来源：model.device 缺字段就逐项退回默认，绝不因为配置写漏就整段失效。 */
export function deviceConf(model = {}) {
  const raw = model?.device && typeof model.device === 'object' ? model.device : {};
  return {
    sendSpots: Array.isArray(raw.sendSpots) && raw.sendSpots.length ? raw.sendSpots : DEFAULTS.sendSpots,
    lines: { ...DEFAULTS.lines, ...(raw.lines && typeof raw.lines === 'object' ? raw.lines : {}) },
    elsewhere: asText(raw.elsewhere) || DEFAULTS.elsewhere,
    returnEnabled: raw.returnEnabled !== false,
    returnAfterMs: positive(raw.returnAfterMs, DEFAULTS.returnAfterMs),
    travelGraceMs: positive(raw.travelGraceMs, DEFAULTS.travelGraceMs),
    fallbackMs: positive(raw.fallbackMs, DEFAULTS.fallbackMs),
    senseMaxAgeMs: positive(raw.senseMaxAgeMs, DEFAULTS.senseMaxAgeMs),
    strict: raw.strict === true
  };
}

/**
 * 她此刻手边有没有能发消息的东西。
 * @returns { canSend, device, line, target, afterMs, travelGraceMs, fallbackMs, senseMaxAgeMs, strict }
 *   line 是给她自己读的一句话，会挂在【你现在能做的事】那一行末尾 —— 桥接白名单不用改，
 *   页面所见与注入逐字一致。
 */
export function deviceStatus(state, model = {}) {
  const conf = deviceConf(model);
  const key = asText(state);
  const device = conf.sendSpots.includes(key) ? key : null;
  const line = device ? (asText(conf.lines[device]) || asText(conf.lines.default)) : conf.elsewhere;
  return {
    canSend: device !== null,
    device,
    line,
    spots: conf.sendSpots.slice(),
    target: 'idle',
    returnEnabled: conf.returnEnabled,
    afterMs: conf.returnAfterMs,
    travelGraceMs: conf.travelGraceMs,
    fallbackMs: conf.fallbackMs,
    senseMaxAgeMs: conf.senseMaxAgeMs,
    strict: conf.strict
  };
}

/** 她真的发过消息后的第一人称感知。没走到设备前一律返回空 —— 不编造「我发过了」。 */
export function deviceSense(device, now = Date.now()) {
  if (device === 'phone') return { text: '我刚才用手机发了条消息', at: now };
  if (device === 'desk') return { text: '我刚才在电脑前发了条消息', at: now };
  return null;
}

/** 回床计划：可单测的纯数据，真正排定时器在 serve.mjs。 */
export function deviceReturnPlan(state, model = {}, now = Date.now()) {
  const st = deviceStatus(state, model);
  if (!st.returnEnabled) return null;
  return {
    canSend: st.canSend,
    device: st.device,
    target: st.target,
    waitForDevice: !st.canSend,
    delayMs: st.canSend ? st.afterMs + st.travelGraceMs : st.afterMs,
    fallbackMs: st.fallbackMs,
    at: now + (st.canSend ? st.afterMs + st.travelGraceMs : st.afterMs)
  };
}
