// 发送门控：她这一刻到底能不能把话发出去（用户 2026-11-18 定案，A 方案）。
//
// 背景：这条链路一直是倒的 —— 她生成回复 → 桥直接发到 QQ → 发完才告诉房间
// 「她发过了」→ 房间才让她去拿手机。永远是事后追认，所以「手机还没拿，消息发了」
// 「手机放下了，消息才到」。用户要的是**到位才触发**：
//
//   1) 所有移动 / 赶路阶段一律不发，包括前往床、窗边或其他动作点的路上；
//   2) 到了床上以后，必须等她看手机、手机举到脸上才允许发；
//   3) 看手机循环里同理，只在她看手机且手机到脸时触发；
//   4) 只有手边真有设备的位置（书桌前的电脑）可以直接说；窗边 / 书架 / 画板
//      必须先走回床边把手机拿起来（2026-11-19 用户改的口径：以前「别处一律能发」，
//      结果她站在窗边也能回话）；
//   0) 例外：她出门了（意识接到桌面上那只身上）—— 整套房间规则不成立，一律放行。
//
// 规则 0 是 2026-11-19 补的：出门以后房间那具身体是空的，没有手机要拿、也没有路要赶，
// 可桥接仍然按「床上没拿手机」问一次、等满 12 秒才超时放行 —— 她每回一句话都要白等。
//
// 冲突时按用户给的优先级：**移动中禁发 > 床上必须用手机**。
// 「出门在外」不参与这个排序：那时候房间里根本没有身体，两张规则都没有对象。
//
// 为什么单独一层、而不是改 device.mjs：
//   device.mjs 回答的是「手边有没有能分享/发消息的设备」，那件事仍然只挂在手机和电脑上
//   （画作分享真的要走到手机前）。这里回答的是「身体此刻允不允许开口」——两件事
//   不完全一样：站在书架前没有手机，但说话不必等手机（规则 4）。分开写，各管一段，
//   免得把画作分享那道闸门顺手放宽了。
//
// 纯函数、零 IO、零网络：serve.mjs（判定 + 等待）、awareness.mjs（她读到的措辞）、
// 桥接（发送前问一次）共用同一份判定，避免两边各写一版以后漂移。

const asText = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export const SEND_GATE_DEFAULTS = Object.freeze({
  enabled: true,
  bedSpot: 'bed',              // 这个 spot 上的状态就是「在床上」
  bedMustUsePhone: true,       // 床上只认 phone（看手机）这一个状态
  phoneFaceDelayMs: 350,       // 进入 phone 后至少过这么久才算「举到脸上」（过渡段播完）
  waitMs: 12000,               // 桥接最多等这么久；等不到就放行，绝不断对话
  pollMs: 200,                 // 房间侧等待时的轮询间隔
  sendSpots: ['phone', 'desk'], // 手边真有设备的位置（只影响措辞，不再影响能不能说话）
  sleepingStates: ['sleep', 'dreamwalk']
});

/** 一处配置来源：sendGate 段缺字段逐项退回默认，写漏一项不至于整段失效。 */
export function sendGateConf(model = {}) {
  const raw = model?.sendGate && typeof model.sendGate === 'object' ? model.sendGate : {};
  const arr = (v, fallback) => (Array.isArray(v) && v.length ? v.map(asText).filter(Boolean) : fallback);
  return {
    enabled: raw.enabled !== false,
    bedSpot: asText(raw.bedSpot) || SEND_GATE_DEFAULTS.bedSpot,
    bedMustUsePhone: raw.bedMustUsePhone !== false,
    phoneFaceDelayMs: Math.max(0, num(raw.phoneFaceDelayMs, SEND_GATE_DEFAULTS.phoneFaceDelayMs)),
    waitMs: Math.max(0, num(raw.waitMs, SEND_GATE_DEFAULTS.waitMs)),
    pollMs: Math.max(50, num(raw.pollMs, SEND_GATE_DEFAULTS.pollMs)),
    sendSpots: arr(raw.sendSpots, SEND_GATE_DEFAULTS.sendSpots.slice()),
    sleepingStates: arr(raw.sleepingStates, SEND_GATE_DEFAULTS.sleepingStates.slice())
  };
}

/**
 * 她此刻能不能把话发出去。
 *
 * @param {object} input
 *   state      页面真实位置（idle / phone / desk / read / draw / window / sleep）
 *   spot       model.states[state].spot（bed / desk / shelf / easel / window）
 *   moving     是否正走在路上（赶路、过渡链在跑、已排上还没走到）
 *   movingTo   要往哪儿去（话术用；没有就空）
 *   faceMs     进入 phone 之后过了多久（页面报的 sinceMs + 上报延迟）
 *   phoneReady 页面是否确认手机已经举在脸前（保留口子，默认按 faceMs 算）
 *   out        她的意识是不是出门了（在他桌面上，房间那具身体是空的）
 * @returns {{ allow:boolean, code:string, why:string, state:string, need:string }}
 *   code：out / moving / need-phone / lifting / asleep / phone / elsewhere / disabled
 *   need：需要她做的那件事（'phone' 表示先拿起手机），没有就 null
 */
export function judgeMessageGate(input = {}, conf = SEND_GATE_DEFAULTS) {
  const state = asText(input.state) || 'idle';
  const spot = asText(input.spot);
  const base = { state, code: '', why: '', need: null, away: false, allow: false };

  if (conf.enabled === false) {
    return { ...base, allow: true, code: 'disabled', why: '门控关着' };
  }

  // ⓪ 出门在外：房间这具身体是空的，规则① ②顶不上（没有路要赶、没有手机要拿）。
  //    放在最前面，也压过「赶路中」：那时候赶路的是她出门前那个念头，不是她。
  if (input.out === true) {
    return { ...base, allow: true, code: 'out', why: '人出门了，在他桌面上' };
  }

  // ① 移动 / 赶路：最高优先级。人在路上，一句话也不许发 ——
  //    哪怕她心里想去的是手机、「到了就用手机」，现在也还在路上。
  if (input.moving === true) {
    return { ...base, allow: false, code: 'moving', why: '还在路上' };
  }

  // ② 床上：只认 phone。idle / sleep / dreamwalk 都不行。
  if (conf.bedMustUsePhone && spot && spot === conf.bedSpot) {
    if (conf.sleepingStates.includes(state)) {
      return { ...base, allow: false, code: 'asleep', why: '人睡着 / 梦游着' };
    }
    if (state !== 'phone') {
      return { ...base, allow: false, code: 'need-phone', why: '手机还没拿起来', need: 'phone' };
    }
    // ③ 看手机：进入循环了，但还得等手机真的举到脸前（过渡段播完）。
    const faceMs = num(input.faceMs, Number.POSITIVE_INFINITY);
    if (input.phoneReady !== true && faceMs < conf.phoneFaceDelayMs) {
      return { ...base, allow: false, code: 'lifting', why: '手机刚拿起来，还没举到脸前', need: 'phone' };
    }
    return { ...base, allow: true, code: 'phone', why: '手机举在脸前' };
  }
  // 床上但没开「必须用手机」：位置本身就够了。
  if (spot && spot === conf.bedSpot) {
    return { ...base, allow: true, code: 'elsewhere', why: '人在床上' };
  }

  // ④ 手边真有设备的位置（书桌那台电脑）：可以直接说。
  //    2026-11-19 改：以前这里是「别处一律可以发」—— 结果她站在窗边 / 书架前
  //    也能回话，用户的原话是「预期是在床上拿手机回复」。现在只有真能发消息的
  //    位置放行；窗边、书架、画板一律要求先回床拿手机（need 会给桥接，房间会推她走）。
  if (conf.sendSpots.includes(state)) {
    return { ...base, allow: true, code: 'elsewhere', why: '手边有设备，说话不用等手机' };
  }
  return {
    ...base,
    allow: false,
    code: 'need-phone',
    away: true,
    why: '不在床上，手边也没有手机',
    need: 'phone'
  };
}

/**
 * 给她自己读的一句话（挂在【你现在能做的事】那行末尾）。
 * 只写看得见的事实 + 这条规矩，不写实现词（没有 clip 名、没有能力 id）。
 */
export function messageGateLine(judge, opts = {}) {
  const code = asText(judge?.code);
  const to = asText(opts.movingTo) || '那边';
  switch (code) {
    case 'disabled':
      return '';
    case 'out':
      // 出门在外：她在桌面上，说话不用拿手机 —— 这句规矩在这儿不成立，一个字都不写。
      // （那边的能力清单由 awareness 的出门分支给，不由这里补。）
      return '';
    case 'moving':
      // 路上不带手机这件事得说清，否则她会以为「走到就能说」。
      return `正往${to}去的路上，脚还没站稳 —— 这时候一句话也发不出去，站定了再说。`;
    case 'asleep':
      return '人睡着的时候不开口；等醒了、把手机拿起来再说。';
    case 'need-phone':
      // 不在床上（窗边 / 书架 / 画板）：说清「得先走回去」这件事，
      // 不然她会以为站在原地也能把话说完。
      return judge?.away
        ? '你现在不在床上，手边也没有手机 —— 想跟他说话，先走回床边把手机拿起来；站在这儿说的话发不出去。'
        : '手机还在床头那一片，想跟他说话得先把它拿起来；拿起来之前先别应声。';
    case 'lifting':
      return '手机刚拿到手，还没举到脸前；举起来了才能看清、也才能回他。';
    case 'phone':
      return '手机就举在脸前，看得见他的消息、也发得出话；刚看见的东西这会儿就能分享给他。';
    default:
      // elsewhere：手上有活儿，但说话是张口就行的。
      // 坐在电脑前是另一回事：那台机器也能发消息、也能把看见的东西分享出去。
      return opts.hasDevice
        ? '手上的事没停，人就在电脑前 —— 话发得出去，看见的东西也能分享给他。'
        : '手上的事没停，但说话不用等手机 —— 话说得出去；只是想把看见的东西分享给他，得先去拿手机或坐到电脑前。';
  }
}

/** 桥接侧日志 / health 用的短标签。 */
export function gateTag(judge) {
  const code = asText(judge?.code) || 'unknown';
  return judge?.allow ? `放行(${code})` : `等待(${code})`;
}
