// 演出状态机：多视频片段，全部正向播放（倒放动作已预生成独立文件）。
// 视频适配层（player 传入）负责把 clip 的 src 映射到真实 <video> 元素。
export class SheEngine {
  constructor(model, adapter) {
    this.model = model;
    this.video = adapter;          // { getTime, seek, play, pause, isSeeking, setSrc, duration }
    this.state = null;
    this.currentClip = null;
    this.busy = false;
    this.sequence = null;
    this.pendingAction = null;
    this.pendingPhone = false;
    this.pendingTask = null;       // 指令带的任务（比如刷抖音），到书桌才启动
    this.task = null;              // 当前正在跑的任务
    this.lastPhoneAt = -Infinity;
    this.lastInputAt = null;       // 最后一次有人跟她说话（自动回归用它计时）
    this.phoneEnteredAt = null;    // 手机举到脸前的时刻（enter:phone 完成）
    this.lastOutboundAt = null;    // 她最后一次把话说完的时刻（关手机从这一刻起算）
    this.autoReturning = false;    // 这次切走是"没人说话了自己回去"，不是你下的指令
    this.lastEvent = null;
    this.loops = 0;
    // 停住标记：她出门以后房间那具身体不该继续演（leave 那种一次性过场
    // 以前会在黑屏里一轮一轮重播，loops 越滚越大）。
    this.parked = false;
    this.phoneAfterArrival = false; // 不在床上收到消息：先走回床边，到了再拿手机
    this.mismatchSince = 0;         // 画面片段和当前状态对不上的起始时刻（自愈用）
    this.history = [];
    this.cut = null;
    this.cutUntil = 0;             // cut 的硬到期时间：页面定时器不回调也要能自愈
    this.listeners = [];
    // ── v9 连接闸门 ────────────────────────────────────────────────
    // linked 是躯体是否醒着的唯一真值源。v8 模型没有 link 概念，默认 true，
    // 所以旧代码/旧测试的行为完全不变。UNLINKED 时不接受任何意图、不跑回归时钟。
    this.linked = true;
    this.linkReason = null;
    this.pendingVia = null;        // 看电脑开心/犹豫之类的入边分支
    this.wakePending = false;      // 入睡过渡播到一半时又连上了
    this.moveTarget = null;        // 正在跑的过渡链终点（busy 时用）
    // ── 指令队列（2026-11-18）─────────────────────────────────────────
    // 以前 pendingAction 只有一个槽：他一口气说「去电脑、去看书、去画画、去窗边」，
    // 后一条把前一条覆盖掉，中间几条安静地消失 —— 她只走了两站，看着像「闪现」。
    // 现在排队按顺序做完；且每到一个地方必须先待够一轮循环（dwell），
    // 不许「刚坐下就起身」，那是他说「动作没做完就跳到下一个」的来处。
    this.queue = [];               // [{ action, via, task }]：队首之外还排着的
    this.dwellUntil = 0;           // 到这个时刻之前，不许离开当前状态
    this.deferredIdle = false;     // 自动回床被排队挡下了：活干完再补上
    const gate = model.gate || {};
    this.gate = {
      maxQueue: Number(gate.maxQueue ?? 4),
      dwellLoops: Number(gate.dwellLoops ?? 1),
      dwellMinMs: Number(gate.dwellMinMs ?? 2500)
    };
  }

  start() {
    this.setState(this.model.defaultState || 'idle');
  }

  clip(name) {
    const c = this.model.clips[name];
    if (!c) throw new Error(`未知片段：${name}`);
    return c;
  }

  // 看手机不改变位置，转发路径时按基准状态找路。
  base(state = this.state) {
    return this.model.aliases?.[state] || state;
  }

  record(kind, name) {
    this.history.push({ kind, name, state: this.state, at: Date.now() });
    if (this.history.length > 500) this.history.shift();
  }

  on(fn) { this.listeners.push(fn); }

  emit(event) {
    for (const fn of this.listeners) {
      try { fn(event); } catch { /* 监听者出错不能影响演出 */ }
    }
  }

  playClip(name, options = {}) {
    const c = this.clip(name);
    this.currentClip = name;
    // 换了片段，时间从头开始：不清掉的话，上一段的末尾会被下一拍的 0 秒当成「回绕」。
    this.lastClipT = null;
    this.endSince = 0;
    const swapped = this.video.setSrc(c.src);
    const go = () => {
      this.video.seek(options.start ?? 0);
      this.video.play();
    };
    if (swapped) {
      this.video._awaitReady = go;
    } else {
      go();
    }
    this.record(options.loop ? 'loop' : 'clip', name);
  }

  // 任务只在书桌活着：坐到书桌才启动插件，一离开书桌就停。
  // v9：意识一断，所有末端功能立刻停（尤其刷抖音），她照样把动作做完。
  syncTask(target) {
    if (!this.linked) {
      if (this.task) {
        const name = this.task;
        this.task = null;
        this.emit({ kind: 'task', action: 'stop', name });
      }
      return;
    }
    if (target === 'desk') {
      const pending = this.pendingTask;
      this.pendingTask = null;
      if (pending) {
        this.task = pending;
        this.emit({ kind: 'task', action: 'start', name: pending });
      }
      return;
    }
    if (this.task) {
      const name = this.task;
      this.task = null;
      this.emit({ kind: 'task', action: 'stop', name });
    }
  }

  setState(name, options = {}) {
    const state = this.model.states[name];
    if (!state) throw new Error(`未知状态：${name}`);
    this.state = name;
    this.busy = false;
    this.sequence = null;
    this.moveTarget = null;
    this.parked = false;
    this.phoneAfterArrival = false;
    // 会话态从这里开始计时：手机已经举起来了，之后要等她说完话才放下。
    if ((state.kind || 'rest') === 'session') this.phoneEnteredAt = Date.now();
    this.playClip(state.clip, { loop: true });
    this.syncTask(name);
    // 到达了：从现在起至少待够一轮循环才许离开（2026-11-18 指令队列的 dwell）。
    // 只在「走完过渡链真的到达某地」时设（enterAfterSequence / startPhone）：
    // 那一下 busy 刚清、队里还有下一条，不加这道坎就会 enter 的同一拍被拉走 ——
    // 他看到的「刚坐下就闪到下一个动作」。
    this.dwellUntil = options.dwell === true ? Date.now() + this.dwellMsFor(name) : 0;
    this.emit({ kind: 'enter', state: name });
  }

  startSequence(names, onDone) {
    if (!names.length) { onDone?.(); return; }
    this.busy = true;
    this.parked = false;
    this.sequence = { names: names.slice(), index: 0, onDone };
    this.playClip(names[0]);
  }

  /**
   * 停住：画面停在当前这一帧，不再推进、不再循环。
   *
   * 为什么需要：出门那段过场（leave）是一次性片段，播完以后 currentClip 还停在它上面。
   * update() 每帧看到「演完了、又没有下一条」就走 finishClip 的重播分支 ——
   * 于是她在压黑的房间里把「走出门」一遍遍重演（实测 loops 3327、clip 一直是 leave）。
   * 黑屏看不见，但引擎一直被占着，回屋那一下的状态也说不清。
   *
   * 只停画面，不改位置（state 仍然是最后一个位置），也不清 state ——
   * 回来时 applyCarrier 直接播 come_back 即可。
   */
  park() {
    this.sequence = null;
    this.busy = false;
    this.pendingAction = null;
    this.pendingPhone = false;
    this.pendingVia = null;
    this.deferredIdle = false;
    this.phoneAfterArrival = false;
    this.queue.length = 0;
    this.dwellUntil = 0;
    this.cut = null;
    this.cutUntil = 0;
    this.currentClip = null;
    this.lastClipT = null;
    this.endSince = 0;
    this.parked = true;
    try { this.video.pause?.(); } catch { /* 适配层没有 pause 也不影响停表 */ }
    this.emit({ kind: 'park' });
  }

  /**
   * 过渡链卡住时的硬退出：素材缺文件 / 解码坏了，duration() 会一直是 0，
   * update() 每帧都在这儿 return，她就永远停在半路（动作不结束、话也不说）。
   * 只清链、跑掉收尾回调，不改位置 —— 收尾回调自己决定下一步。
   */
  abortSequence() {
    if (!this.sequence) return false;
    const seq = this.sequence;
    this.sequence = null;
    this.busy = false;
    seq.onDone?.();
    return true;
  }

  finishClip(now) {
    if (this.sequence) {
      const seq = this.sequence;
      if (seq.index + 1 < seq.names.length) {
        seq.index += 1;
        this.playClip(seq.names[seq.index]);
        return;
      }
      this.sequence = null;
      this.busy = false;
      seq.onDone?.();
      // onDone 可能已经起了新的过渡链（掉线收尾去睡、睡醒回发呆）。
      // 这时不能再 flush 旧意图，否则会把刚起的链覆盖掉。
      if (this.busy) return;
      this.flush(now);
      return;
    }
    // 稳定状态：本轮循环正好播完，此刻画面回到衔接帧（循环首帧）。
    // 只有在这里才允许切去下一个动作 —— 绝不在循环播到一半时打断它。
    if (this.pendingAction || this.pendingPhone || this.deferredIdle) {
      // 排队等下一条，但还没在这儿待够一轮：再演一轮，别刚到就走。
      if (this.dwellUntil && now < this.dwellUntil) {
        this.loops += 1;
        if (!this.isNativeLoop()) this.playClip(this.currentClip, { loop: true });
        return;
      }
      this.flush(now);
      return;
    }
    this.loops += 1;
    // 这段如果不是**当前状态该循环的那一段**（典型：leave / come_back 这种一次性过场），
    // 就停住，绝不重播。以前这里无条件 playClip(currentClip)，出过一段就会在黑屏里
    // 一轮一轮重演（loops 3000+，clip 永远是 leave）。
    const stateClip = this.state ? this.model.states?.[this.state]?.clip : null;
    if (stateClip && stateClip !== this.currentClip) {
      this.currentClip = null;
      this.lastClipT = null;
      this.endSince = 0;
      try { this.video.pause?.(); } catch { /* 同上 */ }
      return;
    }
    // 原生 loop 会自己回绕：这里不能再 playClip —— 那一下 seek(0) 要先拿冻帧盖住画面、
    // 等 seeked 再揭开，她看起来就是「每播一轮卡一卡」。非循环片段仍走旧路。
    if (!this.isNativeLoop()) this.playClip(this.currentClip, { loop: true });
  }

  // 这段是不是由 <video loop> 自己回绕的（player 在 settle 时按 role === 'loop' 设置）。
  isNativeLoop() {
    const c = this.currentClip ? this.model.clips?.[this.currentClip] : null;
    return c?.loop === true;
  }

  requestCut(name) {
    if (this.cut) return false;
    const conf = this.model.cutaways?.[name];
    if (!conf) return false;
    this.cut = name;
    // 页面只靠一个 setTimeout 回来 endCut；页面被遮挡/定时器降频时它可能永远不来，
    // 而 flush 见到 cut 就直接返回 —— 所以这里必须给 cut 一个硬到期时间。
    const maxCut = Number(conf.maxCutMs ?? this.model.cutaways?.maxCutMs ?? 6000);
    this.cutUntil = Date.now() + Math.min(Number(conf.ms ?? 1400), maxCut);
    this.record('cut', name);
    return true;
  }

  // cut 过期就自己清掉；返回是否刚刚清掉（调用方负责接着 flush）。
  maybeExpireCut(now = Date.now()) {
    if (!this.cut) return false;
    if (now <= this.cutUntil) return false;
    this.cut = null;
    this.cutUntil = 0;
    return true;
  }

  endCut(now = Date.now()) {
    if (!this.cut) return;
    this.cut = null;
    this.cutUntil = 0;
    this.flush(now);
  }

  // 没人说话了：会话态（看手机）自己回发呆。书桌是任务态，不在这里 ——
  // 刷抖音不会自己停，要你说休息。回归同样要等循环播满，不半路打断。
  // 会话态还要举多久（毫秒）。从"她最后一次说完"算，不从"你发来消息"算：
  // 举手机本身要十来秒，从收到消息起算 10 秒，等于手机刚举到脸前就该放下了。
  sessionHoldMs(now) {
    const a = this.model.autonomy || {};
    if (this.phoneEnteredAt == null) return 0;
    // v9：彩蛋这类「播一遍就回」的会话态可以按状态单独给时长；
    // 没配的（v8 / phone）完全走原来的算法，行为不变。
    const custom = a.sessionHoldMs?.[this.state];
    if (Number.isFinite(custom)) return Math.max(0, custom - (now - this.phoneEnteredAt));
    if (this.lastOutboundAt == null) {
      // 兜底：一句都没等到（被闸门拦了、桥接没上报）也不能举着手机发呆。
      return Math.max(0, Number(a.maxHoldMs ?? 90000) - (now - this.phoneEnteredAt));
    }
    return Math.max(0, Number(a.idleAfterMs ?? 4000) - (now - Math.max(this.phoneEnteredAt, this.lastOutboundAt)));
  }

  tickAutonomy(now) {
    const a = this.model.autonomy;
    if (!a) return;
    if (this.busy || this.cut || this.pendingAction || this.pendingPhone || this.queue.length) return;
    if (!a.applyTo?.includes(this.state)) return;
    if (this.model.states?.[this.state]?.kind === 'session') {
      // 会话态：从她说完的那一刻起算 idleAfterMs。
      if (this.sessionHoldMs(now) > 0) return;
    } else {
      if (this.lastInputAt == null) { this.lastInputAt = now; return; }
      if (now - this.lastInputAt < Number(a.idleAfterMs ?? 10000)) return;
    }
    const target = a.target || 'idle';
    this.autoReturning = true;
    this.pendingAction = target;
    this.emit({ kind: 'auto', from: this.state, to: target });
  }

  update(now = Date.now()) {
    // 自愈：画面停在「不是当前状态该循环的那一段」上超过 4 秒 ——
    // 常见于过场片断播完后收尾回调被跳过（链路断了 / 页面在后台），
    // 或者 video.seeking 永远不回来。不修的话她会一直杵在末帧，动作链全冻住，
    // 看起来就是「回不来 / 不动作 / 随后突然闪一下」。
    // 这里只在「不在过渡链上」时动手，过渡中的 currentClip 本来就该和 state 不同。
    if (!this.busy && this.currentClip && this.state) {
      const want = this.model.states?.[this.state]?.clip;
      if (want && want !== this.currentClip) {
        if (!this.mismatchSince) this.mismatchSince = now;
        else if (now - this.mismatchSince > 4000) {
          this.mismatchSince = 0;
          console.log?.(`[引擎] 画面停在 ${this.currentClip}，按位置 ${this.state} 重播循环`);
          this.setState(this.state);
          return;
        }
      } else {
        this.mismatchSince = 0;
      }
    } else {
      this.mismatchSince = 0;
    }
    if (this.maybeExpireCut(now)) this.flush(now);   // cut 没人清 -> 挂着的指令永远不执行
    if (this.linked) this.tickAutonomy(now);         // 睡着了就冻结自动回归时钟
    if (this.cut) return;
    if (!this.currentClip || this.video.isSeeking()) return;
    const dur = this.video.duration();
    if (dur <= 0) return;
    const t = this.video.getTime();
    const prev = this.lastClipT;
    this.lastClipT = t;
    // 循环点：<video loop> 回绕时 currentTime 从末尾跳回 0，这一跳就是「这一轮播完了」。
    // 比 t >= dur-0.05 可靠得多 —— 那个窗口只有 50 毫秒，拍子漏一次就再也不会触发。
    if (prev != null && t + 0.08 < prev) {
      this.endSince = 0;
      this.finishClip(now);
      return;
    }
    if (!this.isNativeLoop()) {
      if (t >= dur - 0.05) this.finishClip(now);
      return;
    }
    // 兜底：万一浏览器把 loop 丢了、画面停在末帧不动，两秒后手动重播一次。
    if (t >= dur - 0.02) {
      if (!this.endSince) this.endSince = now;
      else if (now - this.endSince > 2000) { this.endSince = 0; this.playClip(this.currentClip, { loop: true }); }
    } else {
      this.endSince = 0;
    }
  }

  // 走 model.paths 里登记的路线。
  // v9：找不到精确路线时，一律「先播当前动作的结束段回床 → 再播目标的出发段」，
  // 绝不在书桌/窗边/画板之间硬切瞬移；发呆首帧是唯一的换乘点。
  goTo(target, via = null, after = null) {
    if (!this.linked && target !== 'sleep') return false;   // 睡着了不接受任何意图
    if (this.state === target) {
      // 位置不用动，但任务要按目标重新对账：带任务的新指令不能被这里吞掉。
      this.syncTask(target);
      after?.();
      return true;
    }
    const from = this.base(this.state);
    const to = this.base(target);
    if (from === to) { this.setState(target); after?.(); return true; }

    const P = this.model.paths || {};
    let path = (via && P[`${from}->${to}@${via}`]) || P[`${from}->${to}`] ||
               (via && P[`${this.state}->${target}@${via}`]) || P[`${this.state}->${target}`];

    if ((!path || !path.length) && from !== 'idle' && to !== 'idle' && to !== 'sleep') {
      const back = P[`${from}->idle`] || [];
      const fwd = (via && P[`idle->${to}@${via}`]) || P[`idle->${to}`] || [];
      if (back.length || fwd.length) path = [...back, ...fwd];
    }
    if (!path || !path.length) { this.setState(target); after?.(); return true; }
    this.emit({ kind: 'move', from: this.state, to: target, auto: this.autoReturning, via });
    this.moveTarget = target;          // 过渡链的终点：链跑完之前不许被软的「回床」顶掉
    this.startSequence(path, () => this.enterAfterSequence(target, after));
    return true;
  }

  // 过渡链播完：正常就进目标状态；若这期间链路断了 / 又通了，立刻转向收尾或醒来。
  enterAfterSequence(target, after = null) {
    if (!this.linked && target !== 'sleep') {
      // 正在走向某个动作时掉线：不开始那个动作，从「刚到达的位置」立刻收尾回床睡觉。
      this.state = target;                 // 只更新位置标记，不播该动作的循环
      this.wakePending = false;
      if (!this.goTo('sleep')) this.setState('sleep');
      after?.();
      return;
    }
    if (this.linked && target === 'sleep' && this.wakePending) {
      this.wakePending = false;
      this.state = 'sleep';                    // 位置先落在床上，才查得到 sleep->idle 的睡醒段
      if (!this.goTo('idle')) this.setState('idle');
      after?.();
      return;
    }
    // 注意：setState 会把 phoneAfterArrival 清掉（进新状态等于「到了」），
    // 所以必须先把它读出来再落位。
    const phoneOnArrival = target === 'idle' && this.phoneAfterArrival;
    this.setState(target, { dwell: true });   // 真的走到了：先待一轮，队里的事再等等
    // 有人等的过渡（出门前先走回床边）走完立刻接着做，不等下一轮循环。
    if (after) { after(); return; }
    // 不在床上收到消息：人已经走到床边了，这里立刻把手机拿起来，
    // 不再等下一轮发呆循环（那会多磨 4.8 秒，他那边正等着回话）。
    if (phoneOnArrival) {
      this.phoneAfterArrival = false;
      this.pendingPhone = false;
      this.dwellUntil = 0;
      this.startPhone();
    }
  }

  // 一个指令最终要落到哪个稳定状态（用来判断"已经在那儿了，不用动"）。
  // v9 读 model.actions 映射表；v8 没有这张表时完全走原来的硬编码，行为不变。
  targetOf(action) {
    const a = this.model.actions?.[action];
    if (a?.target) return this.model.states?.[a.target] ? a.target : 'idle';
    if (action === 'desk') return 'desk';
    return 'idle';   // rest / lie / sleep / idle / bed 都落到"躺着发呆"
  }

  // 一个动作要落在哪个状态、那个状态的循环有多长 —— dwell 用。
  clipLoopMs(clipName) {
    const at = this.model.clips?.[clipName]?.at;
    if (!Array.isArray(at) || at.length < 2) return 0;
    const ms = (Number(at[1]) - Number(at[0])) * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }

  // 到达一个地方之后，至少待到什么时候才算「这件事做过了」。
  // 默认一整轮循环（看电脑 8 秒就坐 8 秒），有下限免得短片段刚到就走。
  dwellMsFor(stateName) {
    const st = this.model.states?.[stateName];
    const loopMs = st ? this.clipLoopMs(st.clip) : 0;
    return Math.max(this.gate.dwellMinMs, loopMs * this.gate.dwellLoops);
  }

  /**
   * 收一条「要去做某事」的意图。返回 head / queued / merge / dropped。
   *
   * 2026-11-18：以前这里直接 `this.pendingAction = action` —— 只有一个槽。
   * 他一口气说四件事，后一条覆盖前一条，中间的全消失；她只走首尾两站，
   * 看着像「闪现到下一个动作」。现在排队，按说的顺序一件一件做完。
   */
  pushIntent(action, via = null, task = null, source = null) {
    const target = this.targetOf(action);
    // 回床是「停下来」，不是「再做一件事」：清掉排队的，自己立刻占首。
    // 但只有她自己说「算了、回床」才算改主意；自动回归（device / activity）
    // 在忙的时候已经被 busyOnTheWay 挡在门外，不该有机会清别人的队列。
    if (target === 'idle') {
      if (source !== 'device' && source !== 'activity' && this.queue.length) {
        this.queue.length = 0;
        this.emit({ kind: 'queue', action, size: 0, cleared: true });
      }
      this.pendingAction = action;
      this.pendingVia = via;
      return 'head';
    }
    // 同一个地方已经排着 / 已经要去：合并，不重复走一趟。
    if (this.pendingAction && this.targetOf(this.pendingAction) === target) {
      this.pendingVia = via;
      return 'merge';
    }
    if (this.queue.some(q => this.targetOf(q.action) === target)) return 'merge';
    if (!this.pendingAction) {
      this.pendingAction = action;
      this.pendingVia = via;
      return 'head';
    }
    // 排满了就丢这一条：先说的先做，后来的挤不进去（总比中途改主意强）。
    if (this.queue.length >= this.gate.maxQueue) {
      this.emit({ kind: 'drop', action, why: 'queue-full' });
      return 'dropped';
    }
    this.queue.push({ action, via, task });
    this.emit({ kind: 'queue', action, size: this.queue.length });
    return 'queued';
  }

  // 队首走了，把队里的下一条提到队首。不执行 —— 等这趟走完、驻留够了再由 flush 动身。
  _promoteNext() {
    if (this.pendingAction || !this.queue.length) return false;
    const next = this.queue.shift();
    this.pendingAction = next.action;
    this.pendingVia = next.via;
    if (next.task) this.pendingTask = next.task;
    return true;
  }

  // 她正走在一条「不是回床」的路上吗？两种情形都算：
  //   · 排上了、等当前循环播满就动身（pendingAction 指向书桌 / 书架 / 画板 / 窗边 / 手机）
  //   · 过渡链正在跑（busy），且链的终点不是床
  // 自动回归（发完消息自己回床、活动流收尾）看到 true 就让路，不抢方向盘。
  busyOnTheWay() {
    if (this.pendingAction && this.targetOf(this.pendingAction) !== 'idle') return true;
    if (this.queue.some(q => this.targetOf(q.action) !== 'idle')) return true;
    if (this.busy && this.moveTarget && this.targetOf(this.moveTarget) !== 'idle') return true;
    return false;
  }

  requestBase(action, now = Date.now(), task = null, via = null, source = null) {
    // 2026-11-16：他刚说「去电脑前坐着」，她正起身，那条「发完消息自己回床」的
    // 自动回归（source=device / activity）一到，就把 pendingAction 从 desk 改成 idle，
    // 于是人在半路被判成「回床」—— 他看到的原话是「刚要走又闪回来」。
    // 规则：自动回归只能在她真的空着的时候生效，不能顶掉已经排上 / 正在走的明确目标。
    // 人和意识下的令（没有 source 或 source=user/she）照旧立刻生效。
    if (this.targetOf(action) === 'idle' && (source === 'device' || source === 'activity') &&
        this.busyOnTheWay()) {
      this.lastSoftIdleSkip = { at: now, action, source };
      // 收下这条但不动已排上的动作 —— 但要记住「她本来该回床」：
      // 以前这里直接丢掉，排的事做完以后没人再提，她就一直杵在书架前。
      this.deferredIdle = true;
      return true;
    }
    // 新指令一到，正在跑的任务立刻停 —— 不等动画走完。
    // 否则「让她休息」要说出口二十多秒（走回床的整条链）之后插件才收到 task:stop。
    if (this.task && this.task !== task) {
      const name = this.task;
      this.task = null;
      this.emit({ kind: 'task', action: 'stop', name });
    }
    // 这条指令不带任务：排着队的任务一起取消（不然「让她休息」之后它还会在书桌复活）。
    if (!task) this.pendingTask = null;

    // 真的已经在那儿了：状态相同、不在过渡中，而且这次也不带任务。
    const settled = !this.busy && !this.pendingAction && !this.pendingPhone &&
      this.state === this.targetOf(action);
    if (settled) {
      this.pendingVia = null;
      if (!task || this.task === task) return true;
      if (this.targetOf(action) === 'desk') {
        // 人已经坐在书桌前，只差开插件：立刻起，不用再等一轮循环。
        this.pendingTask = task;
        this.syncTask('desk');
      }
      return true;
    }
    // 其余一律挂起：等当前循环播满一轮回到衔接帧，才在 finishClip 里真正切走。
    // 过渡中更不短路 —— 后来的指令排在队尾，不再覆盖前面那条（2026-11-18）。
    this.autoReturning = false;
    this.pushIntent(action, via, task, source);
    return true;
  }

  executeBase(action, via = null) {
    const target = this.targetOf(action);
    if (!this.model.states?.[target]) return false;
    return this.goTo(target, via);
  }

  startPhone() {
    // 不在床上、也不在书桌前（窗边 / 书架 / 画板）：先走回床边再拿手机。
    // 书桌那台机器本身就能发消息，只做一次镜头轻推就够了。
    const spot = this.model.states?.[this.base()]?.spot;
    if (spot && spot !== 'bed' && this.base() !== 'desk') {
      this.phoneAfterArrival = true;
      this.pendingPhone = true;
      if (!this.busy && this.state !== 'idle' && !this.pendingAction) this.pendingAction = 'idle';
      return true;
    }
    if (spot && spot !== 'bed') return this.requestCut('look');

    const target = this.model.presence?.phoneTarget || 'phone';

    // 已经在看手机了，又来一条：再推一次镜，表示"叮，又一条"。
    if (this.state === target) return this.requestCut('look');

    // 起点 -> 看手机 之间要播的过渡（在 model.presence.phonePaths 里登记）。
    const paths = this.model.presence?.phonePaths || {};
    const path = paths[this.state] || paths[this.base()];
    if (path && path.length) {
      this.emit({ kind: 'move', from: this.state, to: target, auto: false });
      this.moveTarget = target;
      this.startSequence(path, () => this.setState(target, { dwell: true }));
      return true;
    }
    // 没登记过渡：交给 goTo 自己拆「先回发呆首帧 → 再拿手机」。
    // 绝不在这里 setState 硬切 —— 那正是「人还躺着，手里忽然多了个手机」的来处。
    if (this.goTo(target)) return true;
    this.setState(target, { dwell: true });    // 拿到手机了：至少举一轮再放下
    return true;
  }

  handleEvent(event, now = Date.now()) {
    if (!event || typeof event.type !== 'string') return false;

    // v9 链路事件由 /api/link 或页面开关投进来，不受「睡着了」拦截。
    if (event.type === 'link') {
      this.setLinkState(Boolean(event.linked), event.reason ?? null);
      return true;
    }

    // source 留着：页面靠它区分「这动作是谁起的头」（self = 她自己想去的）。
    this.lastEvent = { type: event.type, id: event.id ?? null, source: event.source ?? null, at: now };
    this.lastInputAt = now;                       // 有人说话了，自动回归重新计时
    // 她把这一句说完了。关手机从这一刻起算，不从收到消息算。
    if (event.type === 'outbound') {
      this.lastOutboundAt = now;
      return true;
    }
    // 睡着了：不收任何意图、不排任何队，也不触发任何功能。
    if (!this.linked) return false;
    if (event.task) this.pendingTask = event.task;

    if (event.type === 'phone' || event.type === 'message') {
      const cooldown = Number(this.model.presence?.phoneCooldownMs ?? 1500);
      if (now - this.lastPhoneAt < cooldown) return false;
      this.lastPhoneAt = now;
      const target = this.model.presence?.phoneTarget || 'phone';
      // 不在床上（窗边 / 书架 / 画板 / 书桌）：**先走回床边，再拿手机**。
      // 以前这里只推一下镜头（requestCut），等于允许她站在窗边隔空回话 ——
      // 用户 2026-11-19 的原话：「角色在窗边站着也能回复，预期是在床上拿手机回复」。
      // 书桌是例外：那台机器本身就能发消息（device.mjs 也把 desk 算作设备），
      // 不用为了回一句话走回床。
      const spot = this.model.states?.[this.base()]?.spot;
      if (spot && spot !== 'bed' && this.base() !== 'desk') {
        this.pendingPhone = true;
        this.phoneAfterArrival = true;
        if (!this.pendingAction && !this.busy && this.state !== 'idle') {
          this.pendingAction = 'idle';
          this.pendingVia = null;
          this.autoReturning = false;
        }
        // 正在过渡链上：链走完由 enterAfterSequence 接手（phoneAfterArrival 还在）。
        if (this.busy) { this.phoneAfterArrival = true; this.pendingPhone = true; }
        return true;
      }
      // 书桌前：那台电脑本身就能发消息，只做一次镜头轻推，不必回床。
      if (spot && spot !== 'bed') return this.requestCut('look');
      // 已经在看手机：直接推镜，表示"叮，又一条"。
      if (this.state === target && !this.busy) return this.requestCut('look');
      // 睡着时被消息叫醒：睡眠循环是无缝的，随时都能切走，不必再等它播满一轮
      // （那要多等 10 秒）。直接起「睡醒 → 坐起来 → 拿手机」这条过渡链。
      // 不这么做的话，她会在下一轮循环结束时被 setState 硬切到"举着手机"的循环上 ——
      // 用户 2026-11-21 报的「睡觉时收到消息，突然就变成拿手机，没有过渡动作」。
      if (this.base() === 'sleep' && !this.busy) {
        this.dwellUntil = 0;
        this.pendingPhone = false;
        this.startPhone();
        return true;
      }
      // 其余一律挂起：等当前循环播满一轮回到衔接帧，再走 grab 拿手机（动画连贯优先）。
      // 例外：发消息门控推过来的这条带 hurry —— 他那边正等着回话，
      // 别让她「至少待满一轮」再多磨 4.8 秒，把已排的驻留清掉，播到接缝就走。
      if (event.hurry === true) this.dwellUntil = 0;
      this.pendingPhone = true;
      return true;
    }

    // v9：动作名从 model.actions 读，认得看书/画画/看窗/睡觉与 via 分支；
    // v8：没有这张表时仍只认原来那六个名字。
    const known = this.model.actions
      ? Object.keys(this.model.actions)
      : ['desk', 'rest', 'lie', 'sleep', 'idle', 'bed'];
    if (known.includes(event.type)) {
      return this.requestBase(event.type, now, event.task || null, event.via || null, event.source || null);
    }
    return false;
  }

  // v9 顶层闸门：链路任一断，同一帧停功能、不再收意图，立刻收尾睡觉；重连立刻睡醒回发呆。
  setLinkState(linked, reason = null) {
    const next = Boolean(linked);
    if (this.linked === next) return false;
    this.linked = next;
    this.linkReason = reason;
    this.emit({ kind: 'link', linked: next, reason });

    if (!next) {
      this.forceStopTask();
      this.pendingTask = null;
      this.pendingAction = null;
      this.pendingPhone = false;
      this.pendingVia = null;
      // 掉线了还排着「看书、画画」没有意义 —— 队列一起清掉，只剩收尾入睡。
      this.queue.length = 0;
      this.dwellUntil = 0;
      this.deferredIdle = false;
      this.autoReturning = false;
      this.cut = null;
      this.cutUntil = 0;
      if (this.state === 'sleep') return true;   // 已经睡了
      if (this.busy) return true;                // 过渡链播完由 enterAfterSequence 接手
      const waitLoop = this.model.link?.sleep?.fromIdle === 'afterLoop';
      if (this.state === 'idle' && !waitLoop) {
        this.goTo('sleep');                      // 床上：立刻起入睡过渡（该段就从发呆首帧起拍）
      } else {
        this.pendingAction = 'sleep';            // 别处：等本轮循环播满 → 结束段 → 入睡
      }
      return true;
    }

    // 重连
    if (this.state !== 'sleep' && !this.busy) return true;
    const waitLoop = this.model.link?.wake?.immediate === false;
    if (this.busy) { this.wakePending = true; return true; }
    this.wakePending = false;
    if (waitLoop) this.pendingAction = 'idle';
    else this.goTo('idle');
    return true;
  }

  forceStopTask() {
    if (!this.task) return;
    const name = this.task;
    this.task = null;
    this.emit({ kind: 'task', action: 'stop', name });
  }

  flush(now = Date.now()) {
    if (this.cut) {
      this.maybeExpireCut(now);
      if (this.cut) return;
    }
    // 还没在这个地方待够一轮循环：让她把这个动作演完，别刚到就走。
    if (this.dwellUntil && now < this.dwellUntil) return;
    // 被拦下的「自己回床」：活都干完了才补上，不能让她一直杵在书架前。
    if (this.deferredIdle && !this.pendingAction && !this.pendingPhone && !this.queue.length) {
      this.deferredIdle = false;
      if (this.state !== 'idle' && this.state !== 'sleep') {
        this.pendingAction = 'idle';
        this.autoReturning = true;
      }
    }
    if (this.pendingAction) {
      const action = this.pendingAction;
      const via = this.pendingVia;
      this.pendingAction = null;
      this.pendingPhone = false;
      this.pendingVia = null;
      this.dwellUntil = 0;                 // 动身了，上一处的驻留作废
      this.executeBase(action, via);
      this.autoReturning = false;
      this._promoteNext();                 // 队里还有：提上来，等这趟走完再动
      return;
    }
    if (this.pendingPhone) {
      this.pendingPhone = false;
      this.startPhone();
    }
  }

  diagnostics(now = Date.now()) {
    const a = this.model.autonomy;
    let idleIn = null;
    if (a && a.applyTo?.includes(this.state)) {
      if (this.model.states?.[this.state]?.kind === 'session') {
        idleIn = this.sessionHoldMs(now);       // 会话态：从她说完话起算
      } else if (this.lastInputAt != null) {
        idleIn = Math.max(0, Number(a.idleAfterMs ?? 10000) - (now - this.lastInputAt));
      }
    }
    return {
      state: this.state,
      clip: this.currentClip,
      busy: this.busy,
      parked: this.parked,
      cut: this.cut,
      pendingAction: this.pendingAction,
      pendingPhone: this.pendingPhone,
      queue: this.queue.map(q => q.action),
      dwellInMs: this.dwellUntil ? Math.max(0, this.dwellUntil - now) : 0,
      task: this.task,
      phoneEnteredAt: this.phoneEnteredAt,
      phoneAfterArrival: this.phoneAfterArrival,   // 排查「到床边了却没拿手机」用
      lastOutboundAt: this.lastOutboundAt,
      autoReturning: this.autoReturning,
      idleInMs: idleIn,
      quietMs: this.lastInputAt == null ? null : now - this.lastInputAt,
      loops: this.loops,
      linked: this.linked,
      unlinked: !this.linked,
      linkReason: this.linkReason,
      via: this.pendingVia,
      moveTarget: this.moveTarget,
      softIdleSkippedAt: this.lastSoftIdleSkip?.at ?? null,
      lastEvent: this.lastEvent,
      history: this.history.slice(-8)
    };
  }
}
