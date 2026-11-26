// 验收：天气只有一个来源 —— 她自己走到窗边亲眼看见。
// 覆盖 ① QQ 侧不再每轮塞天气 ② 房间处境写明「没走过去别说看过」
// ③ 她调 window_look / 自己说要去窗边才让身体动 ④ 页面与注入逐字一致。
// 全部虚拟时钟 / 临时文件，零网络、零真实素材改动。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildAwareness, EnergyMeter } from './awareness.mjs';
import { resolveIntent } from './intent.mjs';
import { parseCommand } from './commands.mjs';
import { BridgeEcho, parseEchoLine } from './bridge-echo.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const modelRaw = fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8');
const model = JSON.parse(modelRaw);
const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
const promptSrc = fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8');
const BRIDGE_DIR = bridgeDir();
const bridgePrompt = await import(pathToFileURL(path.join(BRIDGE_DIR, 'src/she-room-prompt.js')).href);
const bridgeSrc = fs.readFileSync(path.join(BRIDGE_DIR, 'src/bridge.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

console.log('# 1. 配置：回响层与天气词表');
{
  ok('model-v9.json 仍是合法 JSON', Boolean(model.capabilities && model.echo));
  ok('回响层默认开', model.echo.enabled === true);
  ok('window 别名认得「天气」', model.capabilities.aliases.window.includes('天气'));
  ok('window 别名认得「外面什么天」', model.capabilities.aliases.window.includes('外面什么天'));
  const winIntent = model.commands.intents.find(i => i.type === 'window');
  ok('页面兜底词表认得「什么天」', winIntent.any.includes('什么天'));
  const sent = ['外面什么天了呀', '今天天气怎么样', '外面冷不冷', '我想去窗边看看外面'];
  for (const s of sent) {
    ok(`意识说「${s}」→ window`, resolveIntent(s, { model, now: Date.now() }).action === 'window');
  }
  ok('页面兜底「外面什么天了呀」→ window', parseCommand('外面什么天了呀', model).type === 'window');
  ok('过去时不当意图', parseEchoLine(JSON.stringify({ role: 'assistant', at: 1, text: '刚去窗边看了，晴的' }), 'chat') === null);
}

console.log('# 2. 处境：没走到窗边就不能说自己看过');
const room = {
  ready: true, at: '床', atKey: 'bed', state: 'idle', doing: '躺着发呆',
  sinceMs: 120000, quietMs: 120000, lit: ['bed'], dark: ['desk'],
  spots: { bed: '床', desk: '书桌' }, light: '手机屏那一小块光',
  goingTo: null, goingToLabel: null, onTheWay: false, taskLabel: null
};
const baseOpts = { model, linked: true, energy: new EnergyMeter(90), now: new Date('2026-11-12T21:30:00+08:00').getTime() };
{
  const aware = buildAwareness(room, { ...baseOpts, weather: { city: '哈尔滨' }, senses: [] });
  const outside = aware.lines.find(l => l.tag === 'outside').text;
  ok('窗外仍写明得自己去看', outside.includes('得自己去看一眼'));
  ok('窗外写明没走过去别说看过', outside.includes('没走过去之前，别说自己看过了'));
  ok('没到窗边绝不写具体天气', !outside.includes('晴') && !outside.includes('℃'));
  const atWindow = buildAwareness({ ...room, at: '窗边', atKey: 'window', state: 'window' },
    { ...baseOpts, weather: { city: '哈尔滨', observation: '晴，气温 -1℃' }, senses: [] });
  ok('真站到窗边就写「眼里就是这副样子」', atWindow.text.includes('外面实际是晴，气温 -1℃') &&
     atWindow.text.includes('你正站在窗边，眼里就是这副样子'));
  // 2026-11-21 新增：躺在床上也拿得到城市实况（否则 v2 在线时她只能照背景图编天气），
  // 但措辞必须写清「不是你替自己看出来的」，不给她冒充看过的余地。
  const inBedLive = buildAwareness(room, {
    ...baseOpts,
    weather: { city: '哈尔滨', observation: '晴，气温 -9.6℃', live: { text: '晴，气温 -9.6℃', sawIt: false } },
    senses: []
  });
  const outsideLive = inBedLive.lines.find(l => l.tag === 'outside').text;
  ok('躺在床上也知道真实天气', outsideLive.includes('外面实际是晴，气温 -9.6℃'));
  ok('写明不是她替自己看出来的', outsideLive.includes('不是你替自己看出来的') && outsideLive.includes('没走过去'));
  ok('页面文案由 awareness.mjs 唯一生成', promptSrc.includes('没走过去之前，别说自己看过了'));
}

console.log('# 3. 桥接：v2 在线时不每轮塞天气');
{
  const aware = buildAwareness(room, { ...baseOpts, weather: { city: '哈尔滨' }, senses: [] });
  const data = { ...room, v2: aware.v2 };
  const cfg = { socialV2: { sheRoom: { v2: true, enabled: true, includeInPrompt: true, maxAgeMs: 15000 } } };
  bridgePrompt.setSheRoomSnapshotSource(() => ({ data, atMs: Date.now() }));
  const live = bridgePrompt.sheRoomState(cfg);
  ok('房间在线 → live', live.live === true && live.v2 === true);
  ok('人在床上 → 不在窗边', live.atWindow === false);
  const injected = bridgePrompt.formatRoomV2(data);
  ok('页面所见与注入逐字一致', injected.includes('【窗外】' + aware.lines.find(l => l.tag === 'outside').text));
  ok('注入里没有凭空天气', !injected.includes('此刻') && !injected.includes('气温'));

  bridgePrompt.setSheRoomSnapshotSource(() => ({ data, atMs: Date.now() - 60_000 }));
  ok('快照过期 → 不当在线', bridgePrompt.sheRoomState(cfg).live === false);
  bridgePrompt.setSheRoomSnapshotSource(() => ({ data: { ...data, state: 'window', at: '窗边', atKey: 'window' }, atMs: Date.now() }));
  ok('真在窗边 → atWindow', bridgePrompt.sheRoomState(cfg).atWindow === true);
  ok('v2 关着 → 不接管', bridgePrompt.sheRoomState({ socialV2: { sheRoom: { v2: false } } }).v2 === false);

  ok('bridge.js 引入 sheRoomState', bridgeSrc.includes('sheRoomLine, sheRoomState'));
  ok('withSlangContext 只在房间没接管时注入天气', bridgeSrc.includes('if (!(roomState.v2 && roomState.live))'));
  ok('旧天气刷新仍在（window_look 画窗要用）', bridgeSrc.includes('void ensureWindowWeather(cfg).catch(() => {})'));
}

console.log('# 4. 回响层：只翻译她自己说出来的愿望');
{
  const call = JSON.stringify({ type: 'call', time: '2026-11-12T13:24:14.584Z', tool: 'mcp__web-search-safe__window_look', args: '{}' });
  ok('她调 window_look → 想去窗边', parseEchoLine(call, 'tools')?.source === 'window_look');
  ok('工具回执不算意图', parseEchoLine(JSON.stringify({ type: 'result', tool: 'window_look' }), 'tools') === null);
  ok('别的工具不算意图', parseEchoLine(JSON.stringify({ type: 'call', tool: 'mcp__snowluma__qq_send_message' }), 'tools') === null);
  ok('她说「我去窗边看看」→ 意图', parseEchoLine(JSON.stringify({ role: 'assistant', at: 1, text: '我去窗边看看外面什么样' }), 'chat')?.source === 'she_said');
  ok('她说「刚去窗边看了」不补演', parseEchoLine(JSON.stringify({ role: 'assistant', at: 2, text: '刚去窗边看了，晴的' }), 'chat') === null);
  ok('用户问天气不驱动动作', parseEchoLine(JSON.stringify({ role: 'user', at: 3, text: '外面什么天了呀' }), 'chat') === null);
  ok('聊别的不会被认成看窗', parseEchoLine(JSON.stringify({ role: 'assistant', at: 4, text: '我想去吃点东西' }), 'chat') === null);
}

console.log('# 5. 回响层：增量读取 / 不重放历史 / 去重');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-echo-'));
  const tools = path.join(dir, 'tool-calls.jsonl');
  const chat = path.join(dir, 'chat-digest.jsonl');
  const hits = [];
  let clock = 100000;
  fs.writeFileSync(tools, JSON.stringify({ type: 'call', time: 'old', tool: 'window_look' }) + '\n');
  fs.writeFileSync(chat, JSON.stringify({ role: 'assistant', at: 1, text: '刚去窗边看了' }) + '\n');
  const echo = new BridgeEcho({
    toolLog: tools, chatLog: chat, pollMs: 1000, now: () => clock,
    onIntent: (text, source) => hits.push({ text, source })
  });
  echo.start();
  ok('启动时对齐游标，不重放历史', hits.length === 0);
  fs.appendFileSync(tools, JSON.stringify({ type: 'call', time: 'new-1', tool: 'mcp__web-search-safe__window_look' }) + '\n');
  echo.poll();
  ok('新工具调用落地一次', hits.length === 1 && hits[0].source === 'window_look');
  fs.appendFileSync(tools, JSON.stringify({ type: 'call', time: 'new-1', tool: 'mcp__web-search-safe__window_look' }) + '\n');
  echo.poll();
  ok('同一条日志不重复触发', hits.length === 1);
  fs.appendFileSync(chat, JSON.stringify({ role: 'assistant', at: 7, text: '我去窗边看看' }) + '\n');
  echo.poll();
  ok('她说要去窗边也落地', hits.length === 2 && hits[1].source === 'she_said');
  fs.appendFileSync(chat, JSON.stringify({ role: 'user', at: 8, text: '外面什么天了呀' }) + '\n');
  echo.poll();
  ok('用户问话不落地', hits.length === 2);
  fs.writeFileSync(chat, '');   // 模拟日志轮换
  fs.appendFileSync(chat, JSON.stringify({ role: 'assistant', at: 9, text: '我想去窗边看看外面' }) + '\n');
  echo.poll();
  ok('日志轮换后仍能读到新行', hits.length === 3);
  echo.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('# 6. serve：同一条落地路径 / 可观测');
{
  ok('serve 引入回响层', serveSrc.includes("from './bridge-echo.mjs'"));
  ok('/api/command 与回响层共用 landText', serveSrc.includes('function landText(') && serveSrc.includes('landText(text, source)'));
  ok('意识断开时身体不动', serveSrc.includes('if (!link.status().linked) return;'));
  ok('health 暴露回响状态', serveSrc.includes('echo: { enabled: echoConf.enabled !== false'));
  ok('命令 id 重启后不撞页面旧游标', serveSrc.includes('let inboxId = Date.now();'));
  ok('链路默认三段自动判定', model.link.mode === 'auto');
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
