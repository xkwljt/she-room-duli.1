// 回响层：把她「自己已经做了 / 说了想做什么」落回身体。
//
// 为什么要这一层：第二版以前，QQ 侧每轮都把「【窗外】此刻晴、零下一度」直接塞进
// 她的提示词，还有个 window_look 工具能绕开身体查天气。结果她在 QQ 里说
// 「刚去窗边看了」，房间里的身体却还躺床上 —— 正是用户最在意的「另一个她」。
// 现在天气只有一个来源：她自己走到窗边亲眼看见（房间 P3 末端功能）。
//
// v1.0 补上同一类分裂的第二半：发消息。她能隔着 QQ 发送工具在窗边把话发出去，
// 身体既不用起身、发完也不回床。现在发送工具调用会走设备事件（onDevice），
// 由房间决定「得先去拿手机 / 已经在设备前」，再安排发完回发呆。
//
// 这一层只做**翻译**，不发明意图、不解析用户的话、不按关键词替她决定：
//   ① 她调了 window_look（想看窗）→ 把这句愿望交给 IntentResolver；
//   ② 她自己说「我去窗边看看」/「我去拿手机发给你」→ 同一条路；
//   ③ 她调了 qq_send_* / qq_reply（真的发了）→ 设备事件，不经过意图词表；
//   ④ 用户发来一条消息（2026-11-14）：只认「有消息到了」这个事实，不读内容、不猜
//      她该做什么。房间在床上发呆时据此先去拿手机，动作排在回完消息之后（见 activity.mjs）。
//      这不是「因为她被问了话就自动起身」：她自己在别处做事、在画板上、在电脑前都不拽回来。
//   ⑤ 她说「画完了」→ 占用类活动收尾，放笔回床（chat 日志与 she_room 的 say 都认）；
//   ⑦ 她说「我试试挪到电脑前面去」「我去书架翻两页」→ 同一个 IntentResolver，
//      身体跟上她自己说出口的地点（2026-11-15 补，见 parseSpotLine）；
//   ⑧ 认不出 / 过去时 / 否定 / 没连上，一律不动。
//
// 数据源是 qq-bridge 的本地 JSONL 日志（纯只读、增量、零网络）。
// 启动时把游标对齐到文件末尾，**不重放历史** —— 和 she-room.js 任务消费者的规矩一致。

import fs from 'node:fs';
import path from 'node:path';

const WINDOW_LOOK = /window_look/;
// 只认「我要去看」这种未来意愿；「刚去窗边看了」是过去时，不补演一遍。
const FUTURE = /(我想去|我要去|我去|我走到|我起身|我起来|先去|去窗边|走到窗边|看看外面|看窗外)/;
const PAST = /(刚|刚才|看过了|已经看过|回来了|看完)/;

// ── 发消息 / 分享：能力只挂在手机和电脑上 ─────────────────────────────
// 和 bridge.js 的 SEND_TOOL_RE 同一套工具名，但不改桥接、不拦发送：
// 这里只把「她真的发了」这件事回响给房间，让身体跟上。
const SEND_TOOL = /^mcp__snowluma__qq_(send_group_message|send_private_message|send_burst|send_message|reply)$/;
// 她自己说要分享 / 要去拿手机，属于「先走到设备前」的愿望，交给 IntentResolver。
const DEVICE_FUTURE = /(我想发|我要发|我去拿|我去电脑|我坐到电脑|先拿手机|先去电脑|想分享|发给你|给你发|拿手机|去电脑前|发条消息|发个消息|跟你说)/;
const DEVICE_WORD = /(手机|电脑|发消息|发信息|分享|消息|发给你|给你发)/;
const DEVICE_PAST = /(刚才发了|已经发了|发过了|发完了|刚发过)/;
// 「我去窗边看看再发给你」是看窗的意愿，别被设备分支抢走。
const OTHER_SPOT = /(窗|外面|书架|看书|画板)/;
const FLAT_RE = /[\s，。！？、,.!?~～"'“”‘’()（）]/g;

/** 一行日志 → 一条她自己的愿望。返回 null = 不当作动作，绝不硬凑。 */
export function parseEchoLine(line, kind = 'tools') {
  let rec;
  try { rec = JSON.parse(line); } catch { return null; }
  if (!rec || typeof rec !== 'object') return null;

  if (kind === 'tools') {
    if (rec.type !== 'call' || !WINDOW_LOOK.test(String(rec.tool || ''))) return null;
    return {
      text: '我想去窗边看看外面',
      source: 'window_look',
      at: Number(rec.at) || 0,
      key: 'window_look:' + String(rec.time || rec.at || '')
    };
  }

  if (kind === 'chat') {
    if (rec.role !== 'assistant') return null;
    const text = String(rec.text ?? '').trim();
    if (!text || text.length > 200) return null;
    const flat = text.replace(/[\s，。！？、,.!?~～"'“”‘’()（）]/g, '');
    if (PAST.test(flat) || !FUTURE.test(flat)) return null;
    if (!/(窗|外面)/.test(flat)) return null;
    return {
      text,
      source: 'she_said',
      at: Number(rec.at) || 0,
      key: 'she_said:' + String(rec.at || '') + ':' + text
    };
  }
  return null;
}

/**
 * 一行日志 → 设备事件 / 设备愿望。
 * 独立于 parseEchoLine：老函数仍然只认「看窗」，发送工具在它眼里依旧不算意图
 * （test-weather-link.mjs 锁着这条），避免把两种动作混成一套规则。
 *   kind='message'  → 她真的发了消息，房间要决定身体去哪、什么时候回床；
 *   kind='intent'   → 她自己说要去拿手机 / 去电脑前，走 IntentResolver；
 *   null            → 不动。
 */
export function parseDeviceLine(line, kind = 'tools') {
  let rec;
  try { rec = JSON.parse(line); } catch { return null; }
  if (!rec || typeof rec !== 'object') return null;

  if (kind === 'tools') {
    // 只认调用，不认回执：一次发送会同时写 call 和 result 两行，别算两次。
    if (rec.type !== 'call') return null;
    const tool = String(rec.tool || '');
    if (!SEND_TOOL.test(tool)) return null;
    return {
      kind: 'message', source: 'send_tool', at: Number(rec.at) || 0,
      key: 'send_tool:' + String(rec.time || rec.at || ''), text: null
    };
  }

  if (kind === 'chat') {
    if (rec.role !== 'assistant') return null;
    const text = String(rec.text ?? '').trim();
    if (!text || text.length > 200) return null;
    const flat = text.replace(FLAT_RE, '');
    if (DEVICE_PAST.test(flat) || !DEVICE_FUTURE.test(flat) || !DEVICE_WORD.test(flat)) return null;
    if (OTHER_SPOT.test(flat)) return null;
    return {
      kind: 'intent', source: 'she_said_device', text,
      at: Number(rec.at) || 0,
      key: 'she_said_device:' + String(rec.at || '') + ':' + text
    };
  }
  return null;
}

// ── 她说要去某个地方：身体跟上这句话 ──────────────────────────────────
// 2026-11-15 实测：她在 QQ 里写「行，我试试挪到电脑前面去」，却一次 she_room 都没调；
// 老的两条规则只认「看窗」和「拿手机/发消息」，书架、画板、电脑前这些全落空 ——
// 整晚就只剩系统自动的 phone/idle 会动，看起来像「整个房间坏了」。
// 这里只认**第一人称未来/尝试意愿 + 明确地点**：过去时、否定、转述别人的话一律不动；
// 命中后仍把她原话交给 IntentResolver 判，判不出就如实不动，绝不替她发明意图。
// 与 parseEchoLine（只认看窗）、parseDeviceLine（只认设备）并列，老边界一条不改。
const SPOT_FUTURE = /(我想去|我要去|我去|我试试|我打算|我准备|我起身|我起来|先去|挪到|走过去|去坐|去站|过去看|去看)/;
const SPOT_DONE = /(刚才|刚|已经|过了|完了|回来了|看过了|翻到|带着|待过|坐过|画过了|回床|不去|别去|没去|不用)/;
const SPOT_TARGET = /(书架|看书|翻两页|翻书|读|画板|画画|画一张|电脑|刷抖音|窗边|外面)/;

/** 一行她自己说的话 → 一条「想去某地」的愿望。返回 null = 不当作动作。 */
export function parseSpotLine(line, kind = 'chat') {
  let rec;
  try { rec = JSON.parse(line); } catch { return null; }
  if (!rec || typeof rec !== 'object' || kind !== 'chat') return null;
  if (rec.role !== 'assistant') return null;
  const text = String(rec.text ?? '').trim();
  if (!text || text.length > 200) return null;
  const flat = text.replace(FLAT_RE, '');
  if (SPOT_DONE.test(flat) || !SPOT_FUTURE.test(flat) || !SPOT_TARGET.test(flat)) return null;
  return {
    text, source: 'she_said_spot',
    at: Number(rec.at) || 0,
    key: 'she_said_spot:' + String(rec.at || '') + ':' + text
  };
}

// ── 用户来消息：先看手机再回，动作排在回完消息之后 ─────────────────────
// 只认 role:'user' 这一事实，text 仅用于日志与去重，**绝不解析语义**。
// 以前只有「她真的调了 qq_send_*」才会让身体去拿手机，那时文字早发出去了；
// 现在把触发点提前到消息抵达，身体先动，她才回话。
/** 一行日志 → 一条刚到的用户消息。返回 null = 不当作事件。 */
export function parseIncomingLine(line, kind = 'chat') {
  let rec;
  try { rec = JSON.parse(line); } catch { return null; }
  if (!rec || typeof rec !== 'object' || kind !== 'chat') return null;
  if (rec.role !== 'user') return null;
  const text = String(rec.text ?? '').trim();
  if (!text || text.length > 500) return null;
  return {
    kind: 'incoming', source: 'user_message', text,
    at: Number(rec.at) || 0,
    // 用时间戳做键：同一条消息只算一次，连发两句一样的话也不会被 dedupe 吞掉。
    key: 'incoming:' + String(rec.key || '') + ':' + String(rec.at || '')
  };
}

// ── 画完了：占用类活动的收尾信号 ───────────────────────────────────────
// 只认完成式。「等我画完」「还没画完」「正在画」都是未来/进行，别把人从画板上拽下来。
// 独立成第三个解析器：parseEchoLine 仍只认看窗、parseDeviceLine 仍只认设备，
// 老测试锁着的边界一条都不碰。
const FINISH_DONE = /(画完了|画好了|画完啦|画好啦|收笔了|搁笔了|画够了|画累了|不画了|不想画了|放下画板)/;
const FINISH_NOT_YET = /(还没画|没画完|没画好|画不完|等我画完|等我把画|正在画)/;
const SHE_ROOM_TOOL = /(^|__)she_room$/;

/** 一句她说的话 → 是不是完成式。chat 与 she_room 的 say 共用这一份判定。 */
function isFinishText(text) {
  const flat = String(text ?? '').trim().replace(FLAT_RE, '');
  if (!flat || FINISH_NOT_YET.test(flat) || !FINISH_DONE.test(flat)) return false;
  return true;
}

/** 一行她自己说的话 → 画完了吗。返回 null = 不收尾。 */
export function parseFlowLine(line, kind = 'chat') {
  let rec;
  try { rec = JSON.parse(line); } catch { return null; }
  if (!rec || typeof rec !== 'object' || kind !== 'chat') return null;
  if (rec.role !== 'assistant') return null;
  const text = String(rec.text ?? '').trim();
  if (!text || text.length > 200 || !isFinishText(text)) return null;
  return {
    kind: 'finish', source: 'she_said_finish', text,
    at: Number(rec.at) || 0,
    key: 'finish:' + String(rec.at || '') + ':' + text
  };
}

/**
 * 2026-11-14：她常常不把「画完了」发到 QQ，而是直接写进 she_room 的 say 参数
 * （tool-calls.jsonl 里是 {"tool":"mcp__snowluma__she_room","args":"{\"say\":\"画完了，把笔放下\"}"}）。
 * 那句话不在 chat-digest 里，parseFlowLine 永远看不到；结果活动流收不到收尾信号，
 * 一直循环到 maxBusyMs（8 分钟）才兜底回床 —— 她就会如实说「我画了好久」。
 * 这里把同一句完成式从工具日志里也读出来，判定与 chat 路径共用，边界一条不改。
 * 只认 call，不认 result（同一次调用写两行，别收尾两次）。
 */
export function parseFlowToolLine(line, kind = 'tools') {
  let rec;
  try { rec = JSON.parse(line); } catch { return null; }
  if (!rec || typeof rec !== 'object' || kind !== 'tools') return null;
  if (rec.type !== 'call' || !SHE_ROOM_TOOL.test(String(rec.tool || ''))) return null;
  let args = rec.args;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== 'object') return null;
  const text = String(args.say ?? '').trim();
  if (!text || text.length > 200 || !isFinishText(text)) return null;
  return {
    kind: 'finish', source: 'she_tool_finish', text,
    at: Number(rec.at) || 0,
    key: 'finish_tool:' + String(rec.time || rec.at || '') + ':' + text
  };
}

export class BridgeEcho {
  constructor(options = {}) {
    const dir = options.bridgeDir || '';
    this.files = {
      tools: options.toolLog || path.join(dir, 'state', 'tool-calls.jsonl'),
      chat: options.chatLog || path.join(dir, 'state', 'chat-digest.jsonl')
    };
    this.offsets = { tools: 0, chat: 0 };
    this.remainder = { tools: '', chat: '' };
    this.seen = new Map();
    this.onIntent = typeof options.onIntent === 'function' ? options.onIntent : () => {};
    this.onDevice = typeof options.onDevice === 'function' ? options.onDevice : () => {};
    this.onFinish = typeof options.onFinish === 'function' ? options.onFinish : () => {};
    this.onIncoming = typeof options.onIncoming === 'function' ? options.onIncoming : () => {};
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.pollMs = Math.max(300, Number(options.pollMs) || 1500);
    this.dedupeMs = Math.max(1000, Number(options.dedupeMs) || 60_000);
    this.timer = null;
    this.started = false;
  }

  /** 启动时不重放历史；文件被轮换（变小）时从头再来。 */
  align() {
    for (const kind of ['tools', 'chat']) {
      try { this.offsets[kind] = fs.statSync(this.files[kind]).size; }
      catch { this.offsets[kind] = 0; }
      this.remainder[kind] = '';
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.align();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }

  poll() {
    for (const kind of ['tools', 'chat']) {
      try { this._read(kind); } catch (error) { this.log(`${kind} 读取失败：${error?.message || error}`); }
    }
  }

  _read(kind) {
    const file = this.files[kind];
    let size;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < this.offsets[kind]) {           // 日志被重写/轮换了
      this.offsets[kind] = 0;
      this.remainder[kind] = '';
    }
    if (size === this.offsets[kind]) return;
    const len = size - this.offsets[kind];
    const buf = Buffer.alloc(len);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      fs.readSync(fd, buf, 0, len, this.offsets[kind]);
    } catch { return; }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
    this.offsets[kind] = size;
    const raw = this.remainder[kind] + buf.toString('utf8');
    const lines = raw.split('\n');
    this.remainder[kind] = lines.pop() || '';  // 末尾半行留给下次
    for (const line of lines) this.feed(line, kind);
  }

  /** 直接喂一行（单测用；线上由 poll 调）。画完了最优先（chat / she_room say 都算），其次用户来消息 / 设备事件 / 看窗愿望，共用去重。 */
  feed(line, kind = 'tools') {
    const raw = String(line ?? '').trim();
    const finishHit = parseFlowLine(raw, kind) || parseFlowToolLine(raw, kind);
    if (finishHit) {
      const at = this.now();
      const seen = this.seen.get(finishHit.key);
      if (Number.isFinite(seen) && at - seen < this.dedupeMs) return null;
      this.seen.set(finishHit.key, at);
      try { this.onFinish(finishHit, kind); }
      catch (error) { this.log(`画完收尾失败：${error?.message || error}`); }
      return finishHit;
    }
    const incomingHit = parseIncomingLine(raw, kind);
    const deviceHit = incomingHit ? null : parseDeviceLine(raw, kind);
    // 地点愿望放最后：看窗 / 设备两条老规则先认，认不出的才轮到它，避免同一句派两次。
    const hit = incomingHit || deviceHit || parseEchoLine(raw, kind) || parseSpotLine(raw, kind);
    if (!hit) return null;
    const now = this.now();
    const last = this.seen.get(hit.key);
    if (Number.isFinite(last) && now - last < this.dedupeMs) return null;
    this.seen.set(hit.key, now);
    if (this.seen.size > 200) {
      for (const [key, at] of this.seen) if (now - at > this.dedupeMs) this.seen.delete(key);
    }
    try {
      if (incomingHit) this.onIncoming(incomingHit, kind);
      else if (deviceHit?.kind === 'message') this.onDevice(deviceHit, kind);
      else this.onIntent(hit.text, hit.source, hit);
    } catch (error) { this.log(`落地失败：${error?.message || error}`); }
    return hit;
  }
}
