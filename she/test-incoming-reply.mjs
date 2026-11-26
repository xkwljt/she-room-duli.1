// 验收：床上发呆收到消息 → 先看手机 → 回消息 → 然后才执行动作（用户 2026-11-14 定案）。
// 覆盖 ① 回响层只认「有消息到了」这个事实，不解析内容、不替她决定做什么
// ② 床上发呆先派「去拿手机」，并把身体占住，她随后想做的事排队
// ③ 连发不重复起身；她自己补一句「拿手机」也不重复
// ④ 画板 / 电脑前 / 她自己在别处都不拽回来（「除非她自己想去」）
// ⑤ 回完消息、身体回床后才放行排队的活动；一直不回也有超时兜底
// ⑥ 零跳帧（命令只是入队）、桥接零改动、页面所见与注入逐字一致、第一版零改动。
// 全部虚拟时钟 / 纯函数 / 源码断言，零网络、零真实素材改动。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActivityFlow, activityConf, activityTail } from './activity.mjs';
import { buildAwareness, EnergyMeter } from './awareness.mjs';
import { BridgeEcho, parseIncomingLine, parseDeviceLine, parseFlowLine, parseFlowToolLine } from './bridge-echo.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
const echoSrc = fs.readFileSync(path.join(ROOT, 'bridge-echo.mjs'), 'utf8');
const engineSrc = fs.readFileSync(path.join(ROOT, 'engine.mjs'), 'utf8');
const awarenessSrc = fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8');
const BRIDGE_DIR = bridgeDir();
const sheRoomSrc = fs.readFileSync(path.join(BRIDGE_DIR, 'src/she-room.js'), 'utf8');
const sheRoomPromptSrc = fs.readFileSync(path.join(BRIDGE_DIR, 'src/she-room-prompt.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

const baseRoom = (state = 'idle', at = '床', doing = '躺着发呆') => ({
  ready: true, state, at, doing, sinceMs: 180000, quietMs: 90000,
  lit: ['bed'], dark: [], spots: { bed: '床' }, light: '台灯',
  goingTo: null, onTheWay: false, task: null
});
const candoOf = (activity) =>
  buildAwareness(baseRoom(), {
    model, linked: true, energy: new EnergyMeter(72), weather: model.weather,
    now: 1000, activity
  }).lines.find(l => l.tag === 'cando').text;

/** 虚拟时钟 + 记录所有下发，完全零副作用。 */
function harness(overrides = {}) {
  let t = 0;
  const pushed = [];
  const messages = [];
  const flow = new ActivityFlow({
    model,
    now: () => t,
    push: (e) => pushed.push({ ...e, at: t }),
    runMessage: (hit, mode) => {
      messages.push({ hit, mode, at: t });
      return { ok: true, canSend: false, landed: true };
    },
    ...overrides
  });
  return { flow, pushed, messages, at: (v) => { t = v; }, now: () => t };
}
const userLine = (text, at = 1, key = 'private:10001') =>
  JSON.stringify({ at, key, role: 'user', text });
const incoming = (at = 1, text = '在吗') => parseIncomingLine(userLine(text, at));
const drawEvent = () => ({ type: 'draw', label: '画板', source: 'she' });

// ── ① 回响层：只认事实 ────────────────────────────────────────────────
{
  const hit = incoming();
  ok('用户消息能读出事件', Boolean(hit) && hit.kind === 'incoming');
  ok('来源标成 user_message', hit.source === 'user_message');
  ok('只带 text / at / key，不含任何动作判定', !('action' in hit) && !('intent' in hit));
  const cmdHit = incoming(2, '去画画吧，顺便看看天气');
  ok('消息内容含「去画画」也不被解析成动作', cmdHit.kind === 'incoming' &&
    cmdHit.text === '去画画吧，顺便看看天气' && !('action' in cmdHit));
  ok('消息内容含「别拿手机」也不改变事件类型',
    incoming(3, '去画板，别拿手机').kind === 'incoming');
  ok('她自己说的话不算用户消息', parseIncomingLine(
    JSON.stringify({ at: 4, role: 'assistant', text: '我下床了' })) === null);
  ok('工具日志不算用户消息', parseIncomingLine(
    JSON.stringify({ type: 'call', time: 'x', tool: 'mcp__snowluma__qq_send_message', args: '{}' }), 'tools') === null);
  ok('chat 解析器不吃 tools 行', parseIncomingLine(
    JSON.stringify({ type: 'call', tool: 'anything' })) === null);
  ok('空文本不算消息', parseIncomingLine(userLine('   ', 5)) === null);
  ok('超长文本不算消息', parseIncomingLine(userLine('啊'.repeat(501), 6)) === null);
  ok('坏 JSON 不算消息', parseIncomingLine('{oops') === null);
  ok('两条消息时间戳不同 → 去重键不同', incoming(7).key !== incoming(8).key);
  ok('同一会话的键带 key 前缀', incoming(9).key.startsWith('incoming:private:'));

  // 老三个解析器对 user 行全部不动：新事件没有挤掉旧语义。
  const u = userLine('画完了，收笔', 10);
  ok('user 行不会被画完解析器误收尾', parseFlowLine(u, 'chat') === null);
  ok('user 行不会被设备解析器误判成发送', parseDeviceLine(u, 'chat') === null);

  let gotIncoming = 0, gotDevice = 0, gotIntent = 0, gotFinish = 0;
  const echo = new BridgeEcho({
    toolLog: path.join(ROOT, '__no_such_tool_log__'),
    chatLog: path.join(ROOT, '__no_such_chat_log__'),
    onIncoming: () => { gotIncoming += 1; },
    onDevice: () => { gotDevice += 1; },
    onIntent: () => { gotIntent += 1; },
    onFinish: () => { gotFinish += 1; }
  });
  echo.feed(userLine('起床', 11), 'chat');
  echo.feed(userLine('在吗', 12), 'chat');
  echo.feed(userLine('在吗', 12), 'chat');            // 同一行重复喂
  echo.feed(JSON.stringify({ at: 13, role: 'assistant', text: '画完了，收笔' }), 'chat');
  echo.feed(JSON.stringify({ type: 'call', time: 't14', tool: 'mcp__snowluma__qq_send_message', args: '{}' }), 'tools');
  ok('两条用户消息走 onIncoming 各一次', gotIncoming === 2);
  ok('同一行重复喂被去重', gotIncoming === 2);
  ok('用户消息不走 onDevice / onIntent / onFinish', gotDevice === 1 && gotIntent === 0 && gotFinish === 1);
  ok('「画完了」仍走 onFinish（老链路不回归）', gotFinish === 1);
  ok('发送工具仍走 onDevice（老链路不回归）', gotDevice === 1);
}

// ── ② 床上发呆：先拿手机，身体占住 ────────────────────────────────────
{
  const h = harness();
  h.flow.noteRoom('idle');
  const r = h.flow.submitIncoming(incoming(1), 'idle');
  ok('床上发呆收到消息 → 派「去拿手机」', r.result === 'travel');
  ok('只派一条 phone 命令', h.pushed.length === 1 && h.pushed[0].type === 'phone');
  ok('命令来源是用户消息，不是她自己发文字', h.pushed[0].source === 'user_message');
  ok('派过之后 hasIncoming() 为真', h.flow.hasIncoming() === true);
  ok('snapshot 里能看到待回消息', h.flow.snapshot().awaitingReply?.dispatched === true);
  ok('处境写明「先拿起手机才回得了」', h.flow.line('idle').includes('先拿起手机'));
  ok('只读快照派生 goingTo=phone', h.flow.pendingTarget('idle') === 'phone');
  ok('身体已到 phone 就不再派生', h.flow.pendingTarget('phone') === null);

  h.at(2000);
  const r2 = h.flow.submitIncoming(incoming(2, '别催'), 'idle');
  ok('同一串连发不重复起身', r2.result === 'already' && h.pushed.length === 1);
  ok('连发只把等待起点往后挪', h.flow.snapshot().awaitingReply.at === 2000);
}

// ── ③ 不打断的边界 ───────────────────────────────────────────────────
{
  const desk = harness(); desk.flow.noteRoom('desk');
  ok('电脑前就地看消息、不移动',
    desk.flow.submitIncoming(incoming(1), 'desk').result === 'in_place' && desk.pushed.length === 0);

  const draw = harness(); draw.flow.noteRoom('draw');
  const before = draw.flow.snapshot().pending;
  ok('画板前消息攒着、不抢身体',
    draw.flow.submitIncoming(incoming(1), 'draw').result === 'queued' && draw.pushed.length === 0);
  ok('攒着时不重复往 pending 记一条', draw.flow.snapshot().pending === before);

  const win = harness(); win.flow.noteRoom('window');
  ok('她自己在窗边做事不拽回来',
    win.flow.submitIncoming(incoming(1), 'window').result === 'elsewhere' && win.pushed.length === 0);
  ok('别处只标记待回、不假装已派手机', win.flow.hasIncoming() === false &&
    win.flow.snapshot().awaitingReply?.dispatched === false);

  const busyMsg = harness(); busyMsg.flow.noteRoom('idle');
  busyMsg.flow.submitIncoming(incoming(1), 'idle');
  busyMsg.flow.submitMessage({ source: 'send_tool' }, 'idle');
  busyMsg.flow.submitIncoming(incoming(2), 'idle');
  ok('身体正忙着回上一轮消息时不重复起身', busyMsg.pushed.length === 1);
}

// ── ④ 顺序：先回消息，回完再去画画 ────────────────────────────────────
{
  const h = harness();
  h.flow.noteRoom('idle');
  h.flow.submitIncoming(incoming(1, '现在再去看看你的房间吧'), 'idle');

  const act = h.flow.submitActivity(drawEvent(), 'idle');
  ok('收到消息后她说要去画画 → 排在回消息之后', act.result === 'waiting');
  ok('排队期间一条 draw 都不下发', !h.pushed.some(e => e.type === 'draw'));
  ok('hasIncoming 让 landText 能把重复的「拿手机」挡掉', h.flow.hasIncoming() === true);
  ok('处境里此刻说的是「先拿起手机」', h.flow.line('idle').includes('先拿起手机'));

  // 她真的把文字发出去了：设备层只等身体到位，不再推第二条 phone。
  const msg = h.flow.submitMessage({ source: 'send_tool', text: '我下床了' }, 'idle');
  ok('回消息后待回标记清掉', h.flow.snapshot().awaitingReply === null);
  ok('设备层收到 arranged 模式', h.messages.length === 1 && h.messages[0].mode === 'arranged');
  ok('没有第二条拿手机命令', h.pushed.filter(e => e.type === 'phone' || e.type === 'message').length === 1);
  ok('此刻仍不下发 draw', !h.pushed.some(e => e.type === 'draw'));

  // 页面播完：到手机 → 回床 → 排队的活动才放行
  h.at(3000); h.flow.noteRoom('phone', 3000);
  ok('身体到手机，活动仍占着', h.flow.snapshot().active?.entered === true);
  h.at(6000); h.flow.noteRoom('idle', 6000);
  ok('回床后活动释放', h.flow.snapshot().active === null);
  const out = h.flow.tick(6000, 'idle');
  ok('回完消息才放行画画', out.some(x => x.event === 'draw'));
  ok('draw 排在 phone 之后', h.pushed.findIndex(e => e.type === 'phone') <
    h.pushed.findIndex(e => e.type === 'draw'));
  ok('整轮一共两条命令，没有闪回', h.pushed.length === 2);
}

// ── ⑤ 一直不回：超时放开 ─────────────────────────────────────────────
{
  const h = harness();
  h.flow.noteRoom('idle');
  h.flow.submitIncoming(incoming(1), 'idle');
  h.flow.submitActivity(drawEvent(), 'idle');
  h.at(activityConf(model).incomingTimeoutMs + 1);
  const out = h.flow.tick(h.now(), 'idle');
  ok('她一直没回，超时后不再锁着身体', h.flow.snapshot().awaitingReply === null);
  ok('超时后排队的活动也能放行', out.some(x => x.event === 'draw'));
}

// ── ⑥ 处境措辞与优先级 ───────────────────────────────────────────────
{
  const conf = activityConf(model);
  ok('配置写在 model 里，可由用户调', conf.incomingStates.includes('idle'));
  ok('缺字段逐项退回默认', activityConf({}).incomingStates.includes('idle') &&
    activityConf({}).incomingTimeoutMs === 90000);
  ok('busy 优先于 incoming', activityTail('draw', conf, { busy: true, incoming: true }) === conf.lines.busy);
  ok('pending 优先于 incoming', activityTail('idle', conf, { pending: 1, incoming: true }) === conf.lines.pending);
  ok('incoming 优先于 waiting / held',
    activityTail('idle', conf, { incoming: true, waiting: 1, held: true }) === conf.lines.incoming);
  ok('没有活动时处境一字不加', activityTail('idle', conf) === '');
  const line = candoOf(conf.lines.incoming);
  ok('incoming 文案挂在已白名单的 cando 行', line.includes(conf.lines.incoming));
  // 设备的旧口径（「得先拿起手机或去电脑前」）在 2026-11-18 换成了发送门控的措辞：
  // 床上要先拿手机，别处说话不强制手机。这里只验这一层没被挤掉。
  ok('cando 行仍保留发消息的规矩（床上要先拿手机）', line.includes('手机还在床头'));
  const roomText = buildAwareness({ ...baseRoom(), goingTo: 'phone', goingToLabel: '手机', onTheWay: true }, {
    model, linked: true, energy: new EnergyMeter(72), weather: model.weather, now: 1000
  }).lines.find(l => l.tag === 'room').text;
  ok('动身那几秒处境写「正往手机去」', roomText.includes('正往手机去'));
}

// ── ⑦ 接线、零跳帧、桥接零改动 ───────────────────────────────────────
{
  ok('回响层导出用户消息解析器', echoSrc.includes('export function parseIncomingLine('));
  ok('feed 里用户消息优先于设备解析', echoSrc.indexOf('parseIncomingLine(raw, kind)') <
    echoSrc.indexOf('parseDeviceLine(raw, kind)'));
  ok('BridgeEcho 有 onIncoming 回调', echoSrc.includes('this.onIncoming'));
  ok('回响层注释写明不解析内容', echoSrc.includes('不读内容、不猜') || echoSrc.includes('不解析内容'));
  ok('serve 接上 onIncoming', serveSrc.includes('onIncoming: (hit)'));
  ok('onIncoming 先查三段链路', /onIncoming: \(hit\) => \{[\s\S]{0,120}link\.status\(\)\.linked/.test(serveSrc));
  ok('serve 把事实交给活动流', serveSrc.includes('flow.submitIncoming(hit, liveState())'));
  ok('landText 用 hasIncoming 去重', serveSrc.includes("intent.action === 'phone' && flow.hasIncoming()"));
  ok('去重回执是 flow=already（桥接已认识）', serveSrc.includes("flow: 'already'"));
  ok('设备层支持 arranged 模式', serveSrc.includes("mode === 'arranged'"));
  ok('arranged 时不重复下发命令', serveSrc.includes('收到消息时已派过拿手机，不重复下发'));
  ok('处境仍由唯一一份 flow.line 生成', serveSrc.includes("flow.line(room?.state || 'idle')"));
  ok('画板那段按「正在画 → 画完了 → 通用」三档接管 busy 句',
    /artwork\.easelLine\(room\?\.state \|\| 'idle'\)[\s\S]{0,120}?artwork\.doneActivity\(room\?\.state \|\| 'idle'\)[\s\S]{0,60}?flow\.line/.test(serveSrc));
  ok('goingTo 标签写成「手机」而不是「手机前」', serveSrc.includes("phone: '手机' }"));
  // phone 的 spot 落在 'bed'，直接取位置名会变成「正往床去」——端到端真踩过。
  // 2026-11-14：拆成两张表 —— GOING_LABEL 是「正往哪儿去」（phone 说手机），
  // AT_LABEL 是「到位后的位置名」（phone 就是床，手机就在床边）。别把两张混成一张。
  const goingTable = (serveSrc.match(/const GOING_LABEL = \{[^}]*\}/) || [''])[0];
  ok('phone 派生固定写「手机」，不取床这个 spot',
    goingTable.includes("phone: '手机'") && !goingTable.includes("phone: '床'"));
  ok('引擎仍是「播满一轮回到衔接帧」，零跳帧', engineSrc.includes('this.pendingPhone = true') &&
    engineSrc.includes('衔接帧'));
  ok('本轮不改桥接 she-room.js', !sheRoomSrc.includes('submitIncoming') &&
    sheRoomSrc.includes('explainNoMove'));
  ok('桥接仍认 flow=already 的回执', sheRoomSrc.includes("flow === 'already'"));
  // 顺带补齐上一轮遗漏：she_room 工具回执里还留着「那边还暗着」，
  // 与她处境里已改的「没开灯，家具都在」不一致，她会又转述成「全黑着」。
  // 2026-11-21：尾巴「只是看不太清」两边一起删（画面加了环境光，轮廓真看得见）。
  const lightLine = '那边没开灯，家具都在';
  ok('处境与工具回执的灯光措辞逐字一致',
    awarenessSrc.includes(lightLine) && sheRoomPromptSrc.includes(lightLine));
  ok('桥接回执里不再有「那边还暗着」', !sheRoomPromptSrc.includes('那边还暗着'));
  ok('第一版 model.json 仍在', fs.existsSync(path.join(ROOT, 'model.json')));
  ok('第一版 player.html 仍在', fs.existsSync(path.join(ROOT, 'player.html')));
}

// ── ⑦ 她把「画完了」写进 she_room 的 say，而不是发到 QQ（2026-11-14 实跑）────
// 工具日志里那句话不在 chat-digest，老回响层看不见 → 活动流收不到收尾 →
// 一直画到 maxBusyMs（8 分钟）才兜底回床，她就说「我画了好久」。
{
  const call = (say, extra = {}) => JSON.stringify({
    type: 'call', time: '2026-11-14T03:06:29.178Z',
    tool: 'mcp__snowluma__she_room',
    args: JSON.stringify({ say }), ...extra
  });

  console.log('\n# 7. she_room 的 say 也能给画画收尾');
  const hit = parseFlowToolLine(call('画完了，把笔放下'), 'tools');
  ok('工具日志里的「画完了」被认成收尾', Boolean(hit) && hit.kind === 'finish' &&
    hit.source === 'she_tool_finish' && hit.text === '画完了，把笔放下');
  ok('「还没画完」不收尾', parseFlowToolLine(call('还没画完呢，等会儿'), 'tools') === null);
  ok('「正在画」不收尾', parseFlowToolLine(call('正在画一只小鲸鱼'), 'tools') === null);
  ok('不带完成式的 say 不收尾', parseFlowToolLine(call('在纸上画一只小鲸鱼'), 'tools') === null);
  ok('只认 call，不认 result', parseFlowToolLine(
    JSON.stringify({ type: 'result', time: 'x', tool: 'mcp__snowluma__she_room',
      args: JSON.stringify({ say: '画完了' }) }), 'tools') === null);
  ok('别的工具不收尾', parseFlowToolLine(
    JSON.stringify({ type: 'call', time: 'x', tool: 'mcp__snowluma__qq_send_message',
      args: JSON.stringify({ say: '画完了' }) }), 'tools') === null);
  ok('args 已是对象也认', Boolean(parseFlowToolLine(
    JSON.stringify({ type: 'call', time: 'x', tool: 'mcp__snowluma__she_room', args: { say: '收笔了' } }), 'tools')));
  ok('chat 路径老行为不变', Boolean(parseFlowLine(
    JSON.stringify({ role: 'assistant', at: 1, text: '画完了' }), 'chat')));

  const finishes = [];
  const echo = new BridgeEcho({
    bridgeDir: path.join(ROOT, '__no_such_dir__'),
    onFinish: (h) => finishes.push(h), dedupeMs: 60_000, log: () => {}
  });
  const line = call('画完了，把笔放下');
  echo.feed(line, 'tools');
  echo.feed(line, 'tools');   // 同一条 call 只算一次
  ok('feed 触发一次收尾，重复喂被去重', finishes.length === 1);
  ok('feed 把工具 say 交给 onFinish', finishes[0]?.source === 'she_tool_finish');

  ok('serve 的 landText 先认完成式', serveSrc.includes('finishIntent(text) && flow.finish('));
  ok('landText 收笔回执是 landed=true', serveSrc.includes("flow: 'finished'"));
  ok('feed 里工具 say 也走收尾', echoSrc.includes('parseFlowLine(raw, kind) || parseFlowToolLine(raw, kind)'));
  ok('重复收尾不写成「没在画画」', serveSrc.includes("justFinished ? '刚收过笔，不重复'"));
  ok('8 分钟兜底仍是最后一道保险', model.activity.maxBusyMs === 480000);
  ok('本轮仍不改桥接 she-room.js', !sheRoomSrc.includes('parseFlowToolLine'));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
