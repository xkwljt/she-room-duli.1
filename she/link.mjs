// 意识链路判定（v9）：桥接 → QQ 登录 → DeepSeek 能思考，三段全通她才算醒着。
//
// 不是看进程活着就算。任一断 = UNLINKED，同一帧停功能、不再收意图、立刻收尾睡觉。
// ④ 人工总闸 forceSleep / forceWake 覆盖一切自动判定，你随时能拨。
//
// 默认 mode='auto'（model-v9.json 的 link.mode），按用户定案走真实三段探活。
// 需要脱机演示时，在页面把 mode 拨回 'manual'，用同一个开关手工连/断：

//   ① GET /api/presence  → 200 且字段完整（心跳兜底，防「进程在但卡死」）
//   ② 同一响应 qq.connected && accountOnline && !degraded && lastPacketAgoMs 在阈值内
//   ③ GET /api/status 带 x-agent-call 头 → dshReady（只读，不发真思考、不烧 token）
//
// 这个文件只在 serve 侧跑，页面永远只是读 /api/link 的结论 —— 播放器保持纯客户端。

const LABEL = { bridge: '桥接能回话', qq: 'QQ 小号在线', dsh: 'DeepSeek 能思考' };

export class LinkMonitor {
  constructor(conf = {}, deps = {}) {
    this.conf = {
      mode: conf.mode === 'auto' ? 'auto' : 'manual',
      manualLinked: conf.manualLinked !== false,
      heartbeatMs: Number(conf.heartbeatMs ?? 5000),
      probeMs: Number(conf.probeMs ?? 30000),
      qqMaxPacketAgoMs: Number(conf.qq?.maxPacketAgoMs ?? 120000),
      dshMode: conf.dsh?.mode ?? 'probeStatus'
    };
    this.probePresence = deps.probePresence || null;
    this.probeStatus = deps.probeStatus || null;
    this.now = deps.now || (() => Date.now());

    this.mode = this.conf.mode;
    this.manualLinked = this.conf.manualLinked;
    this.forceSleep = Boolean(conf.override?.forceSleep);
    this.forceWake = Boolean(conf.override?.forceWake);

    this.segments = { bridge: false, qq: false, dsh: false };
    this.qq = { connected: null, accountOnline: null, degraded: null, lastPacketAgoMs: null };
    this.dshAssumed = false;
    this.lastSampleAt = 0;
    this.lastError = null;
  }

  // 一次探测。probeMs 之内复用上次结果，所以心跳可以每 5s 打一次而不真的每 5s 打桥接。
  async sample(force = false) {
    const now = this.now();
    if (!force && this.lastSampleAt && now - this.lastSampleAt < this.conf.probeMs) return this.status();
    this.lastSampleAt = now;
    this.lastError = null;

    let presence = null;
    try {
      presence = this.probePresence ? await this.probePresence() : null;
    } catch (error) {
      this.lastError = `桥接探测失败：${error?.message || error}`;
    }

    // ① 桥接真能回话
    const bridge = Boolean(presence?.ok && presence.data && typeof presence.data === 'object');
    // ② QQ 小号真在线
    const q = presence?.data?.qq || {};
    const ago = Number(q.lastPacketAgoMs);
    const qq = bridge && q.connected === true && q.accountOnline !== false &&
      q.degraded !== true && (!Number.isFinite(ago) || ago <= this.conf.qqMaxPacketAgoMs);
    this.qq = {
      connected: q.connected ?? null,
      accountOnline: q.accountOnline ?? null,
      degraded: q.degraded ?? null,
      lastPacketAgoMs: Number.isFinite(ago) ? ago : null
    };

    // ③ DeepSeek 会话真能思考
    let dsh = false;
    this.dshAssumed = false;
    if (this.conf.dshMode === 'assumeWithQQ') {
      dsh = qq;                      // P0 兜底：没接探活时随 QQ 段，status 里标 assumed
      this.dshAssumed = true;
    } else if (this.probeStatus) {
      try {
        const r = await this.probeStatus();
        dsh = Boolean(r?.ok && r.data?.dshReady === true);
      } catch (error) {
        this.lastError = `DeepSeek 探活失败：${error?.message || error}`;
      }
    }

    this.segments = { bridge, qq, dsh };
    return this.status();
  }

  autoLinked() {
    return this.segments.bridge && this.segments.qq && this.segments.dsh;
  }

  linked() {
    if (this.forceWake) return true;
    if (this.forceSleep) return false;
    return this.mode === 'manual' ? this.manualLinked : this.autoLinked();
  }

  reason() {
    if (this.forceSleep) return '手工总闸 · 强制睡';
    if (this.forceWake) return '手工总闸 · 强制醒（覆盖自动判定）';
    if (this.mode === 'manual') {
      return this.manualLinked ? '手工演示 · 拨到已连接' : '手工演示 · 拨到断开';
    }
    const off = Object.entries(this.segments)
      .filter(([, ok]) => !ok)
      .map(([key]) => LABEL[key] || key);
    return off.length ? `链路断开：${off.join('、')}` : '三段链路全通';
  }

  // POST /api/link 的 body：{ mode, linked, forceSleep, forceWake }
  // 拨 linked 就自动切回 manual —— 手工一拨，覆盖自动判定。
  set(patch = {}) {
    if (typeof patch.mode === 'string') this.mode = patch.mode === 'auto' ? 'auto' : 'manual';
    if (typeof patch.linked === 'boolean') {
      this.manualLinked = patch.linked;
      this.mode = 'manual';
    }
    if (typeof patch.manualLinked === 'boolean') this.manualLinked = patch.manualLinked;
    if (typeof patch.forceSleep === 'boolean') {
      this.forceSleep = patch.forceSleep;
      if (patch.forceSleep) this.forceWake = false;
    }
    if (typeof patch.forceWake === 'boolean') {
      this.forceWake = patch.forceWake;
      if (patch.forceWake) this.forceSleep = false;
    }
    return this.status();
  }

  status() {
    return {
      mode: this.mode,
      linked: this.linked(),
      manualLinked: this.manualLinked,
      forceSleep: this.forceSleep,
      forceWake: this.forceWake,
      segments: { ...this.segments },
      qq: { ...this.qq },
      dshAssumed: this.dshAssumed,
      autoLinked: this.autoLinked(),
      reason: this.reason(),
      lastSampleAt: this.lastSampleAt,
      error: this.lastError
    };
  }
}
