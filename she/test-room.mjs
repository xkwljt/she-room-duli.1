// 房间意识层单测：位置/光/觉察/安静独白/snapshot。不跑引擎，只喂事件。
import { checker, loadImpl } from './test-harness.mjs';

const BASELINE = process.env.SHE_BASE === 'baseline';
const { RoomMind, model } = await loadImpl(BASELINE ? './baseline/' : './');
const t = checker('test-room' + (BASELINE ? '（改前基线）' : ''));
const room = model.room;
const L = room.awareness;
// 用真实量级的 epoch：lastQuietAt 初值是 0，虚拟时钟从 0 起会把第一次独白推迟到 60 秒。
const EPOCH = 1700000000000;
const at = (sec) => { Date.now = () => EPOCH + sec * 1000; };
const now = () => Date.now();

// ── 1 开场：她回到自己的位置 ────────────────────────────────────────
{
  at(0);
  const m = new RoomMind(model);
  t.eq(m.state, 'idle', '开场 state=idle');
  t.eq(m.awareness, L['enter:idle'], '开场说 enter:idle 那句');
  t.eq(m.goingTo, null, '开场不在路上');
  t.eq(m.task, null, '开场没有任务');
}

// ── 2 snapshot：LLM 能直接读的那一份 ───────────────────────────────
{
  at(0);
  const m = new RoomMind(model);
  at(10);
  const s = m.snapshot(now());
  t.eq(s.room, room.name, 'snapshot.room');
  t.eq(s.atKey, 'bed', 'snapshot.atKey=bed');
  t.eq(s.at, room.spots.bed.label, 'snapshot.at=床');
  t.eq(s.state, 'idle', 'snapshot.state');
  t.eq(s.doing, model.states.idle.label, 'snapshot.doing');
  t.eq(s.clip, 'idle', 'snapshot.clip');
  t.eq(s.light, room.spots.bed.light, 'snapshot.light=手机屏那一小块光');
  t.eq(JSON.stringify(s.lit), JSON.stringify(['bed']), 'snapshot.lit 只有她所在的位置');
  t.eq(JSON.stringify(s.dark), JSON.stringify(['desk']), 'snapshot.dark 是其余位置');
  t.eq(s.onTheWay, false, 'snapshot.onTheWay=false');
  t.eq(s.task, null, 'snapshot.task=null');
  t.eq(s.taskLabel, null, 'snapshot.taskLabel=null');
  t.eq(s.memory.length, room.memory.length, 'snapshot.memory 条数');
  t.eq(JSON.stringify(s.spots), JSON.stringify({ bed: room.spots.bed.label, desk: room.spots.desk.label }), 'snapshot.spots 键值');
  t.near(s.sinceMs, 10000, 0.001, 'snapshot.sinceMs');
  s.memory.push('x');
  t.eq(m.memory.length, room.memory.length, 'snapshot.memory 是副本，改它不污染房间记忆');
}

// ── 3 开始走：说「往那边去」，位置不变 ──────────────────────────────
{
  at(0);
  const m = new RoomMind(model);
  const line = m.onEngineEvent({ kind: 'move', from: 'idle', to: 'desk' });
  t.eq(line, L['idle->desk'], 'move 说 idle->desk 那句');
  t.eq(m.state, 'idle', 'move 不改 state（她还没到）');
  t.eq(m.goingTo, 'desk', 'move 记 goingTo');
  const s = m.snapshot(now());
  t.eq(s.onTheWay, true, '过渡中 onTheWay=true');
  t.eq(s.goingToLabel, model.states.desk.label, 'goingToLabel=电脑前面');
  t.eq(s.atKey, 'bed', '过渡中仍算在床上');
}

// ── 4 到了：换位置、换光、清掉在路上 ────────────────────────────────
{
  at(0);
  const m = new RoomMind(model);
  m.onEngineEvent({ kind: 'move', from: 'idle', to: 'desk' });
  at(19);
  const line = m.onEngineEvent({ kind: 'enter', state: 'desk' });
  t.eq(line, L['enter:desk'], 'enter:desk 说书桌灯亮那句');
  t.eq(m.state, 'desk', 'enter 改 state');
  t.eq(m.goingTo, null, 'enter 清 goingTo');
  const s = m.snapshot(now());
  t.eq(JSON.stringify(s.lit), JSON.stringify(['desk']), '到书桌后只有书桌亮');
  t.eq(JSON.stringify(s.dark), JSON.stringify(['bed']), '床这边变暗');
  t.eq(s.light, room.spots.desk.light, '光换成台灯');
  t.near(s.sinceMs, 0, 0.001, 'stateSince 在 enter 时重置');
}

// ── 5 任务：$t 会被替换成插件 label ─────────────────────────────────
{
  at(0);
  const m = new RoomMind(model);
  const line = m.onEngineEvent({ kind: 'task', action: 'start', name: 'douyin' });
  t.eq(m.task, 'douyin', 'task:start 记下任务');
  t.ok(!line.includes('$t'), 'task:start 的句子里 $t 已被替换', 'line=' + line);
  t.eq(line, L['task:douyin'].replace('$t', model.plugins.douyin.label), 'task:start 用插件 label 替换 $t');
  const s = m.snapshot(now());
  t.eq(s.taskLabel, model.plugins.douyin.label, 'snapshot.taskLabel=刷抖音');
  t.eq(m.onEngineEvent({ kind: 'task', action: 'stop', name: 'douyin' }), null, 'task:stop 不出台词');
  t.eq(m.task, null, 'task:stop 清任务');
}

// ── 6 auto：空闲回归有自己那句 ──────────────────────────────────────
{
  at(5);
  const m = new RoomMind(model);
  at(30);
  const line = m.onEngineEvent({ kind: 'auto', from: 'phone', to: 'idle' });
  t.eq(line, L['auto:idle'], 'auto 说 auto:idle 那句');
  t.near(m.snapshot(now()).sinceMs, 0, 0.001, 'auto 重置 stateSince');
}

// ── 7 phone 也在床上：位置跟 kinds 无关，跟 spot 有关 ───────────────
{
  at(0);
  const m = new RoomMind(model);
  m.onEngineEvent({ kind: 'enter', state: 'phone' });
  const s = m.snapshot(now());
  t.eq(s.atKey, 'bed', 'phone 仍在床上');
  t.eq(s.light, room.spots.bed.light, 'phone 的光还是手机屏');
  t.eq(JSON.stringify(s.dark), JSON.stringify(['desk']), 'phone 时书桌是暗的');
}

// ── 8 安静独白：45 秒才冒一句，之后每 60 秒一句，三句轮换 ────────────
{
  at(0);
  const m = new RoomMind(model);
  const lines = room.quiet.lines;
  at(44); t.eq(m.update(now()), null, '44 秒还不到（afterMs=45000）');
  at(45); t.eq(m.update(now()), lines[0], '45 秒冒第一句');
  at(75); t.eq(m.update(now()), null, '刚冒过不会连发');
  at(104); t.eq(m.update(now()), null, 'repeatMs=60000 未到');
  at(105); t.eq(m.update(now()), lines[1], '105 秒冒第二句');
  at(165); t.eq(m.update(now()), lines[2], '165 秒冒第三句');
  at(225); t.eq(m.update(now()), lines[0], '三句轮换回第一句');
}

// ── 9 安静独白只在躺着发呆时冒：做事时不打扰她 ──────────────────────
{
  at(0);
  const m = new RoomMind(model);
  m.onEngineEvent({ kind: 'enter', state: 'desk' });
  at(200); t.eq(m.update(now()), null, 'kind=task 时不出安静独白');
  m.onEngineEvent({ kind: 'enter', state: 'phone' });
  at(400); t.eq(m.update(now()), null, 'kind=session 时也不出（只有 rest 才说）');
}

// ── 10 有人说话就重置安静计时 ──────────────────────────────────────
{
  at(0);
  const m = new RoomMind(model);
  at(30); m.noteInput(now());
  at(74); t.eq(m.update(now()), null, 'noteInput 之后 44 秒还不冒（从说话那一刻算）');
  at(75); t.eq(m.update(now()), room.quiet.lines[0], 'noteInput 之后 45 秒才冒');
}

// ── 11 没配 quiet 也能跑（模型可裁剪） ─────────────────────────────
{
  at(0);
  const bare = { ...model, room: { ...model.room, quiet: null } };
  const m = new RoomMind(bare);
  t.eq(m.quiet, null, 'quiet 字段为 null');
  at(999); t.eq(m.update(now()), null, 'quiet 为 null 时不出独白');
}

process.exit(t.report() ? 1 : 0);
