// 验收：发消息 / 分享这个能力只接在手机和电脑上（用户 2026-11-12 定案）。
// 覆盖 ① 设备判定与措辞只有一份 ② 她读到的处境写明「手边没设备就发不出」
// ③ 她真的发了消息 → 身体去拿手机 / 已在设备前就记第一人称 → 发完回床
// ④ 页面所见与桥接注入逐字一致，桥接侧零改动 ⑤ 不抢看窗回响、不重放历史。
// 全部虚拟时钟 / 纯函数 / 临时文件，零网络、零真实素材改动。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deviceStatus, deviceSense, deviceReturnPlan, deviceConf } from './device.mjs';
import { buildAwareness, EnergyMeter } from './awareness.mjs';
import { resolveIntent } from './intent.mjs';
import { parseCommand } from './commands.mjs';
import { BridgeEcho, parseEchoLine, parseDeviceLine } from './bridge-echo.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
const awarenessSrc = fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8');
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
  lit: ['bed'], dark: ['desk'], spots: { bed: '床', desk: '书桌', window: '窗边' },
  light: '手机屏那一小块光'
});
const awareOf = (state) => buildAwareness(baseRoom(state), {
  model, linked: true, energy: new EnergyMeter(72), weather: model.weather, now: Date.now()
});
const candoOf = (state) => awareOf(state).lines.find(l => l.tag === 'cando').text;

console.log('# 1. 配置：能力只挂在手机和电脑上');
{
  const d = model.device;
  ok('model 有 device 段', Boolean(d && d.sendSpots));
  ok('发消息位置就是 phone / desk', JSON.stringify(d.sendSpots) === '["phone","desk"]');
  ok('默认不硬拦 QQ 发送端点', d.strict === false);
  ok('说清了 strict 需要桥接配合', /桥接侧/.test(d.strictNote || ''));
  ok('发完默认会回床', d.returnEnabled === true && d.returnAfterMs > 0);
  ok('有等不到位的兜底', d.fallbackMs > d.returnAfterMs);
  ok('手机能力写明能发消息 / 分享', /发消息/.test(model.capabilities.items.find(i => i.id === 'phone').what) && /分享/.test(model.capabilities.items.find(i => i.id === 'phone').what));
  ok('电脑能力写明能发消息 / 分享', /发消息/.test(model.capabilities.items.find(i => i.id === 'desk').what) && /分享/.test(model.capabilities.items.find(i => i.id === 'desk').what));
  ok('plugins.message 仍挂在 phone', model.plugins.message.stateClip === 'phone');
  ok('phone 别名认「发消息」', model.capabilities.aliases.phone.includes('发消息'));
  ok('phone 别名认「分享给你」', model.capabilities.aliases.phone.includes('分享给你'));
  ok('desk 别名认「用电脑发」', model.capabilities.aliases.desk.includes('用电脑发'));
  ok('页面兜底词表认「分享」', model.commands.intents.find(i => i.type === 'phone').any.includes('分享'));
}

console.log('# 2. device.mjs：唯一判定与措辞');
{
  for (const s of ['idle', 'window', 'read', 'draw', 'sleep']) {
    const st = deviceStatus(s, model);
    ok(`${s}：手边没有能发消息的东西`, st.canSend === false && st.device === null);
  }
  ok('没设备时明说发不出消息', deviceStatus('window', model).line.includes('发不出消息'));
  ok('没设备时明说要先走过去', deviceStatus('window', model).line.includes('得先拿起手机或去电脑前'));
  ok('没设备时不许说发过了', deviceStatus('window', model).line.includes('别说自己发过了'));
  ok('手机在手：能发', deviceStatus('phone', model).canSend === true && deviceStatus('phone', model).device === 'phone');
  ok('电脑在前：能发', deviceStatus('desk', model).canSend === true && deviceStatus('desk', model).device === 'desk');
  ok('手机上写「手机就在手边」', deviceStatus('phone', model).line.includes('手机就在手边'));
  ok('电脑前写「电脑就在面前」', deviceStatus('desk', model).line.includes('电脑就在面前'));
  ok('措辞里没有能力 id / clip 名', !/phone|desk|\.mp4|goTo/.test(deviceStatus('phone', model).line));

  const onlyPhone = { device: { ...model.device, sendSpots: ['phone'] } };
  ok('sendSpots 可配：只留手机时 desk 不算', deviceStatus('desk', onlyPhone).canSend === false);
  ok('配置写漏就退回默认', deviceConf({}).returnAfterMs === 9000 && deviceConf({}).sendSpots.length === 2);
  ok('关掉自动回床就不排计划', deviceReturnPlan('phone', { device: { ...model.device, returnEnabled: false } }) === null);

  ok('手机感知是第一人称', deviceSense('phone', 1000)?.text.startsWith('我') === true);
  ok('电脑感知是第一人称', deviceSense('desk', 1000)?.text.startsWith('我') === true);
  ok('没设备不编造「我发过了」', deviceSense(null, 1000) === null && deviceSense('window', 1000) === null);

  const onDevice = deviceReturnPlan('phone', model, 1000);
  ok('已在设备前：发完就回床', onDevice.canSend && onDevice.target === 'idle' && onDevice.delayMs === model.device.returnAfterMs);
  const offDevice = deviceReturnPlan('window', model, 1000);
  ok('不在设备前：等身体到位再计时', offDevice.waitForDevice === true);
  ok('不在设备前：有兜底时间', offDevice.fallbackMs === model.device.fallbackMs);
}

console.log('# 3. 她读到的处境：与注入逐字一致、桥接零改动');
{
  // 2026-11-22：cando 可以有多条（每条单独过桥接 500 字闸门），
  // 但 tag 只有这四个 —— 白名单没被扩。
  ok('分段仍只用那四个 tag（cando 可多条，不新增 tag）',
    /^room,feeling,outside(,cando)+$/.test(awareOf('window').lines.map(l => l.tag).join(',')),
    awareOf('window').lines.map(l => l.tag).join(','));
  ok('v2 带 canSend', awareOf('window').v2.canSend === false && awareOf('phone').v2.canSend === true);
  ok('v2 带 device', awareOf('desk').v2.device === 'desk');
  // 2026-11-19 改口径：窗边 / 书架 / 画板不再是「说话不用等手机」——
  // 只有书桌的电脑能直接说；其余位置必须走回床边把手机拿起来。
  ok('窗边的处境写清「先走回床边拿手机」',
    candoOf('window').includes('走回床边') && candoOf('window').includes('手机'));
  ok('床上的处境写了要先拿手机', candoOf('idle').includes('手机还在床头') && candoOf('idle').includes('拿起来'));
  ok('手机在手的处境写了能发也能分享',
    candoOf('phone').includes('发得出话') && candoOf('phone').includes('分享给他'));
  ok('电脑在前的处境写了能发也能分享',
    candoOf('desk').includes('电脑前') && candoOf('desk').includes('分享给他'));
  ok('能力清单没有能力 id / 指令字眼', !/指令|goTo|handleEvent|\.mp4/.test(candoOf('window')));
  ok('cando 行没超过桥接 500 字上限', candoOf('window').length < 500);

  // 桥接 formatRoomV2 只做白名单拼装：这里喂的就是房间侧生成的同一份 lines。
  const aware = awareOf('window');
  const data = { ...baseRoom('window', '窗边', '在窗边'), v2: aware.v2 };
  const injected = bridgePrompt.formatRoomV2(data);
  const cando = aware.lines.find(l => l.tag === 'cando').text;
  ok('注入里真的有发消息的规矩', injected.includes('走回床边'));
  ok('页面所见与注入逐字一致', injected.includes('【你现在能做的事】' + cando));
  ok('没有另起一个【手边的东西】tag', !injected.includes('【手边的东西】'));
  ok('桥接白名单没被改（零重启）', !/device:\s*'手边的东西'/.test(bridgePromptSrc));
  ok('措辞由房间侧唯一生成',
    awarenessSrc.includes("from './device.mjs'") && awarenessSrc.includes("from './send-gate.mjs'")
    && !bridgePromptSrc.includes('说话不用等手机'));
}

console.log('# 4. 她自己说要分享 → 先走到设备前');
{
  const ctx = { model, now: Date.now(), energy: { level: 80 } };
  ok('「我想发消息给你」→ 拿手机', resolveIntent('我想发消息给你', ctx).action === 'phone');
  ok('「我去拿手机」→ 拿手机', resolveIntent('我去拿手机', ctx).action === 'phone');
  ok('「我想把刚看见的分享给你」→ 拿手机', resolveIntent('我想把刚看见的分享给你', ctx).action === 'phone');
  ok('「我去电脑前跟你说」→ 去电脑前', resolveIntent('我去电脑前跟你说', ctx).action === 'desk');
  ok('页面兜底「发消息」→ phone', parseCommand('发消息', model).type === 'phone');
  ok('看窗的说法没被抢走', resolveIntent('我去窗边看看外面', ctx).action === 'window');
}

console.log('# 5. 回响层：发送工具 → 设备事件，不抢看窗');
{
  const call = (tool, extra = {}) => JSON.stringify({ type: 'call', time: 't-1', tool, ...extra });
  ok('qq_send_message 调用 → 设备事件', parseDeviceLine(call('mcp__snowluma__qq_send_message'), 'tools')?.kind === 'message');
  ok('qq_reply 也算发消息', parseDeviceLine(call('mcp__snowluma__qq_reply'), 'tools')?.kind === 'message');
  ok('qq_send_private_message 也算', parseDeviceLine(call('mcp__snowluma__qq_send_private_message'), 'tools')?.kind === 'message');
  ok('工具回执不算（一次发送别算两遍）', parseDeviceLine(JSON.stringify({ type: 'result', tool: 'mcp__snowluma__qq_send_message' }), 'tools') === null);
  ok('wait_for_messages 不算发消息', parseDeviceLine(call('mcp__snowluma__qq_wait_for_messages'), 'tools') === null);
  ok('window_look 仍归看窗回响', parseDeviceLine(call('mcp__web-search-safe__window_look'), 'tools') === null && parseEchoLine(call('mcp__web-search-safe__window_look'), 'tools')?.source === 'window_look');
  ok('老契约：发送工具在 parseEchoLine 里仍不算意图', parseEchoLine(call('mcp__snowluma__qq_send_message'), 'tools') === null);
  ok('别的工具不算设备事件', parseDeviceLine(call('mcp__snowluma__qq_get_recent'), 'tools') === null);

  const chat = (text, role = 'assistant', at = 10) => JSON.stringify({ role, at, text });
  ok('她说「我去拿手机发给你」→ 设备愿望', parseDeviceLine(chat('我去拿手机发给你'), 'chat')?.kind === 'intent');
  ok('她说「我想分享给你」→ 设备愿望', parseDeviceLine(chat('我想分享给你'), 'chat')?.source === 'she_said_device');
  ok('去窗边顺带发消息：归看窗，不抢', parseDeviceLine(chat('我去窗边看看再发给你'), 'chat') === null && parseEchoLine(chat('我去窗边看看再发给你'), 'chat')?.source === 'she_said');
  ok('过去时「刚才发了消息」不补演', parseDeviceLine(chat('刚才发了消息给你'), 'chat') === null);
  ok('用户说的话不驱动动作', parseDeviceLine(chat('你发个消息给我', 'user'), 'chat') === null);
  ok('聊别的不会冒出设备愿望', parseDeviceLine(chat('我想去吃点东西'), 'chat') === null);
  ok('回响层源码仍只认 window_look 为看窗', echoSrc.includes("const WINDOW_LOOK = /window_look/"));
}

console.log('# 6. 回响层分流 / 去重 / 不重放历史');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-device-'));
  const tools = path.join(dir, 'tool-calls.jsonl');
  const chat = path.join(dir, 'chat-digest.jsonl');
  const devices = [], intents = [];
  let clock = 100000;
  fs.writeFileSync(tools, JSON.stringify({ type: 'call', time: 'old', tool: 'mcp__snowluma__qq_send_message' }) + '\n');
  fs.writeFileSync(chat, JSON.stringify({ role: 'assistant', at: 1, text: '我去拿手机发给你' }) + '\n');
  const echo = new BridgeEcho({
    toolLog: tools, chatLog: chat, pollMs: 1000, now: () => clock,
    onDevice: (hit) => devices.push(hit),
    onIntent: (text, source) => intents.push({ text, source })
  });
  echo.start();
  ok('启动时对齐游标，历史发送不重放', devices.length === 0 && intents.length === 0);
  fs.appendFileSync(tools, JSON.stringify({ type: 'call', time: 'new-1', tool: 'mcp__snowluma__qq_send_message' }) + '\n');
  echo.poll();
  ok('新的一条发送 → onDevice', devices.length === 1 && devices[0].source === 'send_tool');
  fs.appendFileSync(tools, JSON.stringify({ type: 'call', time: 'new-1', tool: 'mcp__snowluma__qq_send_message' }) + '\n');
  echo.poll();
  ok('同一条日志只触发一次', devices.length === 1);
  fs.appendFileSync(chat, JSON.stringify({ role: 'assistant', at: 7, text: '我想分享给你' }) + '\n');
  echo.poll();
  ok('她说要分享 → onIntent', intents.length === 1 && intents[0].source === 'she_said_device');
  fs.appendFileSync(tools, JSON.stringify({ type: 'call', time: 'new-2', tool: 'mcp__web-search-safe__window_look' }) + '\n');
  echo.poll();
  ok('看窗回响没被设备分流吃掉', intents.length === 2 && intents[1].source === 'window_look');
  echo.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('# 7. serve 接线：能力入口 / 身体同步 / 发完回床');
{
  ok('serve 引入 device.mjs 三件套', /import \{ deviceStatus, deviceSense, deviceReturnPlan \} from '\.\/device\.mjs'/.test(serveSrc));
  ok('有 /api/message 能力入口', serveSrc.includes("url.pathname === '/api/message'"));
  ok('有 /api/device 只读查询', serveSrc.includes("url.pathname === '/api/device'"));
  ok('8780 镜像放行 /api/device', serveSrc.includes("'/api/health', '/api/device'"));
  ok('health 暴露设备状态', serveSrc.includes('device: {') && serveSrc.includes('canSend: deviceStatus('));
  ok('回响层接了 onDevice', serveSrc.includes('onDevice: (hit) =>'));
  ok('意识断开时设备事件也不动', serveSrc.includes('onDevice: (hit) => {\n      if (!link.status().linked) return;'));
  ok('不在设备前：下发 message 去拿手机', serveSrc.includes("pushStructured('message', { source, why: '她发了消息，得先拿起手机' })"));
  ok('不在设备前：清空第一人称感知', serveSrc.includes('deviceSenses = [];'));
  ok('只有到位才写「我刚才…发了条消息」', serveSrc.includes('deviceSense(st.device'));
  ok('发完会推 idle 回床', serveSrc.includes("pushStructured('idle', { source: 'device', why: '发完消息，自己回床上发呆' })"));
  ok('等身体真的到位才开始回床计时', serveSrc.includes('if (deviceReturn.waitingForDevice && deviceStatus(roomSnapshot?.state, modelV9).canSend)'));
  ok('等不到到位也有兜底', serveSrc.includes("'等不到设备到位，兜底回床'"));
  // 2026-11-14：画的感知排在最近，设备感知与末端感知照旧并入。
  // 2026-11-15：recent 放宽到 4 条，画板只占第一条，读书/抖音的当下感知不再被挤掉。
  ok('第一人称感知并入处境',
    serveSrc.includes('...artwork.senses().slice(0, 1)') &&
    serveSrc.includes('...terminal.senses().slice(0, 2)') &&
    serveSrc.includes('...currentDeviceSenses()') &&
    serveSrc.includes('...artwork.senses().slice(1)') &&
    serveSrc.includes('flow.burstLine()'));
  ok('感知有时限，不变成事后日报', serveSrc.includes('deviceStatus(liveState(), modelV9).senseMaxAgeMs'));
  ok('不拦 QQ 发送端点（bridge.js 零改动）', !/SEND_TOOL_RE[\s\S]{0,400}canSend/.test(fs.readFileSync(path.join(BRIDGE_DIR, 'src/bridge.js'), 'utf8')));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
