// P2 低频自省节拍器：房间只决定「什么时候叫她想一次」。
//
// 想什么、要不要动，全在意识侧（qq-bridge 的主动唤醒，同一会话 / 同一人格 / 同一记忆）。
// 房间**不生成意图**：桥接没起、没会话 key、唤醒失败，就静默跳过，让当前动作自然延续。
// 这是刻意的 —— 本地替她编一个「想做什么」就又退回规则驱动了。
//
// 为什么不会变成「她老来找我聊天」：
//   reserved2 模式下 sendWakePromptV2 走 deliverPrompt({wakeReason})，
//   deliverPromptNow 只在 !silent && currentMode !== 'reserved2' 时投递 QQ 文本。
//   所以这一轮她会读到处境、可能调 she_room 让身体动，但不会往 QQ 发消息。
//   人格卡 小鲸鱼.md 本来就允许她主动（:69/:87/:180），不需要为此改卡。
//
// 纯逻辑，零网络：真正的 HTTP 唤醒由 serve.mjs 注入（deps.wake）。

const dayKey = (now) => new Date(now).toDateString();

// 桥接唤醒只认 group:群号 / private:QQ号。
export const WAKE_KEY_RE = /^(group|private):\d+$/;

/**
 * 选出这一轮该叫醒哪个会话。纯函数，可单测，不发任何请求。
 *
 * 优先读 /api/socialV2/states 的会话表（权威）。但桥接刚重启时这张内存表可能是空的
 * —— 状态还没重建，而 /api/status 里主人私聊其实已经允许、也在活动。这时才用第二来源：
 * 只在 reserved2 且没暂停时，从 allowPrivate / allowGroups 推一个候选 key。
 * 不越权：候选必须在允许名单里，最终桥接 /api/socialV2/wake 还会再校验一次 modeAllowed。
 * 首次唤醒由桥接自己升级成 bootstrap（它会置 bootstrapSent 并用引导提示词），
 * 所以房间侧先叫一次也不会让 QQ 那边丢掉人格引导。
 */
export function pickWakeKey(conversations = [], status = null) {
  const list = Array.isArray(conversations) ? conversations : [];
  for (const item of list) {
    const key = String(item?.key ?? '').trim();
    if (WAKE_KEY_RE.test(key)) return { key, source: 'states' };
  }
  if (!status || status.mode !== 'reserved2' || status.socialV2Paused === true) return null;

  const ids = (arr) => (Array.isArray(arr) ? arr : []).map(x => String(x ?? '').trim()).filter(x => /^\d+$/.test(x));
  const privates = ids(status.allowPrivate);
  const groups = ids(status.allowGroups);
  const owner = String(status.ownerQQ ?? '').trim();
  // 主人私聊优先：那是 QQ 里那个她真正所在的会话。且必须在允许名单内。
  let key = /^\d+$/.test(owner) && privates.includes(owner) ? `private:${owner}` : '';
  if (!key && privates.length) key = `private:${privates[0]}`;
  if (!key && groups.length) key = `group:${groups[0]}`;
  return WAKE_KEY_RE.test(key) ? { key, source: 'status' } : null;
}

export class ReflectionClock {
  constructor(conf = {}, deps = {}) {
    const min = Number(conf.minIntervalMs ?? 2_700_000);
    const max = Number(conf.maxIntervalMs ?? 3_600_000);
    this.conf = {
      enabled: conf.enabled !== false,
      minIntervalMs: min > 0 ? min : 2_700_000,
      maxIntervalMs: Math.max(max, min > 0 ? min : 2_700_000),
      dailyCap: Number(conf.dailyCap ?? 20),
      requireLinked: conf.requireLinked !== false,
      reason: String(conf.reason || 'admin'),
      onFailure: String(conf.onFailure || 'silent')
    };
    this.now = deps.now || (() => Date.now());
    this.random = deps.random || Math.random;
    this.wake = deps.wake || (async () => ({ ok: false, error: '没有接唤醒通道' }));
    this.isReady = deps.isReady || (() => true);
    this.onFire = deps.onFire || null;

    this.enabled = this.conf.enabled;
    this.nextAt = 0;
    this.lastAt = 0;
    this.lastError = null;
    this.lastResult = null;
    this.firesToday = 0;
    this.day = '';
    this.pending = false;
  }

  schedule(now = this.now()) {
    const { minIntervalMs: min, maxIntervalMs: max } = this.conf;
    const jitter = Math.max(0, Math.min(1, this.random()));
    this.nextAt = now + Math.round(min + (max - min) * jitter);
  }

  _rollDay(now) {
    const key = dayKey(now);
    if (key !== this.day) { this.day = key; this.firesToday = 0; }
  }

  /**
   * 每次心跳调一次。返回 {due, fired, reason, promise?}。
   * fired=true 表示已经把唤醒请求发出（异步结果在 lastResult / lastError）。
   */
  tick(now = this.now()) {
    this._rollDay(now);
    if (!this.enabled) return { due: false, fired: false, reason: '自省总闸关着' };
    if (this.pending) return { due: false, fired: false, reason: '上一轮还没回来' };
    if (!this.nextAt) { this.schedule(now); return { due: false, fired: false, reason: '刚上钟，排下一次' }; }
    if (now < this.nextAt) return { due: false, fired: false, reason: '还没到点' };

    // 到点了但条件不成立：不消耗次数，顺延一个小节（不立刻重试刷屏）。
    if (this.conf.requireLinked && !this.isReady(now)) {
      this.schedule(now);
      return { due: true, fired: false, reason: '页面没上报 / 她睡着 / 三段没通，跳过这一轮' };
    }
    if (this.firesToday >= this.conf.dailyCap) {
      this.schedule(now);
      return { due: true, fired: false, reason: '今天想得够多了' };
    }

    this.lastAt = now;
    this.firesToday += 1;
    this.schedule(now);
    this.pending = true;
    const promise = Promise.resolve()
      .then(() => this.wake({ reason: this.conf.reason, at: now }))
      .then((result) => {
        this.lastResult = result || null;
        this.lastError = result?.ok === false ? (result.error || '唤醒失败') : null;
        this.pending = false;
        if (this.onFire) { try { this.onFire(result, now); } catch { /* 日志回调不影响节拍 */ } }
        return result;
      })
      .catch((error) => {
        this.lastError = String(error?.message || error);
        this.lastResult = null;
        this.pending = false;
        return { ok: false, error: this.lastError };
      });
    return { due: true, fired: true, reason: '叫她想一次', promise };
  }

  /** 手工拨一次（调试 / 你想立刻看她会不会动）。不受冷却限制，但受总闸与日上限约束。 */
  force(now = this.now()) {
    this._rollDay(now);
    if (!this.enabled) return { due: true, fired: false, reason: '自省总闸关着' };
    if (this.firesToday >= this.conf.dailyCap) return { due: true, fired: false, reason: '今天想得够多了' };
    if (this.conf.requireLinked && !this.isReady(now)) return { due: true, fired: false, reason: '她睡着 / 桥接没通' };
    this.nextAt = now;
    return this.tick(now);
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (this.enabled && !this.nextAt) this.schedule();
    return this.status();
  }

  status(now = this.now()) {
    this._rollDay(now);
    return {
      enabled: this.enabled,
      mode: 'bridgeWake',
      nextAt: this.nextAt,
      nextInMs: Math.max(0, this.nextAt - now),
      lastAt: this.lastAt,
      firesToday: this.firesToday,
      dailyCap: this.conf.dailyCap,
      pending: this.pending,
      lastError: this.lastError,
      lastResult: this.lastResult,
      reason: this.conf.reason,
      note: '只叫醒意识，不生成意图、不往 QQ 发消息'
    };
  }
}
