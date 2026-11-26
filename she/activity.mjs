// 活动占用与消息调度（用户 2026-11-12 定案）。
//
// 现场问题：她在 QQ 里说「下床，走到画板前坐下，开始画一张」，房间刚把 draw 发出去，
// 5 秒后她又调 qq_send_message 说「行，我这就下床」—— 回响层立刻下发 phone，
// 身体刚起步就被拽回床上拿手机，画面闪一下，画画没了。
//
// 现在按「身体一次只做一件事」排：
//   ① 同一回合里「要去画画」和「要回消息」一起来 → **先回消息，回完再去画画**；
//      所以「要去画画」先压住 settleMs，等这一回合说完才动身（其它活动不受影响，不延迟）。
//   ② 画画（含出发段）是**占用类活动**：手占着，期间消息只攒着，不下发任何动作、不打断循环；
//      一直循环到她说「画完了」（或兜底时限）才放笔回床。
//   ③ 画完回床后才看攒下的消息：她在处境里读到「想回得先拿起手机」，由她自己决定要不要去看。
//      房间不替她补演一次「回消息」，也不假装她画着画就把话发了。
//   ④ 电脑前刷视频是**就地回消息**：她本来就坐在设备前，回一条不移动、不回床，继续刷。
//   ⑤（2026-11-14）床上发呆时**用户消息一到**就先去拿手机：以前「去拿手机」只在她
//      真的调了 qq_send_* 之后才回响，那时文字早发出去了；她在床上自己先说要去画板，
//      2.5 秒缓冲又等不到十几秒后的发送工具，整轮就跳过了手机。现在把「有消息到了」
//      这个事实接进来（回响层只认事实、不解析内容）：先拿手机 → 她回消息 → 再去做别的。
//      她在画板 / 电脑前 / 自己正在别处做事时不拽回来（「除非她自己想去」）。
//
// 纯状态机：不碰 HTTP、不碰定时器、不碰文件。now / push / runMessage 全由外部注入，
// 所以可以整段单测；真正的 setInterval 和 /api/room 上报在 serve.mjs 里驱动 tick。

const DEFAULTS = Object.freeze({
  busyStates: ['draw'],        // 手占着、不能回消息、不能被打断
  replyInPlace: ['desk'],      // 设备就在面前，回消息不用起身
  settleMs: 2500,              // 「要去画画」压住多久，等同回合消息；必须小于 she_room 的 3 秒观察窗口
  inPlaceSettleMs: 3000,       // 就地回完消息，稍停一下再接着做事
  activeTimeoutMs: 60000,      // 页面没上报 / 动画卡住，活动最多占多久；要长于设备层 45s 回床兜底
  maxBusyMs: 480000,           // 画画兜底 8 分钟：说了画完就立刻收，没说也别永远循环
  pendingTtlMs: 600000,        // 攒下的消息十分钟后就不再提，免得变成事后日报
  incomingStates: ['idle'],    // 只有床上发呆收到消息才自动先去拿手机；别处不打断她自己想做的事
  incomingTimeoutMs: 90000,    // 她一直没回也别把身体永远锁在「等回消息」上
  // 收笔之后身体本该播完结束段回床。页面被切到后台、视频被浏览器掐停时，动作链
  // 会永远停在画板前 —— 2026-11-14 实测她收笔后原地待了 5 分钟，处境一直写
  // 「在画板」，用户问她画完没，她只能答「还没摸着笔」。
  // 25 秒 = 画板循环剩余最多 10 秒 + 回床段 10.13 秒 + 余量：正常播不会误判，
  // 真卡住了才认「人已经回床」，别让整间屋子跟着页面一起冻住。
  escapeMs: 25000,
  // 2026-11-15：她心里想去某处、页面却一直没跟上（后台节流 / 服务断过 / 动作链卡住），
  // intent 会永远挂着，处境就一遍遍写「正往那边走，还没到」—— 他看着画面没动，
  // 她也只能照着这句话解释「卡在半路上」。过了 90 秒就把这股劲儿放下：
  // 位置回到页面实际报的那个，只改内部状态，不替她说话、不催身体。
  intentTtlMs: 90000,
  lines: {
    busy: '手上还画着呢，这会儿回不了消息，也不用急着起身；等画完了再去看。',
    // 2026-11-14 用户定案「只加提醒，不强制」：她画画时消息进来只记进 unseen，
    // awaitingReply 是不设的，处境就只剩「回不了消息」—— 她压根不知道有人在等，
    // 于是先慢慢画完再回（实测晚 1 分钟）。这行只把「欠着一条」说出来，不拉她起身。
    busyUnseen: '手上还画着呢，不过他发过消息、我还没回 —— 这一笔画完就去拿手机，别让他一直等着。',
    pending: '刚才画画的时候你发过消息，我还没顾上看；想回得先拿起手机或去电脑前。',
    incoming: '刚来了一条消息，我得先拿起手机才看、才回得了；回完这句再去做别的。',
    // held：已经收到「去画画」，只是在等同回合这句话说完。必须写明「就这几秒」，
    // 否则她会在 QQ 里如实说「我试着下床去画板，没动」—— 那是 she_room 的 3 秒观察
    // 窗口看不到 v0.12 的 7 秒缓冲导致的（见 model.activity._settleMsNote）。
    held: '我已经决定去画板了，这句话说完就动身，就这几秒，别再说自己没动。',
    // waiting：画画被排在回消息之后（同回合先回消息）。告诉她「回完就去」，不用干等。
    waiting: '先回完这条消息，回完就起身去画板，不用一直躺着等。'
  }
});

const asText = (v) => (typeof v === 'string' ? v.trim() : '');
const positive = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** 一处配置来源：model.activity 缺字段逐项退回默认，写漏不整段失效。 */
export function activityConf(model = {}) {
  const raw = model?.activity && typeof model.activity === 'object' ? model.activity : {};
  const list = (v, fallback) => (Array.isArray(v) && v.length ? v.map(asText).filter(Boolean) : fallback.slice());
  return {
    busyStates: list(raw.busyStates, DEFAULTS.busyStates),
    replyInPlace: list(raw.replyInPlace, DEFAULTS.replyInPlace),
    settleMs: positive(raw.settleMs, DEFAULTS.settleMs),
    inPlaceSettleMs: positive(raw.inPlaceSettleMs, DEFAULTS.inPlaceSettleMs),
    activeTimeoutMs: positive(raw.activeTimeoutMs, DEFAULTS.activeTimeoutMs),
    maxBusyMs: positive(raw.maxBusyMs, DEFAULTS.maxBusyMs),
    pendingTtlMs: positive(raw.pendingTtlMs, DEFAULTS.pendingTtlMs),
    incomingStates: list(raw.incomingStates, DEFAULTS.incomingStates),
    incomingTimeoutMs: positive(raw.incomingTimeoutMs, DEFAULTS.incomingTimeoutMs),
    escapeMs: positive(raw.escapeMs, DEFAULTS.escapeMs),
    intentTtlMs: positive(raw.intentTtlMs, DEFAULTS.intentTtlMs),
    lines: { ...DEFAULTS.lines, ...(raw.lines && typeof raw.lines === 'object' ? raw.lines : {}) }
  };
}

/** 这个位置身体能不能回消息、会不会被打断。 */
export function classify(state, conf = activityConf()) {
  const key = asText(state);
  return {
    state: key,
    busy: conf.busyStates.includes(key),
    inPlace: conf.replyInPlace.includes(key)
  };
}

/** 她说「画完了」吗？只认完成式，「等我画完」「还没画完」都不算。 */
export function finishIntent(text) {
  const flat = String(text ?? '').replace(/[\s，。！？、,.!?~～"'“”‘’()（）]/g, '');
  if (!flat || /(还没画|没画完|没画好|画不完|等我把画|等我画完|正在画)/.test(flat)) return false;
  return /(画完了|画好了|画完啦|画好啦|收笔了|搁笔了|画够了|画累了|不画了|不想画了|画完回床|放下画板)/.test(flat);
}

/**
 * 挂在【你现在能做的事】末尾的活动规则。复用已白名单的 tag，桥接零改动，
 * 页面所见与真正注入逐字一致。没有活动时返回 ''，老行为一字不变。
 */
export function activityTail(state, conf = activityConf(), options = {}) {
  const { busy = false, pending = 0, unseen = 0, held = false, waiting = 0, incoming = false, finished = false } = options;
  // finished：这一档已经收过笔，身体还在播回床动画 —— 不能再念「手上还画着」。
  if (!finished && (busy || conf.busyStates.includes(asText(state)))) {
    // 画着画着来了消息：照实说她还在画，也要把「欠着一条没回」说出来。
    // 只提醒，不抢身体 —— 要不要现在就放手，是她自己的判断。
    return unseen > 0 ? conf.lines.busyUnseen : conf.lines.busy;
  }
  if (pending > 0) return conf.lines.pending;
  // 先看手机再回话、回完才做别的：这几秒里最要紧的就是这一件，别被「去画画」盖过去。
  if (incoming) return conf.lines.incoming;
  if (waiting > 0) return conf.lines.waiting;
  if (held) return conf.lines.held;
  return '';
}

/**
 * 一条活动流。外部只调四个入口：submitActivity / submitMessage / finish / noteRoom，
 * 再加一个 tick 推进。所有下发都经注入的 push / runMessage，本身零副作用。
 */
export class ActivityFlow {
  constructor(options = {}) {
    this.conf = activityConf(options.model || {});
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.push = typeof options.push === 'function' ? options.push : () => {};
    this.runMessage = typeof options.runMessage === 'function' ? options.runMessage : () => ({});
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.held = null;          // { event, at }：压住、等同回合消息的忙碌活动
    this.active = null;        // { kind, type, at, settleAt, entered }：已派发、等身体做完
    this.waiting = [];         // 等活动完成后才派发的事件
    this.pending = [];         // 画画期间攒下的消息（只记，不演）
    // 她在忙时**用户发来的**消息（只记事实）：以前这里什么都不留，收笔以后没有
    // 任何东西提醒她「有人在等你回」，她就躺回床上用文字工具回，画好的图一直留在画板上。
    this.unseen = [];
    // 用户刚发来消息、她还没回。dispatched=true 表示已经替她把「去拿手机」派下去了，
    // 用来去重（她随后自己又说「我去拿手机」时不重复起身）。
    this.awaitingReply = null; // { at, source, dispatched }
    this.busySince = null;     // 她真的到了画板的时刻；null = 没在画（不能用 0，时钟可能从 0 起）
    // 2026-11-14：收笔之后身体还得把「回床」那段动画播完（画板循环 10 秒 + 回床 10 秒），
    // 这期间页面每 2 秒还在报 draw。以前 noteRoom 会拿它重新起 busySince，
    // 于是她明明已经收笔，处境里却继续说「手上还画着呢」——她就只能答「不知道画完没」。
    // finishedFrom 记下「这一档已经收过笔」，同一档位不再重起忙碌；真离开这一档才清掉。
    this.finishedFrom = null;
    // 收笔后身体迟迟没回床（页面后台/视频停住）——见 checkStuck。
    this.stuck = null;
    // 2026-11-14 本质改造：**她自己认为的身体位置**。
    // 以前「我在哪」唯一的来源是页面上报（roomSnapshot），也就是让执行器反过来定义她；
    // 页面一被切到后台，她的自我认知就变成一个自己解释不了的矛盾（明明要去画板，
    // 处境里却还写着「躺在床上」；明明收了笔，处境里却写着「在画画 5 分钟」）。
    // 现在她一旦决定去哪，意图当场成立（intent），页面上报只负责**确认**它。
    // 意图没被确认 = 「我想去，身体还没跟上」，这同样是真话，而且她能照实说出来。
    this.intent = null;        // { state, at, why }
    this.lastBody = null;      // 最近一次「意图被身体确认」的记录（at / state / tookMs）
    // 他一口气连着发消息：身体只起一次身，但她的回话得知道「这是连着来的几条」——
    // 否则她一条一句地换动作，看着就像动作追不上话。
    this.burst = null;         // { count, firstAt, lastAt }
    // 最近一次替她派「去拿手机」的时刻：收笔兜底（tick ③.5）用它做节流，
    // 免得页面一直没跟上时每 500ms 派一条，把命令队列刷爆。
    this.lastRiseAt = 0;
    this.lastState = null;
    this.lastFinish = null;
    this.dispatchCount = 0;
  }

  /** 在画画，或正在去画板的路上 —— 两种都不许被消息拽回来。 */
  /** 她心里已经决定要动身去哪：意图当场成立，不等页面点头。 */
  _setIntent(state, why = '') {
    const key = asText(state);
    if (!key) return;
    if (this.intent && this.intent.state === key) {
      if (why) this.intent.why = asText(why);
      return;
    }
    this.intent = { state: key, at: this.now(), why: asText(why) };
  }

  /**
   * 她「自己认为」此刻身体在哪 —— 从意图推，不等页面回报。
   *
   * confirmed=true ：意图和页面上报一致（或本来就没有意图，位置就是页面报的那个）。
   * confirmed=false：她想动，身体还没到 —— target 是她想去的地方，seen 是页面报的地方，
   *                    lagMs 是这股劲儿憋了多久。超过 escapeMs 就是「叫不动」。
   * 纯读，不改状态（确认发生在 noteRoom，过期由 tick 清理）。
   */
  bodyIntent(state = this.lastState, now = this.now()) {
    const cur = asText(state);
    if (!this.intent) {
      return { state: cur, confirmed: true, target: null, seen: cur, lagMs: 0, why: null };
    }
    const lagMs = Math.max(0, now - this.intent.at);
    if (this.intent.state === cur) {
      return { state: cur, confirmed: true, target: null, seen: cur, lagMs, why: null };
    }
    return {
      state: this.intent.state, confirmed: false,
      target: this.intent.state, seen: cur, lagMs, why: this.intent.why
    };
  }

  /**
   * 她想动、身体却没跟上，而且已经憋过 escapeMs —— 就是「叫不动」。
   * 以前这一条只认「收笔后没回床」，其实起身去画板、去拿手机被页面吞掉时一模一样：
   * 对外说的话必须从「我以为我在那儿」换成「我想去，但身体没动弹」。
   * 只改说法，不催页面跳帧：页面真动了会自己报新状态，这里随即作废。
   */
  checkStuck(now = this.now()) {
    const b = this.bodyIntent(this.lastState, now);
    if (b.confirmed || b.lagMs < this.conf.escapeMs) { this.stuck = null; return false; }
    if (!this.stuck || this.stuck.from !== b.seen || this.stuck.to !== b.state) {
      this.stuck = { from: b.seen, to: b.state, at: now, resentAt: 0 };
    }
    return true;
  }

  /** 给 serve 读：现在是否处于「收笔了但身体没回来」的兜底态。 */
  stuckNow() {
    return this.stuck;
  }

  isBusy(state = this.lastState) {
    const cur = asText(state);
    // 这一档已经收过笔（画完了 / 兜底收笔）：身体还在播回床动画，但事儿已经完了，
    // 不能再对她说「手上还画着」。
    if (this.finishedFrom && this.finishedFrom === cur) return false;
    return this.conf.busyStates.includes(cur) ||
      Boolean(this.active && this.active.kind === 'activity');
  }

  pendingCount(now = this.now()) {
    this.pending = this.pending.filter((p) => now - p.at < this.conf.pendingTtlMs);
    return this.pending.length;
  }

  /** 她忙的时候，用户发来了但还没被看见的消息（同一条连发只算一条）。 */
  unseenCount(now = this.now()) {
    this.unseen = this.unseen.filter((p) => now - p.at < this.conf.pendingTtlMs);
    return this.unseen.length;
  }

  /** 已经替她派过「先去拿手机」了吗（serve 用它给 landText 去重）。 */
  hasIncoming() {
    return Boolean(this.awaitingReply?.dispatched);
  }

  /**
   * 用户发来一条消息。回响层只给「有消息到了」这个事实，不给内容判定。
   *   · 床上发呆 → 先派「拿手机」，身体占住；她随后想做的事排队，等回完消息才动身；
   *   · 画板 / 电脑前 → 不打断、不移动（就地看）；
   *   · 她自己在别处（窗边、书架…）→ 不拽回来，按「除非她自己想去」处理。
   */
  submitIncoming(hit, state = this.lastState) {
    const now = this.now();
    const cls = classify(state, this.conf);
    const source = asText(hit?.source) || 'user_message';
    // 连发计数：30 秒内再来一条算同一串，超过就重新数。
    if (this.burst && now - this.burst.lastAt <= 30_000) {
      this.burst.count += 1;
      this.burst.lastAt = now;
    } else {
      this.burst = { count: 1, firstAt: now, lastAt: now };
    }

    // 正在画画 / 正在去画板：不抢身体。这里不往 pending 里记一条 —— pending 记的是
    // 「她自己想发而没发成」，由 submitMessage 按老规则记，避免一条消息被数两次。
    // 但用户发来的这件事必须留痕（unseen）：收笔回床后要靠它把身体重新派到手机前，
    // 否则她就躺回去用文字回，画好的图一辈子发不出去。
    if (cls.busy || this.isBusy(state)) {
      this.unseen.push({ at: now, source });
      this.unseenCount(now);
      return { handled: true, result: 'queued', why: '在画画，先攒着，不抢身体' };
    }
    const at = asText(state);
    // 人就在手机 / 电脑前：回一条不用起身。
    const atDevice = at === 'phone' || at === 'desk' || cls.inPlace;
    // 她已经在往设备去的路上（派过、人还没到）：这一条不用再派一次。
    // 不只算「别人派她去的」：她自己刚发了消息、正走过去，也算在路上 ——
    // 不然两条前后脚到的消息会推出两条拿手机，画面抖一下。
    const traveling = Boolean(this.active && this.active.kind === 'message' && !this.active.entered);
    // 「有消息在等」这个事实先记下来，处境用它说「刚来了条消息，得先拿起手机」。
    // 注意这里**不再**拿它当闸门：它只描述「欠着一条」，不决定要不要起身。
    this.awaitingReply = { at: now, source, dispatched: atDevice || traveling };

    if (atDevice) {
      return { handled: true, result: 'in_place', why: '手机/电脑就在手边，就地看消息，不动' };
    }
    // 一串连发只起身一次：还在同一段路上，只把等待起点往后挪。
    if (traveling) {
      return { handled: true, result: 'already', why: '已经在往手机去了，不重复起身' };
    }
    if (!this.conf.incomingStates.includes(at)) {
      return { handled: true, result: 'elsewhere', why: '她自己正在别处做事，不把她拽回来' };
    }

    // 2026-11-14（他看到的「回消息但不用手机」）：
    // 这里以前先看 this.awaitingReply 就回 already，可那个标记只在她真的调了发送工具
    // 时才清。18:07 那轮就是这样漏掉的 —— 她正在回上一条（身体占着'出话'那一档），
    // 新消息只留下一个「等着」的标记、没派过起身；此后每条消息都被判成「已经在等回」，
    // 她一直躺在床上一句句把话发出去，动画里根本没拿手机。现在只按「人到底在不在
    // 设备前」判：不在就派起身，那个标记不再挡路。

    // 命令只是入队：页面从发呆循环的衔接帧起步，不打断任何片段，零跳帧。
    this.push({ type: 'phone', source, hurry: true, why: '收到消息，先拿起手机才回得了' });
    this.awaitingReply.dispatched = true;
    this.lastRiseAt = now;
    // 她心里已经动身了：处境从这一秒起就是「想去看手机」，
    // 不必等页面报 phone 才敢承认（页面卡住时它永远报不上来）。
    this._setIntent('phone', 'incoming');
    this.active = {
      kind: 'message', type: 'phone', at: now, entered: false, incoming: true,
      settleAt: now + this.conf.incomingTimeoutMs
    };
    return { handled: true, result: 'travel', why: '先看手机，回完消息再做别的' };
  }

  /** 她说想做一个占用类活动（现在是画画）。非占用类返回 {handled:false}，调用方照老路下发。 */
  submitActivity(event, state = this.lastState) {
    if (!event || !this.conf.busyStates.includes(asText(event.type))) return { handled: false };
    const now = this.now();
    if (this.isBusy(state)) {
      return { handled: true, result: 'already', why: '已经在画了，不重复起头' };
    }
    const wrapped = { ...event, flow: 'activity' };
    if (this.active) {
      this.waiting.push(wrapped);
      this.log(`[活动] ${event.type} 排在回消息之后`);
      return { handled: true, result: 'waiting', why: '先看消息，回完再去画画' };
    }
    this.held = { event: wrapped, at: now };   // 同回合又改主意只留最后一次，不连发两条
    // 这里**不**记意图：held 只是「等这句话说完」，人还在原地，同回合她还要先回消息。
    // 真要动身是 _dispatchActivity 那一刻，那时候记才准。
    return { handled: true, result: 'held', why: '等这一回合说完再动身', settleMs: this.conf.settleMs };
  }

  /** 她真的发了消息。返回 handled 恒 true；deviceResult 是房间设备层的落地结果。 */
  submitMessage(hit, state = this.lastState) {
    const now = this.now();
    if (this.isBusy(state)) {
      this.pending.push({ at: now, source: asText(hit?.source) || 'send_tool' });
      const count = this.pendingCount(now);
      this.log(`[活动] 在画画，第 ${count} 条消息先攒着，不抢身体`);
      return {
        handled: true, result: 'queued', pending: count,
        why: '在画画，回不了消息', deviceResult: { ok: true, queued: true, pending: count }
      };
    }
    // 她重新走到设备前了：攒下的那些就算顾上了，别让处境一直念叨「还没看」。
    // 不补写「我回过了」—— 那是设备层按身体到位才给的第一人称经历，这里不编。
    this.pending = [];
    const release = Boolean(this.held);
    if (release) {
      this.waiting.push(this.held.event);
      this.held = null;
      this.log('[活动] 同回合要回消息：先回消息，画画排到后面');
    }
    const inPlace = classify(state, this.conf).inPlace;
    // 这条 incoming 已经替她派过「去拿手机」：别再推第二条同样的命令，
    // 设备层只负责等身体到位、补第一人称感知、排回床。
    const arranged = Boolean(this.awaitingReply?.dispatched) &&
      Boolean(this.active?.incoming) && !this.active?.entered;
    const deviceResult = this.runMessage(
      hit, inPlace ? 'in_place' : (arranged ? 'arranged' : 'travel')) || {};
    this.awaitingReply = null;
    this.active = {
      kind: 'message', type: 'message', at: now, entered: false, inPlace,
      settleAt: now + (inPlace ? this.conf.inPlaceSettleMs : this.conf.activeTimeoutMs)
    };
    return {
      handled: true, result: inPlace ? 'in_place' : 'travel', release,
      pending: 0, deviceResult,
      why: inPlace ? '电脑就在面前，就地回消息，继续刷' : (release ? '先去看消息，回完再去画画' : '得先拿起手机')
    };
  }

  /** 页面每 2 秒上报一次位置：这里只更新事实，不主动下发动作。 */
  noteRoom(state, now = this.now()) {
    this.lastState = asText(state);
    // 身体到位了：她心里那股劲儿兑现了，记一笔就作废 —— 之后位置踏实按页面报的走。
    if (this.intent && this.intent.state === this.lastState) {
      this.lastBody = { state: this.lastState, at: now, tookMs: now - this.intent.at };
      this.intent = null;
    }
    // 真离开收笔那一档了，标记作废；同一个状态里再来消息不必再重算。
    if (this.finishedFrom && this.finishedFrom !== this.lastState) this.finishedFrom = null;
    // 身体终于自己走开了（页面恢复、动画播完）—— 兜底判定立刻作废，
    // 不能让她在「床上」和「画板前」之间来回跳。
    if (this.stuck && this.stuck.from !== this.lastState) this.stuck = null;
    if (this.conf.busyStates.includes(this.lastState)) {
      if (this.busySince == null && this.finishedFrom !== this.lastState) this.busySince = now;
    } else if (this.busySince != null) {
      this.busySince = null;              // 回床了：攒下的消息从现在起该被她看见
    }
    // 人真到手机/电脑前了：那几条就算看见了。不补写「我回过了」——
    // 只有设备层按身体到位给的经历才算数，这里不编。
    if (this.unseen.length && (this.lastState === 'phone' || this.lastState === 'desk')) {
      this.unseen = [];
    }
    const a = this.active;
    if (!a) return;
    if (a.kind === 'activity' && this.lastState === a.type) a.entered = true;
    if (a.kind === 'message' && ['phone', 'desk'].includes(this.lastState)) a.entered = true;
    // 必须先进过那个状态再回发呆才算「做完」，否则刚派发就被旧快照的 idle 误判完成。
    if (a.entered && this.lastState === 'idle') this.active = null;
  }

  /** 由 serve 的定时器与 /api/room 上报共同驱动。返回这一拍发生了什么（日志/单测用）。 */
  tick(now = this.now(), state = this.lastState) {
    const out = [];
    // ① 压住的画画等完了，同回合没有消息 → 真的动身
    if (this.held && !this.active && now - this.held.at >= this.conf.settleMs) {
      const ev = this.held.event;
      this.held = null;
      this._dispatchActivity(ev, now);
      out.push({ kind: 'activity', event: ev.type, reason: '同回合没消息，动身' });
    }
    // ② 画画兜底：没说画完也别永远循环下去
    if (this.busySince != null && now - this.busySince >= this.conf.maxBusyMs) {
      if (this.finish('画太久了，自己收了笔回床上')) out.push({ kind: 'finish', reason: 'timeout' });
    }
    // ③ 页面卡住没上报，活动超时也放开；她一直没回消息也别把身体永远锁着
    if (this.active && now >= this.active.settleAt) {
      if (this.active.incoming) this.awaitingReply = null;
      this.active = null;
      out.push({ kind: 'settle', reason: '活动超时' });
    }
    // ③.5 收笔回床后，把画画期间用户发来的消息接上：先拿起手机，回完再看要不要做别的。
    //   以前这一步没有，收笔后没人提醒她，她就躺回床上用文字工具回，画一直留在画板上；
    //   而且发画要人在手机/电脑前才放行，于是「画完发不过去」卡在这儿。
    //   只有身体真的回到床上（state=idle）才派，页面卡住/进度未知时不动。
    //   2026-11-14：这里以前还要求 !awaitingReply —— 那个标记在「她在设备前说话」的回合里
    //   会一直挂着，收笔后就再也派不出起身（实测 18:08:17 收笔，18:09:05 才到手机）。
    //   现在只按「床上 + 有没看过的消息 + 刚收过笔」判，20 秒内不重复派，免得死循环。
    if (!this.active && !this.held &&
        this.conf.incomingStates.includes(asText(state)) &&
        this.unseenCount(now) > 0 && (!this.lastRiseAt || now - this.lastRiseAt >= 20_000) &&
        this.lastFinish && now - this.lastFinish.at >= this.conf.settleMs) {
      this.awaitingReply = { at: now, source: 'pending_message', dispatched: true };
      this.lastRiseAt = now;
      this.push({ type: 'phone', source: 'pending_message', hurry: true, why: '画完了，攒着的消息得去手机看' });
      this._setIntent('phone', 'pending_message');
      this.active = {
        kind: 'message', type: 'phone', at: now, entered: false, incoming: true,
        settleAt: now + this.conf.incomingTimeoutMs
      };
      out.push({ kind: 'activity', event: 'phone', reason: '画完了，先去手机看攒着的消息' });
    }
    // ③.6 「有消息在等」的标记不能永远挂着：她改主意去画画、或者页面一直没跟上时，
    //   这个标记会一直留在那儿，下一轮消息就会被误判成「已经在等回」—— 一句句在床上
    //   发消息、动画里却没拿手机，就是他 2026-11-14 看到的那个错位。过期就作废。
    if (this.awaitingReply && !this.active &&
        now - this.awaitingReply.at >= this.conf.incomingTimeoutMs) {
      this.awaitingReply = null;
    }
    // ③.7 意图过期：身体一直没跟上就把这股劲儿放下，别让她永远挂在「正往那边走，还没到」。
    //   active 还在就说明这一趟正在演（超时由 ③ 管），不提前撤；stuck 一并作废，
    //   免得下一拍又拿旧目标重新判一次「叫不动」。只清状态，不加任何话给她。
    if (this.conf.intentTtlMs > 0 && this.intent && !this.active &&
        now - this.intent.at >= this.conf.intentTtlMs) {
      this.intent = null;
      this.stuck = null;
      out.push({ kind: 'settle', reason: '意图过期，回到身体实际所在' });
    }
    // ④ 一次只放一条排队的活动，绝不和上一条挤在同一帧
    if (!this.active && !this.held && this.waiting.length) {
      const ev = this.waiting.shift();
      this._dispatchActivity(ev, now);
      out.push({ kind: 'activity', event: ev.type, reason: '回完消息，接着去画画' });
    }
    return out;
  }

  _dispatchActivity(ev, now) {
    const { type, flow, ...extra } = ev;
    this.push({
      ...extra, type,
      source: extra.source || 'activity',
      why: extra.why || '她自己去' + (asText(extra.label) || type)
    });
    this.active = {
      kind: 'activity', type, at: now, entered: false,
      settleAt: now + this.conf.activeTimeoutMs
    };
    this.dispatchCount += 1;
    this._setIntent(type, 'dispatch');
  }

  /** 她说画完了 / 兜底到点：放笔回床。只推 idle，不替她决定接下来做什么。 */
  finish(reason = '画完了，自己回床上发呆') {
    const now = this.now();
    if (this.busySince == null && !(this.active && this.active.kind === 'activity')) return false;
    this.push({ type: 'idle', source: 'activity', why: reason });
    this.lastFinish = { at: now, reason };
    this.busySince = null;
    this.finishedFrom = this.lastState;   // 这一档收过笔了，别被页面继续上报的 draw 重起忙碌
    this.active = null;
    this.held = null;
    // 收笔那一刻她已经「在心里回床」了。身体还要把画板循环和回床段播完，
    // 这段路上她说的是「笔放下了，正往回走」，而不是「我还在画」。
    this._setIntent('idle', 'finish');
    return true;
  }

  /**
   * 已经排上、但页面还没收到命令的目标（held / waiting / 已派发未到位）。
   * serve 用它把 goingTo 立刻写进只读快照 —— she_room 只观察 3 秒，
   * 不这样做它会在缓冲期里读到「没动静」，她就跟着说「去不了画板」。
   */
  pendingTarget(state = this.lastState) {
    const cur = asText(state);
    // 已经派了「去拿手机」但页面还没走到：让只读快照与处境立刻写「正往手机去」，
    // 否则 she_room 的 3 秒观察窗口只看到「还躺在床上」，她又说自己没感觉。
    if (this.active && this.active.kind === 'message' && this.active.incoming &&
        cur !== 'phone' && cur !== 'desk') return 'phone';
    if (this.held) return this.held.event.type;
    if (this.active && this.active.kind === 'activity' && cur !== this.active.type) return this.active.type;
    if (this.waiting.length) return this.waiting[0].type;
    return null;
  }

  line(state = this.lastState, now = this.now()) {
    return activityTail(state, this.conf, {
      busy: this.isBusy(state),
      finished: Boolean(this.finishedFrom && this.finishedFrom === asText(state)),
      pending: this.pendingCount(now) + this.unseenCount(now),
      unseen: this.unseenCount(now),          // 别人发来、她还没看的 —— 画画时也要提一句
      incoming: Boolean(this.awaitingReply),
      held: Boolean(this.held),
      waiting: this.waiting.length
    });
  }

  /**
   * 他一口气连发了好几条。身体只该起一次身，回话也得知道这是「一串」——
   * 2026-11-14 他的原话：「如果连续发多消息的话，她会动作与发消息不匹配」。
   * 这里只给她一句事实（几条、什么时候），怎么回仍是她的判断。
   */
  burstLine(now = this.now()) {
    const b = this.burst;
    if (!b || b.count < 3) return '';
    if (now - b.lastAt > 120_000) return '';
    return `他刚连着发了好几条（${b.count} 条），我一并看完再回，不用一条一句地换动作。`;
  }

  snapshot(now = this.now()) {
    return {
      state: this.lastState,
      busy: this.isBusy(),
      busySince: this.busySince,
      busyForMs: this.busySince == null ? null : now - this.busySince,
      held: this.held
        ? { type: this.held.event.type, inMs: Math.max(0, this.held.at + this.conf.settleMs - now) }
        : null,
      target: this.pendingTarget(),
      active: this.active ? { ...this.active } : null,
      waiting: this.waiting.map((e) => e.type),
      pending: this.pendingCount(now),
      unseen: this.unseenCount(now),
      awaitingReply: this.awaitingReply
        ? { ...this.awaitingReply, forMs: now - this.awaitingReply.at }
        : null,
      dispatched: this.dispatchCount,
      finishedFrom: this.finishedFrom,
      lastFinish: this.lastFinish,
      // 她心里的身体账本：意图（想去哪）与页面上报的差额。对外口径以 intent 为准。
      intent: this.intent ? { ...this.intent, forMs: now - this.intent.at } : null,
      body: this.bodyIntent(this.lastState, now),
      lastBody: this.lastBody,
      // 兜底态：收笔了但身体还赖在画板前（页面后台）。对外按「已回床」说。
      stuck: this.stuck ? { ...this.stuck } : null,
      line: this.line(this.lastState, now)
    };
  }
}
