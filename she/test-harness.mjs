// 测试用虚拟时钟 + MockVideo + 断言器。只用于暂存目录里的验证，不属于 she/ 源码。
// 引擎自己只认 adapter 的 {getTime,seek,play,pause,isSeeking,setSrc,duration}，
// 这里用 MockVideo 顶替 <video>，用假 Date.now 顶替真实时钟，所以时间线可以精确到毫秒。

export const STEP = 0.005;          // 5ms 步进
export const EPS = 0.06;            // 引擎在 t >= dur-0.05 就判段落结束，比对时留一点余量

// 片段时长：model.clips[name].at = [起, 止]，真实 mp4 时长就是两者之差。
export function clipDurations(model) {
  const map = new Map();
  for (const [name, c] of Object.entries(model.clips || {})) {
    const at = c.at;
    // 倒放段（grab_rev / get_off_bed）的 at 是降序，时长取绝对值。
    const dur = Array.isArray(at) && at.length === 2
      ? Math.max(0.1, Math.abs(Number(at[1]) - Number(at[0])))
      : 4;
    map.set(c.src, { name, dur, loop: c.loop === true });
  }
  return map;
}

export class MockVideo {
  constructor(model) {
    this.durations = clipDurations(model);
    this.src = null;
    this.t = 0;
    this.dur = 0;
    this.loop = false;                            // 循环片段：<video loop> 自己回绕
    this.seeks = 0;                               // seek 次数：循环点不该再有 seek
    this.playing = false;
    this._awaitReady = null;
  }
  setSrc(src) {
    if (this.src === src) return false;          // 同一个文件：直接可用
    const info = this.durations.get(src);
    this.src = src;
    this.t = 0;
    this.dur = info?.dur || 4;
    this.loop = info?.loop === true;
    this.playing = false;
    return true;                                  // 换了 src：等 metadata
  }
  seek(t) { this.seeks += 1; this.t = Math.max(0, Number(t) || 0); }
  play() { this.playing = true; }
  pause() { this.playing = false; }
  isSeeking() { return false; }
  duration() { return this.dur; }
  getTime() { return this.t; }
  advance(dtSec) {
    if (!this.playing) return;
    this.t += dtSec;
    // 原生 loop 的行为：播到末尾自己回到开头。引擎 2026-11-17 起靠「时间倒退」认循环点，
    // 不再每轮 seek(0)（那一下要先盖冻帧再揭开，正是她看手机时「卡一卡」的来处）。
    if (this.loop && this.dur > 0 && this.t >= this.dur) this.t -= this.dur;
  }
}

// 一条时间线：脚本按时间点投事件，其余时间只是推进虚拟时钟。
export class Rig {
  constructor({ SheEngine, RoomMind = null, model, startAt = 0 }) {
    this.model = model;
    this.nowMs = startAt;
    this.video = new MockVideo(model);
    this.engine = new SheEngine(model, this.video);
    this.room = RoomMind ? new RoomMind(model) : null;
    this.log = [];
    this.engine.on((evt) => {
      this.log.push({
        at: this.nowMs, kind: evt.kind, action: evt.action ?? null, name: evt.name ?? null,
        from: evt.from ?? null, to: evt.to ?? null, state: this.engine.state
      });
      if (this.room) {
        const line = this.room.onEngineEvent(evt);
        if (line) this.log.push({ at: this.nowMs, kind: 'say', text: line, state: this.engine.state });
      }
    });
  }
  // Date.now 在整个进程里是全局的：谁在跑就归谁的时钟。
  use() { Date.now = () => this.nowMs; return this; }
  start() { this.use(); this.engine.start(); this.pump(); return this; }
  pump() {
    if (this.video._awaitReady) { const fn = this.video._awaitReady; this.video._awaitReady = null; fn(); }
  }
  step(dtSec = STEP) {
    this.nowMs += dtSec * 1000;
    this.video.advance(dtSec);
    this.pump();
    this.engine.update(this.nowMs);
    this.pump();
  }
  runTo(sec) {
    this.use();
    while (this.nowMs / 1000 < sec - 1e-9) this.step();
    return this;
  }
  // 按时间点跑一串事件；每项 {t, do(rig)}。
  script(items) {
    const sorted = [...items].sort((a, b) => a.t - b.t);
    for (const item of sorted) { this.runTo(item.t); this.use(); item.do(this); }
    return this;
  }
  event(evt) { this.use(); return this.engine.handleEvent(evt, this.nowMs); }
  // 只取某类事件的时刻（秒）
  times(kind, filter = () => true) {
    return this.log.filter(e => e.kind === kind && filter(e)).map(e => e.at / 1000);
  }
  first(kind, filter = () => true) {
    const e = this.log.find(x => x.kind === kind && filter(x));
    return e ? e.at / 1000 : null;
  }
  fmt() {
    return this.log.map(e => {
      const t = (e.at / 1000).toFixed(3).padStart(7);
      if (e.kind === 'say') return t + '  say        ' + e.text;
      const extra = [e.action, e.name, e.from, e.to].filter(Boolean).join(' ');
      return t + '  ' + e.kind.padEnd(10) + extra;
    }).join('\n');
  }
}

export function checker(title) {
  let pass = 0, fail = 0;
  const failures = [];
  const ok = (cond, label, detail = '') => {
    if (cond) { pass += 1; return true; }
    fail += 1;
    failures.push(label + (detail ? ' — ' + detail : ''));
    return false;
  };
  const near = (actual, expected, tol, label) => ok(
    actual != null && Math.abs(actual - expected) <= tol,
    label,
    'actual=' + (actual == null ? 'null' : Number(actual).toFixed(3)) + ' expected≈' + expected.toFixed(3) + '±' + tol
  );
  const eq = (actual, expected, label) => ok(
    JSON.stringify(actual) === JSON.stringify(expected), label,
    'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected)
  );
  const report = () => {
    if (fail) {
      console.log('');
      for (const f of failures) console.log('  ✗ ' + f);
    }
    console.log('');
    console.log(title + ': tests ' + (pass + fail) + '  pass ' + pass + '  fail ' + fail);
    return fail;
  };
  return { ok, near, eq, report, get pass() { return pass; }, get fail() { return fail; } };
}

// 改前/改后两套实现：./ 是改后，./baseline/ 是抽出来没动过的。
export async function loadImpl(base = './') {
  const SheEngine = (await import(base + 'engine.mjs')).SheEngine;
  const { RoomMind } = await import(base + 'room.mjs');
  const { parseCommand, toEvent, normalize } = await import(base + 'commands.mjs');
  const fs = await import('node:fs/promises');
  const url = new URL(base + 'model.json', import.meta.url);
  const model = JSON.parse(await fs.readFile(url, 'utf8'));
  return { SheEngine, RoomMind, parseCommand, toEvent, normalize, model, where: base };
}
