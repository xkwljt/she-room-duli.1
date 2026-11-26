import assert from 'node:assert/strict';
import {
  classifyPresenceCommand,
  notePresenceMessage,
  notePresenceOutbound,
  presenceSnapshot,
  resetPresenceForTests
} from '../src/presence.js';

resetPresenceForTests();

assert.equal(classifyPresenceCommand('看看电脑'), 'desk');
assert.equal(classifyPresenceCommand('去看看电脑！'), null, '非注册句式不猜测');
assert.equal(classifyPresenceCommand('不要看电脑'), null);
assert.equal(classifyPresenceCommand('/status'), null);
assert.equal(classifyPresenceCommand('躺下休息。'), 'rest');
assert.equal(classifyPresenceCommand('回床上'), 'idle');

// 非 owner 不控制画面。
assert.equal(notePresenceMessage({ text: '看看电脑', isOwner: false }), null);
assert.equal(presenceSnapshot().lastEvent, null);
assert.equal(presenceSnapshot().lastOutbound, null);

// 普通 QQ 消息触发一次看手机。
const phone = notePresenceMessage({ text: '在吗', isOwner: true });
assert.equal(phone.type, 'phone');
assert.equal(presenceSnapshot().state, 'idle');

// 视频指令触发对应动作，而不是先触发看手机。
const desk = notePresenceMessage({ text: '看看电脑', isOwner: true });
assert.equal(desk.type, 'desk');
assert.equal(presenceSnapshot().state, 'desk');
assert.ok(desk.id > phone.id, '事件游标必须递增');

const rest = notePresenceMessage({ text: '躺下休息', isOwner: true });
assert.equal(rest.type, 'rest');
assert.equal(presenceSnapshot().state, 'rest');

console.log('PASS: owner 隔离、QQ 消息看手机、电脑/休息/待机指令、否定句与游标');

// ── 演出页桥接（本次新增）：只上报事实，不替演出页判指令 ──────────────────
// 桥接自己的窄词表里没有 douyin 意图，但这不该让原文消失：type 保持旧的
// 'phone'（演出页现在还在吃），text 一并带上，怎么理解交给演出页。
resetPresenceForTests();
const douyin = notePresenceMessage({ text: '打开电脑看会抖音吧', isOwner: true });
assert.equal(douyin.type, 'phone', 'legacy type 保持不变');
assert.equal(douyin.text, '打开电脑看会抖音吧', '原文必须上报，不能被词表吞掉');
assert.equal(typeof douyin.at, 'number');

// 否定句仍不误触发 legacy type，但仍作为普通消息带上原文。
const negated = notePresenceMessage({ text: '不要看电脑', isOwner: true });
assert.equal(negated.type, 'phone');
assert.equal(negated.text, '不要看电脑');
console.log('PASS: 入站事件带原文、否定句不误触发 legacy type');

// ── 出站事实：只有真的发出去才上报，并暴露 lastOutboundAt ────────────────
resetPresenceForTests();
const inbound = notePresenceMessage({ text: '在吗', isOwner: true });
const outbound = notePresenceOutbound({ text: '我在呢，刚看完条视频' });
assert.equal(outbound.type, 'outbound');
assert.equal(outbound.text, '我在呢，刚看完条视频');
assert.equal(typeof outbound.at, 'number');
assert.ok(outbound.id > inbound.id, 'outbound 游标必须继续递增');

let snapshot = presenceSnapshot();
assert.deepEqual(snapshot.lastOutbound, outbound);
assert.equal(snapshot.lastOutboundAt, outbound.at);
assert.equal(snapshot.lastEvent.id, inbound.id, '出站不能冲掉入站事实');

// 截断到 200 字；空文本不产生事件（没发出去的沉默不是一条回复）。
assert.equal(notePresenceOutbound({ text: '看'.repeat(300) }).text.length, 200);
assert.equal(notePresenceOutbound({ text: '   ' }), null);
assert.equal(notePresenceOutbound(), null);
console.log('PASS: outbound 事件与 lastOutboundAt');

// ── 快照字段只增不改（演出页在吃旧字段）────────────────────────────────
resetPresenceForTests();
snapshot = presenceSnapshot();
assert.deepEqual(Object.keys(snapshot), ['state', 'lastEvent', 'lastOutbound', 'lastOutboundAt', 'serverTime']);
assert.equal(snapshot.state, 'idle');
assert.equal(snapshot.lastEvent, null);
assert.equal(snapshot.lastOutbound, null);
assert.equal(snapshot.lastOutboundAt, 0);
assert.equal(typeof snapshot.serverTime, 'number');
console.log('PASS: 快照字段不变（state/lastEvent/serverTime + 新增 lastOutbound/lastOutboundAt）');
