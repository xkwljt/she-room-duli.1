// 验收：身体一次只做一件事（用户 2026-11-12 定案）。
// 覆盖 ① 同回合「去画画 + 回消息」→ 先回消息、回完再去画画，不闪现
// ② 画画（含出发段）手占着，期间消息只攒着、不打断循环
// ③ 一直画到她说「画完了」才放笔回床；画完想分享得重新走到设备前
// ④ 电脑前刷视频就地回消息，不移动、不回床
// ⑤ 桥接零改动、页面所见与注入逐字一致、第一版零改动。
// 全部虚拟时钟 / 纯函数 / 临时文件，零网络、零真实素材改动。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ActivityFlow, activityConf, classify, finishIntent, activityTail } from './activity.mjs';
import { buildAwareness, EnergyMeter } from './awareness.mjs';
import { parseCommand } from './commands.mjs';
import { BridgeEcho, parseFlowLine, parseEchoLine, parseDeviceLine } from './bridge-echo.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
const awarenessSrc = fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8');
const statusSrc = fs.readFileSync(path.join(ROOT, 'status.mjs'), 'utf8');
const echoSrc = fs.readFileSync(path.join(ROOT, 'bridge-echo.mjs'), 'utf8');
const BRIDGE_DIR = bridgeDir();
const bridgePrompt = await import(pathToFileURL(path.join(BRIDGE_DIR, 'src/she-room-prompt.js')).href);
const bridgePromptSrc = fs.readFileSync(path.join(BRIDGE_DIR, 'src/she-room-prompt.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

const baseRoom = (state = 'idle', at = '床', doing = '躺着发呆') => ({
  ready: true, state, at, doing, sinceMs: 180000, quietMs: 90000,
  lit: ['bed'], dark: [], spots: { bed: '床' }, light: '台灯'
});
const awareOpts = (extra = {}) => ({
  model, linked: true, energy: new EnergyMeter(72), weather: model.weather, now: 1000, ...extra
});
const candoOf = (state, activity = '') =>
  buildAwareness(baseRoom(state), awareOpts({ activity })).lines.find(l => l.tag === 'cando').text;

/** 虚拟时钟 + 记录所有下发，完全零副作用。 */
function harness(overrides = {}) {
  let t = 0;
  const pushed = [];
  const messages = [];
  const flow = new ActivityFlow({
    model,
    now: () => t,
    push: (e) => pushed.push(e),
    runMessage: (hit, mode) => {
      messages.push({ hit, mode, at: t });
      return { ok: true, canSend: false, landed: true };
    },
    ...overrides
  });
  return { flow, pushed, messages, at: (v) => { t = v; }, now: () => t };
}

console.log('# 1. 配置与纯判定：占用 / 就地 / 画完了');
{
  const conf = activityConf(model);
  ok('读 model.activity 的占用状态', conf.busyStates.includes('draw'));
  ok('读 model.activity 的就地回消息状态', conf.replyInPlace.includes('desk'));
  ok('同回合缓冲是 2.5 秒', conf.settleMs === 2500);
  // 回归锁：v0.12 的 7 秒缓冲比 she_room 的 3 秒观察窗口还长，
  // 工具会在窗口里读到「没动静」，回她「多半没听懂」，她就跟着说「我去不了画板」。
  const sheRoomSrc = fs.readFileSync(path.join(BRIDGE_DIR, 'src/she-room.js'), 'utf8');
  const observeMs = Number((sheRoomSrc.match(/SHE_ROOM_OBSERVE_MS\s*=\s*(\d+)/) || [])[1]);
  ok('she_room 观察窗口读得到', Number.isFinite(observeMs) && observeMs > 0, String(observeMs));
  ok('缓冲必须小于 she_room 观察窗口', conf.settleMs < observeMs, `${conf.settleMs} < ${observeMs}`);
  ok('画画兜底是 8 分钟', conf.maxBusyMs === 480000);
  ok('缺字段逐项退回默认', activityConf({}).busyStates.includes('draw') && activityConf({}).settleMs === 2500);
  ok('配置写漏不整段失效', activityConf({ activity: { settleMs: 1234 } }).maxBusyMs === 480000);
  ok('draw 是占用状态', classify('draw', conf).busy === true);
  ok('desk 是就地回消息', classify('desk', conf).inPlace === true);
  ok('desk 不是占用状态', classify('desk', conf).busy === false);
  ok('window 既不占用也不能就地回', !classify('window', conf).busy && !classify('window', conf).inPlace);
  ok('idle 不占用', classify('idle', conf).busy === false);

  ok('「画完了」算收尾', finishIntent('画完了'));
  ok('「画好了，回床」算收尾', finishIntent('画好了，回床'));
  ok('「不画了」算收尾', finishIntent('不画了'));
  ok('「收笔了」算收尾', finishIntent('收笔了'));
  ok('「等我画完」不算', finishIntent('等我画完') === false);
  ok('「还没画完」不算', finishIntent('还没画完') === false);
  ok('「正在画」不算', finishIntent('正在画') === false);
  ok('随便一句话不算', finishIntent('今天天气不错') === false);

  ok('占用时写「回不了消息」', activityTail('draw', conf, { busy: true }).includes('回不了消息'));
  ok('占用时写「等画完了再去看」', activityTail('draw', conf, { busy: true }).includes('等画完了再去看'));
  // 2026-11-14 用户定案：画着的时候有人发消息，必须提一句，但不逼她立刻起身。
  const busyUnseen = activityTail('draw', conf, { busy: true, unseen: 1 });
  ok('画着有人等：说她还在画', busyUnseen.includes('手上还画着'));
  ok('画着有人等：说出「发过消息、还没回」', busyUnseen.includes('发过消息') && busyUnseen.includes('还没回'));
  ok('画着有人等：仍是「画完再去」，不强行打断', busyUnseen.includes('画完') && !busyUnseen.includes('现在就去'));
  ok('手里没人等时不提这条', !activityTail('draw', conf, { busy: true }).includes('发过消息'));
  ok('攒了消息写「想回得先拿起手机」', activityTail('idle', conf, { pending: 2 }).includes('想回得先拿起手机'));
  ok('没活动没消息时不写多余的话', activityTail('idle', conf) === '');
  ok('准备去画画时写「先把手上的话说完」', activityTail('idle', conf, { held: true }).includes('先把手上的话说完'));
  ok('占用优先于攒消息', activityTail('draw', conf, { busy: true, pending: 3 }).includes('回不了消息'));
}

console.log('# 2. 现场复现：先触发画画，5 秒后要回消息 —— 不闪现');
{
  const h = harness();
  const say = h.flow.submitActivity({ type: 'draw', label: '去画画' }, 'idle');
  ok('她说去画画先压住', say.result === 'held');
  ok('没有立刻下发 draw（不会闪一下）', h.pushed.length === 0);
  ok('没有延迟别的动作（此刻没别的事件）', h.messages.length === 0);

  h.at(5000);
  const send = h.flow.submitMessage({ source: 'send_tool' }, 'idle');
  ok('5 秒后她发消息 → 先去拿手机', send.result === 'travel');
  ok('消息走设备层 travel', h.messages.length === 1 && h.messages[0].mode === 'travel');
  ok('画画被排到后面', send.release === true && h.flow.waiting.map(e => e.type).join() === 'draw');
  ok('此刻仍没有下发 draw', h.pushed.length === 0);
  ok('同回合 tick 不放行', h.flow.tick(5000, 'idle').length === 0 && h.pushed.length === 0);

  h.flow.noteRoom('phone', 6000);
  ok('身体到了手机前，活动才记「进过场」', h.flow.active?.entered === true);
  h.flow.tick(9000, 'phone');
  ok('还在手机前不抢跑', h.pushed.length === 0);
  h.flow.noteRoom('idle', 12000);
  const step = h.flow.tick(12000, 'idle');
  ok('回床后才放行画画', step.some(x => x.kind === 'activity' && x.event === 'draw'));
  ok('下发的确实只有 draw', h.pushed.map(e => e.type).join() === 'draw');
  ok('一条活动流一次只推一件事', h.pushed.length === 1);

  h.flow.noteRoom('draw', 13000);
  ok('真的到了画板', h.flow.isBusy('draw') === true && h.flow.busySince === 13000);
  ok('处境里写「回不了消息」', h.flow.line('draw').includes('回不了消息'));
}

console.log('# 3. 画画期间回不了消息：只攒着，不抢身体');
{
  const h = harness();
  h.flow.noteRoom('draw', 0);
  const before = h.pushed.length;
  const r1 = h.flow.submitMessage({ source: 'send_tool' }, 'draw');
  h.at(2000);
  const r2 = h.flow.submitMessage({ source: 'send_tool' }, 'draw');
  ok('第一条消息排队', r1.result === 'queued' && r1.pending === 1);
  ok('第二条消息接着排队', r2.result === 'queued' && r2.pending === 2);
  ok('设备层一次都没被调用', h.messages.length === 0);
  ok('身体动作一条都没下发', h.pushed.length === before);
  ok('tick 也不会偷偷补演', h.flow.tick(3000, 'draw').every(x => x.kind !== 'activity') && h.pushed.length === before);
  ok('攒下的消息在快照里看得见', h.flow.snapshot(3000).pending === 2);
  ok('不是伪造「我回过了」', !h.flow.line('draw').includes('回过了'));

  const done = h.flow.finish('她说画完了，自己放笔回床上');
  ok('她说画完 → 放笔回床', done === true);
  ok('只推 idle，不替她补演回消息', h.pushed.map(e => e.type).join() === 'idle');
  ok('idle 带收尾来由', h.pushed[0].source === 'activity' && h.pushed[0].why.includes('画完'));
  h.flow.noteRoom('idle', 4000);
  ok('回床后不再算占用', h.flow.isBusy('idle') === false);
  ok('回床后读到「刚才画画的时候你发过消息」', h.flow.line('idle').includes('刚才画画的时候你发过消息'));
  ok('回床后明说想回得先拿手机', h.flow.line('idle').includes('想回得先拿起手机或去电脑前'));
  ok('没在画画时「画完了」不收尾', h.flow.finish() === false);
  const again = h.flow.submitMessage({ source: 'send_tool' }, 'idle');
  ok('画完重新走到设备前才回得了消息', again.result === 'travel');
  ok('顾上了就不再一直念叨「还没看」', h.flow.line('idle') === '');
  ok('不补写「我回过了」这种事后感知', h.messages.every(m => m.mode === 'travel'));
}

console.log('# 4. 画完之前一直循环：兜底与超时');
{
  const h = harness();
  h.flow.noteRoom('draw', 0);
  h.at(h.flow.conf.maxBusyMs - 1);
  ok('兜底前一拍不动', h.flow.tick().some(x => x.kind === 'finish') === false);
  h.at(h.flow.conf.maxBusyMs);
  ok('到点自己收笔回床', h.flow.tick().some(x => x.kind === 'finish' && x.reason === 'timeout'));
  ok('兜底也只推 idle', h.pushed.map(e => e.type).join() === 'idle');
  ok('记下收尾原因', h.flow.lastFinish?.reason.includes('画太久') === true);
}
{
  const h = harness();
  const settle = h.flow.conf.settleMs;
  h.flow.submitActivity({ type: 'draw' }, 'idle');
  h.at(settle - 1);
  ok('缓冲没到不派发', h.flow.tick(settle - 1, 'idle').length === 0 && h.pushed.length === 0);
  h.at(settle);
  ok('同回合没有消息 → 真的去画画', h.flow.tick(settle, 'idle').some(x => x.event === 'draw'));
  ok('下发 draw', h.pushed.map(e => e.type).join() === 'draw');
  ok('非占用活动不受这一层影响', h.flow.submitActivity({ type: 'window' }, 'idle').handled === false);
  ok('已经在去画画的路上不重复起头', h.flow.submitActivity({ type: 'draw' }, 'idle').result === 'already');
}
{
  const h = harness();
  h.flow.submitActivity({ type: 'draw' }, 'idle');
  h.flow.submitMessage({ source: 'send_tool' }, 'idle');
  h.at(100000);
  ok('页面卡住没上报，活动也会超时放开', h.flow.tick(100000, 'idle').some(x => x.kind === 'activity'));
  ok('超时后仍能派发排队的画画', h.pushed.some(e => e.type === 'draw'));
}
{
  const h = harness();
  h.flow.noteRoom('draw', 0);
  h.flow.submitMessage({ source: 'send_tool' }, 'draw');
  h.at(h.flow.conf.pendingTtlMs + 1);
  ok('攒太久的消息不再提，免得变成事后日报', h.flow.pendingCount() === 0);
}

console.log('# 5. 电脑前刷视频：就地回消息，不移动不回床');
{
  const h = harness();
  const r = h.flow.submitMessage({ source: 'send_tool' }, 'desk');
  ok('desk 判定为就地回', r.result === 'in_place');
  ok('设备层收到 in_place', h.messages.length === 1 && h.messages[0].mode === 'in_place');
  ok('没有下发去拿手机的动作', h.pushed.length === 0);
  ok('活动三秒就放开，不占着身体', h.flow.active?.inPlace === true && h.flow.active.settleAt === 3000);
  h.at(2999);
  ok('三秒前不抢跑', h.flow.tick(2999, 'desk').length === 0);
  h.at(3000);
  ok('三秒后活动结束', h.flow.tick(3000, 'desk').some(x => x.kind === 'settle'));
  ok('一直留在电脑前，没回床', !h.pushed.some(e => e.type === 'idle'));

  const h2 = harness();
  h2.flow.submitActivity({ type: 'draw' }, 'desk');
  h2.flow.submitMessage({ source: 'send_tool' }, 'desk');
  ok('电脑前也遵守「先回消息再画画」', h2.pushed.length === 0 && h2.flow.waiting.length === 1);
  h2.at(3000);
  h2.flow.tick(3000, 'desk');
  ok('就地回完接着去画画', h2.pushed.map(e => e.type).join() === 'draw');

  ok('serve 里 desk 就地回不排回床定时器', serveSrc.includes("const stayAtDesk = mode === 'in_place' && st.device === 'desk';"));
  ok('serve 里就地回时跳过 armDeviceReturn', serveSrc.includes('if (plan && !stayAtDesk) armDeviceReturn'));
  ok('serve 里就地回返回 returnInMs:null', serveSrc.includes('returnInMs: stayAtDesk ? null : plan?.delayMs ?? null'));
}

console.log('# 6. 回响层：她说「画完了」才是收尾信号');
{
  const line = (text, role = 'assistant', at = 1) => JSON.stringify({ role, at, text });
  ok('完成式识别', parseFlowLine(line('画完了，回床上歇会儿'), 'chat')?.kind === 'finish');
  ok('「画好了」识别', parseFlowLine(line('画好了'), 'chat')?.source === 'she_said_finish');
  ok('「等我画完」不识别', parseFlowLine(line('等我画完'), 'chat') === null);
  ok('「还没画完」不识别', parseFlowLine(line('还没画完呢'), 'chat') === null);
  ok('用户说的话不识别', parseFlowLine(line('画完了吗', 'user'), 'chat') === null);
  ok('工具日志不识别', parseFlowLine(line('画完了'), 'tools') === null);
  ok('坏行不识别', parseFlowLine('{oops', 'chat') === null);
  ok('看窗解析器没被污染', parseEchoLine(line('我去窗边看看'), 'chat')?.source === 'she_said');
  ok('设备解析器没被污染', parseDeviceLine(line('我想去拿手机发给你'), 'chat')?.kind === 'intent');
  ok('画完的话不会冒充设备意愿', parseDeviceLine(line('画完了，回床'), 'chat') === null);
  ok('画完的话不会冒充看窗意愿', parseEchoLine(line('画完了，回床'), 'chat') === null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-flow-'));
  const tools = path.join(dir, 'tools.jsonl');
  const chat = path.join(dir, 'chat.jsonl');
  fs.writeFileSync(tools, '');
  fs.writeFileSync(chat, '');
  const finished = [], intents = [], devices = [];
  const echo = new BridgeEcho({
    toolLog: tools, chatLog: chat, pollMs: 1000, dedupeMs: 60000,
    onFinish: (hit) => finished.push(hit),
    onIntent: (text, source) => intents.push(source),
    onDevice: (hit) => devices.push(hit)
  });
  echo.start();
  ok('启动不重放历史', finished.length === 0);
  fs.appendFileSync(chat, line('画完了，回床', 'assistant', 11) + '\n');
  echo.poll();
  ok('feed 优先走 onFinish', finished.length === 1 && devices.length === 0 && intents.length === 0);
  fs.appendFileSync(chat, line('画完了，回床', 'assistant', 11) + '\n');
  echo.poll();
  ok('同一条画完日志不重复收尾', finished.length === 1);
  fs.appendFileSync(tools, JSON.stringify({ type: 'call', time: 's1', tool: 'mcp__snowluma__qq_send_message' }) + '\n');
  fs.appendFileSync(tools, JSON.stringify({ type: 'call', time: 'w1', tool: 'mcp__web-search-safe__window_look' }) + '\n');
  echo.poll();
  ok('老发送工具仍走 onDevice', devices.length === 1);
  ok('老看窗工具仍走 onIntent', intents.length === 1);
  echo.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('# 7. 处境注入：页面所见与桥接逐字一致，桥接零改动');
{
  const busy = activityTail('draw', activityConf(model), { busy: true });
  const pending = activityTail('idle', activityConf(model), { pending: 1 });
  ok('占用规则挂进 cando 行', candoOf('draw', busy).includes('回不了消息'));
  ok('攒消息规则挂进 cando 行', candoOf('idle', pending).includes('想回得先拿起手机'));
  ok('没活动时不追加任何字', candoOf('window') === candoOf('window', ''));
  const aware = buildAwareness(baseRoom('draw', '画板', '在画画'), awareOpts({ activity: busy }));
  // 2026-11-21：cando 现在可能有两三条（每条都要单独过桥接 500 字闸门），
  // 但 tag 只有这四个 —— 桥接的白名单没被扩，页面的「四个分段」也还是四个。
  const tagSeq = [...new Set(aware.lines.map((l) => l.tag))];
  ok('分段仍只用那四个 tag（cando 可多条，不新增 tag）',
    tagSeq.join(',') === 'room,feeling,outside,cando', tagSeq.join(','));
  ok('v2 带 activity 文本', aware.v2.activity === busy);
  ok('cando 行没超过桥接 500 字上限', candoOf('draw', busy).length < 500);
  ok('不出现第三人称「她」', !aware.text.includes('她'));
  ok('不出现能力 id / 指令字眼', !/指令|goTo|handleEvent|\.mp4/.test(aware.text));

  const data = { ...baseRoom('draw', '画板', '在画画'), v2: aware.v2 };
  const injected = bridgePrompt.formatRoomV2(data);
  const cando = aware.lines.find(l => l.tag === 'cando').text;
  ok('桥接注入里真的有占用规则', injected.includes('回不了消息'));
  ok('页面所见与注入逐字一致', injected.includes('【你现在能做的事】' + cando));
  ok('没另起一个新 tag', !injected.includes('【活动】'));
  ok('措辞只在房间侧生成，桥接零改动', !bridgePromptSrc.includes('回不了消息'));
  // 2026-11-14 起同一行还接 artwork（画板上那张画的提示）与 pageStaleMs（页面卡住时如实说动不了），
  // 仍是可选参数、仍复用 cando tag。
  ok('awareness 接的是可选 activity / artwork 参数', /activity = '', artwork = ''[^}]*\} = options/.test(awarenessSrc));
  // 2026-11-21：cando 从「拼一条」改成「按条目拆成几条」（每条都要过桥接 500 字闸门），
  // 尾巴仍是同一批料：deviceTail / flowTail / artworkTail / staleNote。
  const candoBlock = awarenessSrc.slice(
    awarenessSrc.indexOf('const candoChunks = splitCando(['),
    awarenessSrc.indexOf('for (const chunk of candoChunks)')
  );
  ok('awareness 把 flowTail 拼进 cando', candoBlock.includes('flowTail'));
  ok('deviceTail 也还在同一批里', candoBlock.includes('deviceTail'));
  ok('拆条按桥接的字数闸门走（不是又拼回一条）', candoBlock.includes('splitCando('));
}

console.log('# 7b. 画完回床：画画期间用户发来的消息，收笔后要先去手机');
{
  const { flow, pushed, at } = harness();
  flow.noteRoom('draw', 1000);
  at(1200);
  const queued = flow.submitIncoming({ source: 'user_message' }, 'draw');
  ok('画画时用户来消息不抢身体', queued.result === 'queued');
  ok('但把「有人在等回」这件事实留下了', flow.snapshot().unseen === 1);
  ok('当下不派任何命令', pushed.length === 0);
  ok('画画时处境说手占着，也说出有人在等',
    flow.line('draw').includes('手上还画着') && flow.line('draw').includes('还没回'));
  ok('只提醒不拉她起身（仍是画完再去）', flow.line('draw').includes('画完'));

  // 她说画完了 / 服务端 12 秒到点收笔 —— 两种收笔都走 flow.finish。
  at(5000);
  ok('收笔成功', flow.finish('画收笔了，自己放下笔回床上') === true);
  at(6000);
  flow.noteRoom('idle', 6000);
  flow.tick(6000, 'idle');
  ok('刚回床这个同回合不抢身体（等 settleMs）', pushed.filter(e => e.type === 'phone').length === 0);
  ok('处境里明写「刚才画的时候你发过消息，我还没看」', flow.line('idle').includes('你发过消息'));

  at(8000);
  const out = flow.tick(8000, 'idle');
  const phones = pushed.filter(e => e.type === 'phone');
  ok('过了缓冲就派「去拿手机」', phones.length === 1);
  ok('命令写明是攒着的消息', phones[0]?.why?.includes('攒着的消息'));
  ok('tick 报了这一步', out.some(o => o.event === 'phone'));
  ok('只派一次，不连环拽', flow.tick(8300, 'idle') && pushed.filter(e => e.type === 'phone').length === 1);

  flow.noteRoom('phone', 9000);
  ok('人到手机前就算看见了', flow.snapshot().unseen === 0);
  ok('空攒以后不再派 second 次', flow.tick(12000, 'idle') && pushed.filter(e => e.type === 'phone').length === 1);
}

console.log('# 8. 服务端接线与词表');
{
  ok('model 有 activity 段', Boolean(model.activity && model.activity.busyStates));
  ok('rest 词表认「画完了」', model.commands.intents.find(i => i.type === 'rest').any.includes('画完了'));
  ok('页面兜底词表能解析「画完了」', parseCommand('画完了', model).type === 'rest');
  // 2026-11-14 起 landText 还要认「画完了」这个完成式，所以同一行多引入 finishIntent。
  ok('serve 引入 ActivityFlow', /import \{ ActivityFlow[^}]*\} from '\.\/activity\.mjs';/.test(serveSrc));
  ok('serve 引入 finishIntent', /import \{[^}]*finishIntent[^}]*\} from '\.\/activity\.mjs';/.test(serveSrc));
  // 2026-11-14 起统一读 liveState()：收笔后页面卡在画板前时按「已回床」算，
  // 不然她永远发不了画、也回不了话。
  ok('landText 把占用活动交给活动流', serveSrc.includes('flow.submitActivity(event, liveState())'));
  ok('非占用活动照老路立即落地', serveSrc.includes('if (flowResult.handled)'));
  ok('发消息统一走 handleDeviceEvent', serveSrc.includes('function handleDeviceEvent('));
  ok('/api/message 走活动流', serveSrc.includes('handleDeviceEvent(body, body.source || \'api\')'));
  ok('回响层 onDevice 仍先判意识断开', serveSrc.includes('onDevice: (hit) => {\n      if (!link.status().linked) return;'));
  ok('回响层接了 onFinish', serveSrc.includes('onFinish: (hit) => {'));
  ok('画完了才推 idle 回床', serveSrc.includes("flow.finish('她说画完了，自己放笔回床上')"));
  ok('页面上报驱动 noteRoom', serveSrc.includes('flow.noteRoom(roomSnapshot?.state, roomAt);'));
  ok('页面上报驱动 tick', serveSrc.includes('flow.tick(roomAt, liveState());'));
  // 2026-11-14 起这一拍还要推 artwork.tick：页面切后台 / 被遮挡时浏览器会把页面的定时器
  // 压到几十秒一次，收笔不能等页面上报。
  ok('另有 500ms 定时器驱动 tick（含 artwork）',
    /setInterval\(\(\) => \{\s*const now = Date\.now\(\);\s*try \{ artwork\.tick\(now\); \}/.test(serveSrc) &&
    /try \{ flow\.tick\(now, liveState\(\)\); \}/.test(serveSrc));
  ok('处境生成带上活动规则', /flow\.line\(room\?\.state \|\| 'idle'\)/.test(serveSrc));
  // 三档：正在画（纸还空着）→ 画完了 → 活动流通用句。少一档她就会自己编「没笔没纸」。
  ok('画板那段按「正在画 → 画完了 → 通用」三档接管 busy 句',
    /artwork\.easelLine\(room\?\.state \|\| 'idle'\)[\s\S]{0,120}?artwork\.doneActivity\(room\?\.state \|\| 'idle'\)[\s\S]{0,60}?flow\.line/.test(serveSrc));
  // 回归锁：她刚说「去画板」、页面还没收到命令的那两秒，读快照也必须看到「正往画板去」，
  // 否则 she_room 的 3 秒窗口读到「没动静」，她就说「我去不了画板」。
  ok('排队目标写进只读快照', serveSrc.includes('...derivedRoom()'));
  ok('派生目标带中文位置名', serveSrc.includes('goingToLabel: queued.label') && serveSrc.includes('onTheWay: true'));
  ok('快照读法统一走 derivedRoom', serveSrc.includes('const rawRoom = derivedRoom();'));
  ok('health 暴露活动流状态', serveSrc.includes('activity: flow.snapshot()'));
  ok('新增只读 /api/activity', serveSrc.includes("url.pathname === '/api/activity'"));
  ok('8780 镜像白名单没被改', serveSrc.includes("'/api/health', '/api/device'"));
  ok('多页面只认主播的快照', serveSrc.includes('if (clientId === primaryPage)'));
  // 主控页面自己卡住（切后台/被遮挡/屏幕休眠）时不能一直占着主控，否则整间屋子跟着冻住。
  ok('主播 20 秒不报就让位', serveSrc.includes('now - (pageReports.get(primaryPage) || 0) > 20_000'));
  // 页面回前台立刻补一次上报和取命令，不等下一拍。
  ok('页面回前台立刻补上报', serveSrc.includes('pageStaleMs: roomAt ? Math.max(0, Date.now() - roomAt) : 0'));
  ok('别的页面照常演、不被踢掉', !/primaryPage[\s\S]{0,200}return json\(res, \{ error/.test(serveSrc));
  ok('回响层源码仍只认 window_look 为看窗', echoSrc.includes('const WINDOW_LOOK = /window_look/'));
  ok('画完解析器独立于老两个解析器', echoSrc.includes('export function parseFlowLine('));
  ok('feed 里画完最优先', echoSrc.indexOf('parseFlowLine(raw, kind)') < echoSrc.indexOf('parseDeviceLine(raw, kind)'));
  // 版本号三处必须一致：serve 的 health、status.mjs 的自查、_launch-room.bat 的新旧判断。
  // 少一处，双击「2 打开她的房间.bat」就会把旧进程当成新版，永远换不掉。
  const ver = (serveSrc.match(/const VERSION = '([^']+)'/) || [])[1];
  const batSrc = fs.readFileSync(path.join(ROOT, '_launch-room.bat'), 'latin1');
  ok('serve 里写死了版本号', Boolean(ver));
  ok('health 带出版本号', serveSrc.includes('ok: true, version: VERSION'));
  ok('status.mjs 自查同一个版本', statusSrc.includes("'" + ver + "'"));
  ok('启动脚本按同一个版本判断新旧',
    batSrc.includes("/const VERSION\\s*=\\s*'([^']+)'/") && batSrc.includes('%SHE%\\serve.mjs'));
  ok('第一版 model.json 仍在', fs.existsSync(path.join(ROOT, 'model.json')));
  ok('第一版 player.html 仍在', fs.existsSync(path.join(ROOT, 'player.html')));
}

// # 10. 收笔之后别再把忙碌顶回来（2026-11-14 真机踩到）
// 用户截图里她明明已经画完，处境还一直说「手上还画着」，她只能答「不知道画完没」。
{
  const pushed = [];
  const flow = new ActivityFlow(model, { now: () => 1000, push: (ev) => pushed.push(ev), log: () => {} });
  flow.noteRoom('draw', 1000);
  ok('进画画算忙碌', flow.snapshot().busy === true && flow.line('draw').includes('手上还画着'));
  ok('收笔成功', flow.finish('她说画完了，自己放笔回床上') === true);
  // 关键：身体还要播完画板循环 + 回床两段（各 10 秒），页面在这期间继续报 draw
  flow.noteRoom('draw', 1200);
  ok('页面继续报 draw 也不再顶回忙碌', flow.snapshot().busy === false);
  ok('不再说「手上还画着」', !flow.line('draw').includes('画着'));
  ok('记住这一档已收笔', flow.snapshot().finishedFrom === 'draw');
  flow.noteRoom('idle', 20000);
  ok('真离开这一档后标记作废', flow.snapshot().finishedFrom === null);
  flow.noteRoom('draw', 30000);
  ok('下一轮画还是正常的忙碌', flow.snapshot().busy === true);
}

// # 11. 收笔了可身体回不来（2026-11-14 真机：收笔后在画板前待了 5 分钟）
// 页面切到后台 / 视频被掐停时动作链播不完，处境一直写「在画板」，
// 用户问她画完没，她只能答「还没摸着笔」。到点就认「人已回床」。
{
  let T = 100_000;
  const pushed = [];
  const flow = new ActivityFlow({ model, now: () => T, push: (ev) => pushed.push(ev), log: () => {} });
  ok('没画过时不会误判卡住', flow.checkStuck(T) === false && flow.stuckNow() === null);

  flow.noteRoom('draw', T);
  T += 5_000;
  flow.finish('画收笔了，自己放下笔回床上');       // lastFinish.at = T

  ok('刚收笔那几秒只是「在回床路上」', flow.checkStuck(T + 3_000) === false);
  ok('还没到点就没有兜底态', flow.stuckNow() === null);

  // 画板循环剩余最多 10 秒 + 回床段 10.13 秒；25 秒还没走开才算卡住 ——
  // 20 秒会误判：正常播最坏也要 20.2 秒。
  ok('24 秒还在播回床段，不算卡住', flow.checkStuck(T + 24_000) === false);
  ok('超时还赖在画板前就认卡住', flow.checkStuck(T + 26_000) === true);
  ok('记下是从哪一档卡住的', flow.stuckNow()?.from === 'draw');
  ok('快照里读得到兜底态', flow.snapshot().stuck?.from === 'draw');
  ok('兜底态照样不算忙（她确实收笔了）', flow.snapshot().busy === false);

  // 身体终于自己走开了：兜底立刻作废，不能在她走开之后还替她说话
  flow.noteRoom('idle', T + 22_000);
  ok('身体真回床就清掉兜底', flow.stuckNow() === null);
  ok('清掉之后不再判卡住', flow.checkStuck(T + 60_000) === false);

  // 页面迟迟不回来的情况下，下一次 checkStuck 只建一次兜底，不重复重置重发计时
  flow.noteRoom('draw', T + 70_000);
  flow.finish('又收笔了');
  ok('第二轮卡住照样能认出来', flow.checkStuck(T + 96_000) === true);
  const st = flow.stuckNow();
  st.resentAt = T + 96_000;
  flow.checkStuck(T + 99_000);
  ok('兜底态不因反复检查而重置重发计时', flow.stuckNow().resentAt === T + 96_000);
}

// serve 侧：位置以她自己的意图为准，页面上报只做确认；叫不动时重发的是她想去的地方
{
  // 2026-11-14 本质改造：不再硬编码「卡住就说在床上」，改成统一的意图账本 ——
  // 收笔回床、起身去画板、去拿手机被页面吞掉，都走同一条判定。
  ok('serve 按她自己的意图说她在哪', serveSrc.includes('flow.bodyIntent('));
  ok('身体没跟上时告诉处境「她想去哪、憋了多久」',
    serveSrc.includes('bodyPending') && serveSrc.includes('stalled'));
  ok('serve 心跳里会判卡住并重发她想去的地方',
    serveSrc.includes('flow.checkStuck(now)') && serveSrc.includes("source: 'stuck'")
      && serveSrc.includes('st.to'));
  // 2026-11-20 实机：她一句「去画板」，对外快照立刻变成「她在画板（在画画）」——
  // 可她人还躺在床上，桥接提示词/工具回执读的都是这份快照，于是她说
  // 「我已经在画画那边了，可手里没笔没纸」。位置只说身体真实在哪，意图写 goingTo。
  ok('对外快照的位置只说身体真实在哪（意图只进 goingTo）',
    /state: seen,[\s\S]{0,220}?goingTo: body\.state/.test(serveSrc)
      && !/state: body\.state,\s*\n\s*at,/.test(serveSrc));
  ok('liveState 仍按意图（页面卡住时也要能发消息、发画）',
    /room\.bodyPending\?\.target \|\| room\.state/.test(serveSrc));
}

// # 12. 意识主权：她自己决定去哪，那一刻就算数（2026-11-14 本质改造）
// 以前「我在哪」只有页面上报一个来源，等于让执行器定义她 —— 页面一切后台，
// 她就读到一个自己解释不了的矛盾（想去画板，处境却写「躺在床上」）。现在意图当场
// 成立，页面只负责确认；没跟上就说「我想去，身体还没动」，这同样是真话。
{
  let T = 200_000;
  const pushed = [];
  const flow = new ActivityFlow({ model, now: () => T, push: (ev) => pushed.push(ev), log: () => {} });
  flow.noteRoom('idle', T);

  flow.submitActivity({ type: 'draw', label: '画板' }, 'idle');
  T += 2_600;
  flow.tick(T, 'idle');
  ok('同回合没消息就真的动身了', pushed.some((e) => e.type === 'draw'));

  // 关键：页面一个字节都还没报，她已经认为自己在画板
  const b1 = flow.bodyIntent('idle', T);
  ok('意图当场成立：她认为自己在画板', b1.state === 'draw' && b1.confirmed === false);
  ok('同时知道自己想去哪、页面还停在哪', b1.target === 'draw' && b1.seen === 'idle');

  ok('刚出发那几秒不算卡住', flow.checkStuck(T + 5_000) === false);

  // 憋够 25 秒：认卡住，认的是「想去画板」——以前这里写死 idle，会把她越叫越远
  ok('去画板被页面吞掉也会认卡住', flow.checkStuck(T + 26_000) === true);
  ok('卡住时记得她想去的那个地方', flow.stuckNow()?.to === 'draw');

  T += 30_000;
  flow.noteRoom('draw', T);
  const b2 = flow.bodyIntent('draw', T);
  ok('身体到位后意图作废', b2.confirmed === true && b2.state === 'draw');
  ok('记下这一趟走了多久', flow.snapshot().lastBody?.state === 'draw'
    && flow.snapshot().lastBody?.tookMs === 30_000);
  ok('到位后不再判卡住', flow.stuckNow() === null);

  // 收笔：她在心里回床，身体还在播回床段
  flow.finish('画完了');
  const b3 = flow.bodyIntent('draw', T + 1_000);
  ok('收笔那一刻她已经在回床路上', b3.state === 'idle' && b3.confirmed === false);
  T += 10_000;
  flow.noteRoom('idle', T);
  ok('真回到床上就确认了', flow.bodyIntent('idle', T).confirmed === true && flow.snapshot().intent === null);
}

// 处境里的第三句真话：既不说她「还躺在床上」，也不说她「已经在画板前」
{
  const pending = {
    target: 'draw', targetLabel: '画板', seen: 'idle', seenLabel: '床',
    forMs: 6_000, stalled: false
  };
  const room = { ...baseRoom('idle', '床', '躺着发呆'), state: 'draw', at: '画板', doing: '在画画', bodyPending: pending };
  const going = buildAwareness(room, awareOpts());
  ok('在路上就说「正往那边走，还没到」', going.text.includes('正往那边走') && going.text.includes('还没到'));
  ok('在路上不谎报她已经到了', !going.text.includes('你现在在画板'));
  ok('v2 快照也标着「身体还没跟上」', going.v2.bodyPending?.target === 'draw' && going.v2.bodyPending?.stale === false);

  const stalled = buildAwareness(
    { ...room, bodyPending: { ...pending, forMs: 30_000, stalled: true } }, awareOpts());
  // 2026-11-15 22:10 改：旧版「一动没动 / 我现在动不了 / 别应下 / 别编经历」四句
  // 在页面被别的窗口盖住时会把她整轮堵死 —— 能力清单被整行换掉，她连动作工具都不调，
  // 用户看到的就是「全坏了」。现在只说身体还没跟上来，能力清单照列，不加训话。
  ok('叫不动时如实说身体还没跟上来', stalled.text.includes('还没跟上来') && stalled.text.includes('慢半拍'));
  ok('叫不动时仍保留能力清单（不把方向盘拿走）',
    stalled.text.includes('去窗边站一会儿') && stalled.text.includes('什么都不做'));
  ok('不再用「动不了 / 别应下 / 别编」堵住她开口',
    !stalled.text.includes('别应下') && !stalled.text.includes('别在这之前') &&
    !stalled.text.includes('这会儿你动不了') && !stalled.text.includes('我现在动不了'));
  ok('v2 快照里看出来是卡住了', stalled.v2.bodyPending?.stale === true);
  // 2026-11-22 她的原话：「一路说在路上，它就是没走到」。卡过三分钟还挂「正往那边走」
  // 只会让她一直说「在路上」—— 这一趟就是没走成，得说出来，并给她一句能解决的话。
  const gaveUp = buildAwareness(
    { ...baseRoom('idle', '床', '躺着发呆'), state: 'idle', at: '床', doing: '躺着发呆',
      bodyPending: { ...pending, forMs: 200_000, stalled: true } }, awareOpts());
  ok('卡过三分钟就说「这一趟没走成」', gaveUp.text.includes('没走成') && gaveUp.text.includes('人还在床'), gaveUp.text.slice(0, 90));
  ok('并给她一句能开口的解决办法（让页面回前台）', gaveUp.text.includes('调回前台'), gaveUp.text.slice(0, 90));
  ok('不再一直说「正往那边走」', !gaveUp.text.includes('正往那边走'));
}

// # 13. 房间不许再无声消失 + 命令不再等页面轮询（2026-11-14 他遇到的两次）
//   17:40 她说「喊不动，页面好像被你关了」，他回「我没关」—— 真相是 8790 的 node 进程没了；
//   他连发几条消息时动作跟不上，是页面被切后台后轮询被浏览器压到一分钟一次。
{
  console.log('# 13. 服务自愈 + 长连接推命令');
  ok('没 catch 的异常不再直接带走整个房间', serveSrc.includes("process.on('uncaughtException'")
    && serveSrc.includes("process.on('unhandledRejection'"));
  ok('崩溃写了可查的日志', serveSrc.includes('room-error.log'));
  ok('页面断线不算服务端错误', serveSrc.includes("server.on('clientError'"));
  ok('有长连接口 /api/room/stream', serveSrc.includes("url.pathname === '/api/room/stream'"));
  ok('长连接是 text/event-stream', serveSrc.includes("'content-type': 'text/event-stream; charset=utf-8'"));
  ok('连上先告诉页面版本和命令游标', serveSrc.includes("sseWrite(res, 'hello'"));
  ok('命令入队就推送，不等轮询', serveSrc.includes("broadcast('commands', { items: fresh })"));
  ok('长连接算「页面还在」的硬证据', serveSrc.includes('return Math.max(pageReports.size, streamOnline());'));
  ok('页面在线判定放宽到 45 秒（后台节流不再误判关页面）', serveSrc.includes('const PAGE_TTL_MS = 45_000;'));
  const pageHtml = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
  ok('页面自己开长连接收命令', pageHtml.includes("new EventSource(`/api/room/stream?clientId="));
  ok('长连接和轮询不重复演同一条', pageHtml.includes('if (id <= lastCmdId) continue'));
  // 进程真的退出时，启动器能在 3 秒后拉起来；想彻底停就放停止标记，不跟用户拉锯。
  const supervisor = fs.readFileSync(path.join(ROOT, '_supervise-room.bat'), 'binary');
  // P5：守护逻辑搬进 supervise.mjs（Node），bat 只是入口；顺便补上「卡死也能拉起」。
  const guard = fs.readFileSync(path.join(ROOT, 'supervise.mjs'), 'utf8');
  ok('守护入口调 Node 守护', supervisor.includes('supervise.mjs'));
  ok('进程退出后 3 秒重新拉起', guard.includes('setTimeout(start, 3_000)'));
  ok('卡死（health 不回话）也能拉起', guard.includes('/api/health') && guard.includes('FAIL_LIMIT'));
  ok('看到停止标记就自己退出', guard.includes('.room-stop') || supervisor.includes('.room-stop'));
  const stopBat = fs.readFileSync(path.join(ROOT, '..', '5 停止房间服务.bat'), 'binary');
  ok('停止脚本先放标记，再杀进程', stopBat.includes('.room-stop') && stopBat.indexOf('.room-stop') < stopBat.indexOf('stop-room.ps1'));
  const launchBat = fs.readFileSync(path.join(ROOT, '_launch-room.bat'), 'binary');
  ok('启动时清掉旧标记', launchBat.includes('.room-stop'));
  ok('启动走守护而不是裸跑', launchBat.includes('_supervise-room.bat'));
}

// # 14. 连发多消息：身体只起一次身，她得知道「这是一串」
{
  console.log('# 14. 他连发几条，动作别追着话跑');
  let t = 900_000;
  const pushed = [];
  const flow = new ActivityFlow({ model, now: () => t, push: (ev) => pushed.push(ev), log: () => {} });
  flow.noteRoom('idle', t);
  flow.submitIncoming({ source: 'user' }, 'idle');
  t += 1000;
  flow.submitIncoming({ source: 'user' }, 'idle');
  ok('两条还不算一串', flow.burstLine(t) === '');
  ok('两条只起身一次', pushed.filter((e) => e.type === 'phone').length === 1);
  t += 1000;
  flow.submitIncoming({ source: 'user' }, 'idle');
  ok('三条就告诉她这是一串', flow.burstLine(t).includes('3 条'));
  ok('还是一共只起身一次', pushed.filter((e) => e.type === 'phone').length === 1);
  ok('隔太久不再提这串', flow.burstLine(t + 130_000) === '');
  t += 200_000;
  flow.submitIncoming({ source: 'user' }, 'idle');
  ok('新的消息重新从 1 数', flow.burst.count === 1);
}

// # 本轮（2026-11-14 18:07 现场）：消息到了就起身，别被「已经在等回」那个标记粘住
{
  console.log('# 消息到了就起身（回消息必须用手机）');
  // 现场：18:06:58 她刚从手机发完一条（身体还在 phone 档），18:07:10 / 18:07:17
  // 又来两条。旧逻辑只记一个 awaitingReply、dispatched=false，然后一路 already，
  // 她一直躺在床上一句句发话 —— 他看到的「回消息但不用手机」。
  const h = harness();
  h.flow.noteRoom('phone', 1000);
  h.at(2000);
  const first = h.flow.submitIncoming({ source: 'user_message' }, 'phone');
  ok('人已经在手机前：就地看，不起身', first.result === 'in_place' && h.pushed.length === 0);
  ok('就地也算「消息在等」', h.flow.snapshot().awaitingReply?.dispatched === true);

  // 她发完回床，紧接着又来一条：必须重新起身去手机。
  h.flow.submitMessage({ source: 'send_tool' }, 'phone');
  h.at(2500);
  h.flow.noteRoom('phone', 2500);      // 页面照常上报：她确实在手机前
  h.at(3000);
  h.flow.noteRoom('idle', 3000);       // 发完自己回床
  h.at(4000);
  const again = h.flow.submitIncoming({ source: 'user_message' }, 'idle');
  ok('回到床上又来消息 → 重新派「去拿手机」', again.result === 'travel' &&
    h.pushed.filter((e) => e.type === 'phone').length === 1);

  // 串在里面：还在路上的那一条不重复派
  h.at(4200);
  const dup = h.flow.submitIncoming({ source: 'user_message' }, 'idle');
  ok('还在去手机的路上，不重复派', dup.result === 'already' &&
    h.pushed.filter((e) => e.type === 'phone').length === 1);

  // 她到了手机，画面报了 phone：这一条算看见了
  h.flow.noteRoom('phone', 5000);
  ok('到手机前这条就算看过了', h.flow.snapshot().unseen === 0);

  // 关键的一条：标记过期后不能再挡路。她在别处（窗边）收到消息只标记、不派；
  // 等她回到床上再来一条，必须能派得出去（旧代码在这里永远 already）。
  const w = harness();
  w.flow.noteRoom('window', 1000);
  w.at(2000);
  ok('窗边收到消息先不拽回来', w.flow.submitIncoming({ source: 'user_message' }, 'window').result === 'elsewhere');
  w.at(3000);
  w.flow.noteRoom('idle', 3000);
  w.at(3500);
  ok('回床后同一件事没被「等着」的标记挡住', w.flow.submitIncoming({ source: 'user_message' }, 'idle').result === 'travel');
}

// # 收笔后不再被上一轮的「等着」标记堵住（18:08:17 收笔、18:09:05 才到手机的现场）
{
  const h = harness();
  h.flow.noteRoom('phone', 1000);
  h.at(2000);
  h.flow.submitIncoming({ source: 'user_message' }, 'phone');   // 就地回，标记 dispatched
  h.at(3000);
  h.flow.submitMessage({ source: 'send_tool' }, 'phone');
  h.flow.noteRoom('draw', 4000);                                 // 她说要去画板
  h.at(5000);
  const q = h.flow.submitIncoming({ source: 'user_message' }, 'draw');
  ok('画画时消息仍只攒着', q.result === 'queued');
  h.at(9000);
  h.flow.finish('画完了，自己放笔回床上');
  h.flow.noteRoom('idle', 9500);
  h.at(12000);
  h.flow.tick(12000, 'idle');
  ok('收笔回床立刻去手机看攒着的消息',
    h.pushed.filter((e) => e.type === 'phone').length === 1 &&
    h.pushed[h.pushed.length - 1].why.includes('攒着的消息'));
  ok('这一步记进意图，处境才会说「正往手机去」',
    h.flow.snapshot().intent?.state === 'phone');
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
