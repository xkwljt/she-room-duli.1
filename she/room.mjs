// 房间意识层：她知道自己有一个房间。
//
// 这一层不产生任何画面，它做的是「她在房间里的什么位置、房间里哪边亮着、她记得什么」。
// 它有两出口：
//   ① awareness —— 一行她的觉察，落在屏幕上（淡入淡出，不抢戏）
//   ② snapshot() —— 结构化数据，给 window.__she.room 和 serve 的 /api/room，
//      让 DeepSeek harness 里的 LLM 能直接读到「她此刻在房间的哪里」再替她说话。
//
// 零 token：所有句子都写在 model.room 里，这里只负责按迁移挑一句、轮换安静时的独白。

export class RoomMind {
  constructor(model) {
    this.model = model;
    const room = model.room || {};
    this.name = room.name || '她的房间';
    this.spots = room.spots || {};
    this.memory = room.memory || [];
    this.lines = room.awareness || {};
    this.quiet = room.quiet || null;

    this.state = model.defaultState || 'idle';
    this.goingTo = null;           // 正在往哪走（过渡中才有值）
    this.task = null;
    this.awareness = '';
    this.quietIndex = 0;
    this.lastInputAt = Date.now();
    this.stateSince = Date.now();
    this.lastQuietAt = 0;
    // 开场第一句：她回到自己的位置。
    this.say(this.pick('enter:' + this.state));
  }

  spotOf(state) {
    return this.model.states?.[state]?.spot || null;
  }

  // 当前亮着的地方：只有她所在的位置有光，房间其余部分是暗的。
  // 这正是「以前黑漆漆，现在不一样」的落点 —— 她走到哪，哪一块才亮。
  litSpots() {
    const here = this.spotOf(this.state);
    return here ? [here] : [];
  }

  darkSpots() {
    const here = this.spotOf(this.state);
    return Object.keys(this.spots).filter(k => k !== here);
  }

  pick(key) {
    return this.lines[key] || null;
  }

  say(text, taskLabel = null) {
    if (!text) return null;
    const line = taskLabel ? text.replace(/\$t/g, taskLabel) : text.replace(/\$t/g, '');
    this.awareness = line;
    this.awarenessAt = Date.now();
    return line;
  }

  // 引擎事件 -> 觉察。from 可能为 null（开场）。
  onEngineEvent(evt) {
    if (!evt) return null;

    if (evt.kind === 'link') {
      return this.say(evt.linked ? this.pick('link:up') : this.pick('link:down'));
    }

    if (evt.kind === 'task' && evt.action === 'start') {
      this.task = evt.name || null;
      const label = this.model.plugins?.[evt.name]?.label || evt.name;
      return this.say(this.pick(`task:${evt.name}`), label);
    }
    if (evt.kind === 'task' && evt.action === 'stop') {
      this.task = null;
      return null;
    }

    if (evt.kind === 'auto') {
      this.stateSince = Date.now();
      return this.say(this.pick(`auto:${evt.to}`) || this.pick(`*->${evt.to}`));
    }

    if (evt.kind === 'move') {
      // 开始走：说「往那边去」，不说「到了」。位置要等她真到了才变。
      this.goingTo = evt.to || null;
      return this.say(this.pick(`${evt.from}->${evt.to}`));
    }

    if (evt.kind === 'enter') {
      this.state = evt.state;
      this.goingTo = null;
      this.stateSince = Date.now();
      return this.say(this.pick(`enter:${evt.state}`) || this.pick(`*->${evt.state}`));
    }
    return null;
  }

  // 有人跟她说话了：重置安静计时，安静独白先不冒。
  noteInput(now = Date.now()) {
    this.lastInputAt = now;
  }

  // 长时间没人说话：她自己对房间确认一句。只在躺着发呆时冒，别在做事时打扰她。
  update(now = Date.now()) {
    if (!this.quiet) return null;
    const after = Number(this.quiet.afterMs ?? 45000);
    const repeat = Number(this.quiet.repeatMs ?? 60000);
    const idleSince = Math.max(this.lastInputAt, this.stateSince);
    if (now - idleSince < after) return null;
    if (now - this.lastQuietAt < repeat) return null;
    if ((this.model.states?.[this.state]?.kind || 'rest') !== 'rest') return null;
    if (this.model.states?.[this.state]?.quiet === false) return null;   // 睡着了不冒独白
    const lines = this.quiet.lines || [];
    if (!lines.length) return null;
    this.lastQuietAt = now;
    const line = lines[this.quietIndex % lines.length];
    this.quietIndex += 1;
    return this.say(line);
  }

  snapshot(now = Date.now()) {
    const spot = this.spotOf(this.state);
    const state = this.model.states?.[this.state] || {};
    const clip = state.clip ? this.model.clips?.[state.clip] : null;
    return {
      room: this.name,
      at: spot ? (this.spots[spot]?.label || spot) : null,
      atKey: spot,
      state: this.state,
      doing: state.label || this.state,
      goingTo: this.goingTo,
      goingToLabel: this.goingTo ? (this.model.states?.[this.goingTo]?.label || this.goingTo) : null,
      onTheWay: Boolean(this.goingTo),
      clip: state.clip || null,
      clipLabel: clip?.label || null,
      light: spot ? (this.spots[spot]?.light || null) : null,
      lit: this.litSpots(),
      dark: this.darkSpots(),
      task: this.task,
      taskLabel: this.task ? (this.model.plugins?.[this.task]?.label || this.task) : null,
      awareness: this.awareness,
      awarenessAgeMs: now - (this.awarenessAt || now),
      memory: this.memory.slice(),
      sinceMs: now - this.stateSince,
      quietMs: now - this.lastInputAt,
      spots: Object.fromEntries(Object.entries(this.spots).map(([k, v]) => [k, v.label || k]))
    };
  }
}
