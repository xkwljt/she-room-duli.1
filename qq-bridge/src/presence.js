// 角色演出层的只读状态来源。
// 只观察 owner 的真实 QQ 输入，不参与回复、不写记忆、不调用模型。

let baseState = 'idle';
let lastEvent = null;
let lastOutbound = null;
let lastOutboundAt = 0;
let lastId = 0;

// 出站文本只是「她说了什么」这一事实，不参与任何判断；截断到 200 字够演出页用。
const OUTBOUND_MAX_CHARS = 200;

const COMMANDS = {
  desk: [
    '看看电脑', '看电脑', '去看电脑', '去用电脑', '用电脑', '玩电脑', '去玩电脑',
    '打开电脑', '看看笔记本', '看笔记本', '去用笔记本', '用笔记本', '玩笔记本'
  ],
  rest: [
    '躺下', '躺下休息', '去躺下', '休息', '去休息', '休息吧', '睡觉', '去睡觉',
    '回床上休息', '回床上躺会儿'
  ],
  idle: [
    '回床上', '回床上待机', '回来待机', '自己待着', '待着', '待机动画'
  ]
};

function normalizeText(text) {
  return String(text ?? '')
    .trim()
    .replace(/[\s，。！？!?、,．.~～]+/g, '')
    .slice(0, 200);
}

export function classifyPresenceCommand(text) {
  const clean = normalizeText(text);
  if (!clean || clean.startsWith('/')) return null;
  // 否定句不能被关键词误触发，例如“不要看电脑”仍只是普通消息。
  if (/^(别|不要|不准|禁止)/.test(clean)) return null;
  for (const [command, aliases] of Object.entries(COMMANDS)) {
    if (aliases.includes(clean)) return command;
  }
  return null;
}

export function notePresenceMessage({ text, isOwner }) {
  if (!isOwner) return null;
  const clean = normalizeText(text);
  if (!clean || clean.startsWith('/')) return null;

  const command = classifyPresenceCommand(clean);
  if (command) baseState = command;

  // id 同时充当游标：即使桥接重启，新事件的 id 也必然大于页面保存的旧 id。
  const now = Date.now();
  lastId = Math.max(now, lastId + 1);
  lastEvent = {
    id: lastId,
    // type 是**给演出页的旧契约**，保留不动（它现在还在吃这个字段）。
    // 但指令判定本身已经不再吞掉原文：text 一并上报，让演出页自己决定怎么理解，
    // 桥接这边不再用一张窄词表替它下结论。
    type: command || 'phone',
    text: clean,
    at: now
  };
  return lastEvent;
}

/**
 * 她的一条回复**真的发出去之后**才会被调用（失败/取消都不调）。
 * 只记事实：text + 时间，方便演出页算「她回完之后过了几秒」。
 */
export function notePresenceOutbound({ text } = {}) {
  const clean = String(text ?? '').trim().slice(0, OUTBOUND_MAX_CHARS);
  if (!clean) return null;

  const now = Date.now();
  lastId = Math.max(now, lastId + 1);
  lastOutbound = {
    id: lastId,
    type: 'outbound',
    text: clean,
    at: now
  };
  lastOutboundAt = now;
  return lastOutbound;
}

export function presenceSnapshot() {
  return {
    state: baseState,
    lastEvent,
    // 新增字段只增不改：演出页要算「她回完之后过了几秒」，靠的就是这两个。
    lastOutbound,
    lastOutboundAt,
    serverTime: Date.now()
  };
}

export function resetPresenceForTests() {
  baseState = 'idle';
  lastEvent = null;
  lastOutbound = null;
  lastOutboundAt = 0;
  lastId = 0;
}
