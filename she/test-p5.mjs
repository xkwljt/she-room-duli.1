// P5 收尾契约锁：宿主准备 / 客户端纯净化 / 稳定性 / 自动生成清单。
// 都是静态源码契约 + 纯本地 IO（日志轮转用临时目录，不碰她真身的日记）。
import fs from 'node:fs';
import { projectRoot } from './paths.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendLine, rotateIfNeeded, LOG_DEFAULTS } from './log.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BAT_ROOT = projectRoot();
const read = (f, enc = 'utf8') => fs.readFileSync(path.join(ROOT, f), enc);
const serve = read('serve.mjs');
const page = read('player-v9.html');
const superSrc = read('supervise.mjs');
const term = read('terminal.mjs');
const logSrc = read('log.mjs');
const docs = read('gen-docs.mjs');
const runner = read('run-all-tests.mjs');
const list = fs.existsSync(path.join(ROOT, '接口清单.md')) ? read('接口清单.md') : '';
const bat = (name) => fs.readFileSync(path.join(BAT_ROOT, name), 'latin1');
const launchBat = read('_launch-room.bat', 'latin1');

let passed = 0;
let failed = 0;
function ok(name, cond) {
  if (cond) { passed += 1; console.log('  ok ' + name); }
  else { failed += 1; console.log('  FAIL ' + name); }
}
function section(name) { console.log('\n# ' + name); }

// ── 1. 版本：三处一致 ───────────────────────────────────────────────────
section('1. 版本与入口脚本');
const version = /const VERSION = '([^']+)'/.exec(serve)?.[1] || '';
// 版本号每次发版都变；写死一个数字等于「一升级就红一次」，红多了人就学会忽略它。
// 真正要守的是两条：不低于 P5 那条线，以及三处一致（下一条）。
const vnum = (v) => {
  const m = /^v(\d+)\.(\d+)/.exec(String(v));
  return m ? Number(m[1]) * 1000 + Number(m[2]) : -1;
};
ok('serve 版本不低于 v0.55', vnum(version) >= vnum('v0.55'));
ok('status.mjs 自查同一版本', read('status.mjs').includes(`'${version}'`));
// 启动脚本不再自己抄一份版本号，而是就地读 serve.mjs 的 VERSION 再比对：
// 升版本只需改 serve.mjs 一处，不会出现「脚本认旧版、永远换不掉」。
ok('启动脚本按同一版本判断新旧',
  launchBat.includes("/const VERSION\\s*=\\s*'([^']+)'/") && launchBat.includes('%SHE%\\serve.mjs'));
ok('接口清单里的版本也是这一版', list.includes(`| 代码版本 | ${version} |`));
ok('根目录有跑全套测试脚本', fs.existsSync(path.join(BAT_ROOT, '8 跑全套测试.bat')));
ok('根目录有可选无边框窗口脚本', fs.existsSync(path.join(BAT_ROOT, '9 无边框窗口(可选).bat')));
for (const name of ['8 跑全套测试.bat', '9 无边框窗口(可选).bat']) {
  const b = fs.readFileSync(path.join(BAT_ROOT, name));
  let decoded = true;
  try { new TextDecoder('gbk', { fatal: true }).decode(b); } catch { decoded = false; }
  ok(name + ' 是 GBK+CRLF', decoded && b.includes(Buffer.from('\r\n')) &&
    (b.toString('latin1').match(/\r\n/g) || []).length > 5);
}
// 事故复盘（2026-11-20）：上一轮把 _launch-room.bat 当 UTF-8 覆写，中文全变成 U+FFFD，
// cmd 按 936 逐行解析时被截断，双击启动直接报「不是内部或外部命令」。
// 编码不是「看着还行」就行，这里把每一个入口脚本都钉成 GBK + CRLF + 无替换字符。
function batHealthy(p) {
  const b = fs.readFileSync(p);
  if (b.includes(Buffer.from([0xef, 0xbf, 0xbd]))) return false;
  try { new TextDecoder('gbk', { fatal: true }).decode(b); } catch { return false; }
  const s = b.toString('latin1');
  const lf = (s.match(/\n/g) || []).length;
  const crlf = (s.match(/\r\n/g) || []).length;
  return lf > 0 && crlf === lf;
}
const allBats = [
  ...fs.readdirSync(BAT_ROOT).filter((n) => n.endsWith('.bat')).map((n) => path.join(BAT_ROOT, n)),
  ...fs.readdirSync(ROOT).filter((n) => n.endsWith('.bat')).map((n) => path.join(ROOT, n)),
];
const badBats = allBats.filter((p) => !batHealthy(p)).map((p) => path.basename(p));
ok('所有入口 bat 都是 GBK+CRLF、没有替换字符', allBats.length >= 10 && badBats.length === 0);
if (badBats.length) console.log('      坏的：' + badBats.join('、'));
ok('启动脚本能从 _env.bat 自己找回 node', launchBat.includes('call "%~dp0_env.bat"'));

// 2026-11-20：系统默认浏览器被改成夸克，`start "" URL` 全进了夸克（本地 h264 + SSE 长连接
// 在那个内核里不保证）。打开页面统一走 open-page.mjs，优先 Edge（Chromium，素材按它验过），
// 其次火狐 —— 这条锁住「别再退回默认浏览器」。
{
  const opener = fs.readFileSync(path.join(ROOT, 'open-page.mjs'), 'utf8');
  ok('打开页面走 open-page.mjs，不再用系统默认浏览器',
    launchBat.includes('open-page.mjs') && !/start "" "http/.test(launchBat));
  ok('open-page.mjs 优选 Edge、其次火狐',
    opener.includes("name: 'Edge'") && opener.includes("name: 'Firefox'")
    && opener.indexOf("name: 'Edge'") < opener.indexOf("name: 'Firefox'"));
  ok('两段以上都找不到才退回默认浏览器，且明确说出来',
    /退回系统默认浏览器/.test(opener));
}
ok('全套测试脚本指向 run-all-tests.mjs', bat('8 跑全套测试.bat').includes('run-all-tests.mjs'));
ok('无边框脚本带禁节流参数', bat('9 无边框窗口(可选).bat').includes('--disable-background-timer-throttling'));
ok('无边框脚本用独立配置目录', bat('9 无边框窗口(可选).bat').includes('--user-data-dir'));
ok('无边框脚本不装依赖（无 npm/npx）', !/npm |npx /i.test(bat('9 无边框窗口(可选).bat')));
ok('run-all-tests 排除 verify-p1 与 verify-timeline',
  runner.includes('/^test-.*\\.mjs$/') && !runner.includes("verify-p1.mjs'"));

// ── 2. 日志轮转：真的会轮、不丢行 ───────────────────────────────────────
section('2. 日志轮转');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'she-p5-log-'));
const logFile = path.join(tmp, 'room-journal.jsonl');
try {
  ok('默认阈值 512KB、留 3 份', LOG_DEFAULTS.maxBytes === 512 * 1024 && LOG_DEFAULTS.keep === 3);
  appendLine(logFile, '第一行\n', { maxBytes: 60, keep: 2 });
  appendLine(logFile, '第二行\n', { maxBytes: 60, keep: 2 });
  appendLine(logFile, '第三行很长很长很长很长很长很长很长很长很长很长\n', { maxBytes: 60, keep: 2 });
  ok('轮转后出现 .1', fs.existsSync(logFile + '.1'));
  ok('当前日志仍有最后一行', fs.readFileSync(logFile, 'utf8').includes('第三行'));
  ok('旧日志没丢', fs.readFileSync(logFile + '.1', 'utf8').includes('第一行'));
  for (let i = 0; i < 6; i += 1) appendLine(logFile, 'X'.repeat(50) + '\n', { maxBytes: 60, keep: 2 });
  ok('最多只留 keep 份备份', !fs.existsSync(logFile + '.3'));
  ok('轮转函数在无文件时返回 false', rotateIfNeeded(path.join(tmp, 'nope.log'), 'x', {}) === false);
  ok('写不进的路径不会抛异常', appendLine(path.join(tmp, 'no', 'deep', 'x.log'), 'x') === false);
  ok('日记走轮转', serve.includes('appendLine(JOURNAL_FILE'));
  ok('错误日志走轮转', serve.includes('appendLine(ERROR_LOG'));
  ok('末端默认写日记也走轮转', term.includes("deps.appendText || ((p, s) => appendLine(p, s))"));
  ok('守护日志走轮转', superSrc.includes('appendLine(LOG'));
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

// ── 3. 控制台网关：页面唯一写入口 ───────────────────────────────────────
section('3. 控制台网关 / 客户端纯净化');
ok('服务端有 /api/console 网关', serve.includes("url.pathname === '/api/console'"));
ok('网关按白名单校验', serve.includes('CONSOLE_CHANNELS.has(channel)'));
ok('未知频道返回 400', serve.includes("error: '未知的控制台频道' }, 400"));
ok('网关把请求改道到老接口', serve.includes('url.pathname = channel;'));
ok('readJson 认网关预解析的 body', serve.includes('req.__consoleBody !== undefined'));
ok('白名单含六个频道',
  ['/api/link', '/api/awareness', '/api/terminal', '/api/reading',
    '/api/reading/import', '/api/artwork/setting'].every(c => serve.includes(`'${c}'`)));
ok('白名单不含演出心跳 /api/room', !/CONSOLE_CHANNELS = new Set\(\[[\s\S]*?'\/api\/room'[\s\S]*?\]\);/.test(serve));
ok('页面有 postConsole 统一函数', page.includes('async function postConsole(channel, payload)'));
ok('页面只向 /api/console 发 POST', page.includes("fetch('/api/console'"));
const postCount = (page.match(/method:\s*'POST'/g) || []).length;
// 两处：人工操作走 /api/console，播放事实走 /api/room/telemetry（自动，不进控制台）。
ok('页面只剩两处 method POST（网关 + 自动遥测）', postCount === 2);
ok('两处 POST 分别指向网关与遥测口',
  page.includes("fetch('/api/console', {\n    method: 'POST'") &&
  page.includes("fetch('/api/room/telemetry', {\n      method: 'POST'"));
ok('页面仍保留发画频道字符串（老契约锁）', page.includes("'/api/artwork/setting'"));
ok('页面不再整包上报处境快照', !page.includes('JSON.stringify({ ...room.snapshot()'));
ok('页面改走遥测口', page.includes("fetch('/api/room/telemetry'"));
ok('遥测只带最小字段', page.includes('clientId: pageId') && page.includes('state: snap.state') &&
  page.includes('sinceMs: snap.sinceMs'));
ok('服务端有合成函数', serve.includes('function composeRoomSnapshot('));
ok('合成从 model-v9.json 推位置/灯光/记忆', serve.includes('conf.spots') && serve.includes('conf.memory'));
ok('合成标记来源为服务端', serve.includes("source: 'server'"));
ok('老 /api/room POST 仍兼容', serve.includes("url.pathname === '/api/room' || url.pathname === '/api/room/telemetry'"));
ok('服务端把权威处境单向推给页面', serve.includes("broadcast('room'"));
ok('页面只读 room 事件、不回写', page.includes("window.__she.serverRoom = JSON.parse(evt.data)"));
ok('页面不再写演出状态给服务端', !page.includes("body: JSON.stringify({ ...room.snapshot()"));
ok('第一版 player.html / model.json 仍在',
  fs.existsSync(path.join(ROOT, 'player.html')) && fs.existsSync(path.join(ROOT, 'model.json')));

// ── 4. 宿主准备：跨源 / SSE / 补偿 ──────────────────────────────────────
section('4. 宿主准备');
ok('JSON 响应带跨源头', serve.includes("'access-control-allow-origin': '*'"));
ok('跨源头抽成共用常量', serve.includes('const CORS = {') && serve.includes('...CORS'));
ok('SSE 响应头带跨源', /\/api\/room\/stream[\s\S]{0,400}\.\.\.CORS/.test(serve));
ok('静态资源带跨源', /function sendFile[\s\S]{0,700}\.\.\.CORS/.test(serve));
ok('预检放行 GET/POST/HEAD/OPTIONS', serve.includes("'GET, POST, HEAD, OPTIONS'"));
ok('控制台令牌只在服务端读', serve.includes("state', 'console-token") && !page.includes('console-token'));
ok('素材根目录可配置', serve.includes('SHE_CLIPS_DIR'));
ok('页面静态资源不写死主机', !/https?:\/\/127\.0\.0\.1|https?:\/\/localhost/.test(page));
ok('health 自报控制台频道', serve.includes('consoleChannels: [...CONSOLE_CHANNELS]'));
ok('health 自报遥测口', serve.includes("telemetry: '/api/room/telemetry'"));
ok('health 自报处境来源', serve.includes('roomSource:'));
ok('SSE 有 heartbeat 心跳', serve.includes("sseWrite(res, 'heartbeat'"));
ok('页面监听 heartbeat', page.includes("addEventListener('heartbeat'"));
ok('页面监听 room', page.includes("addEventListener('room'"));
ok('SSE 断线退避重连', page.includes('function reconnectStream') && page.includes('2 ** sseRetry'));
ok('心跳超时主动重连', page.includes('SSE_STALE_MS'));
// 2026-11-15 22:10：后台冻结也会触发 pagehide，主动关流会让后台页面彻底失去长连接。
ok('不主动关流（pagehide 会误伤后台页面）', !page.includes("addEventListener('pagehide', closeStream)"));
ok('回来时无条件补开长连接', page.includes("addEventListener('pageshow', () => { if (!stream) openStream(); })"));
ok('心跳顺带驱动遥测与取命令（网络事件不像定时器会被后台节流）',
  page.includes("addEventListener('heartbeat'") && page.includes('markSseAlive(); reportTelemetry(); pollCommands();'));
ok('onerror 不主动 close（交给 EventSource 自己重连）',
  page.includes("stream.onerror = () => {") && !page.includes("reconnectStream('连接报错')"));
ok('前台回来补拍遥测', page.includes('reportTelemetry();\n      pollCommands()'));
ok('rAF + setInterval 兜底仍在', page.includes('requestAnimationFrame(frame)') && page.includes('lastStepAt > 800'));
ok('挂钟补时仍在', page.includes('STALL_MS'));

// ── 5. 守护：卡死探测 + 人工开关 ────────────────────────────────────────
section('5. 守护与人工开关');
ok('守护用 Node spawn 托管 serve', superSrc.includes("spawn(process.execPath"));
ok('探测 /api/health', superSrc.includes('/api/health'));
ok('进程退出 3 秒拉起', superSrc.includes('setTimeout(start, 3_000)'));
ok('连续失败才动手', superSrc.includes('FAIL_LIMIT'));
ok('有冷却时间不反复拉扯', superSrc.includes('cooldownUntil'));
ok('人工开关 .room-no-auto-restart', superSrc.includes('.room-no-auto-restart') &&
  superSrc.includes('只记录不重启'));
ok('停止标记 .room-stop 仍有效', superSrc.includes('.room-stop'));
ok('守护入口 bat 调 supervise.mjs', read('_supervise-room.bat', 'latin1').includes('supervise.mjs'));
{ const bak = path.join(ROOT, '_supervise-room.bat.bak-p5-20261115');
  if (fs.existsSync(bak)) ok('旧守护 bat 有备份可回退', true);
  else console.log('  --  这一项依赖作者工作区里的文件，发布包不带，跳过'); }

// ── 6. 自动生成的接口清单 ───────────────────────────────────────────────
section('6. 文档生成式');
ok('生成器存在', fs.existsSync(path.join(ROOT, 'gen-docs.mjs')));
ok('生成器从源码抽路由', docs.includes("url\\.pathname === '(\\/api\\/[^']+)'"));
ok('生成器支持 --check', docs.includes("--check"));
ok('接口清单已生成', list.length > 1000);
ok('清单不许手改的声明', list.includes('不要手改'));
ok('清单列出遥测口', list.includes('/api/room/telemetry'));
ok('清单列出控制台网关', list.includes('/api/console'));
ok('清单列出 SSE 四类事件', ['hello', 'commands', 'heartbeat', 'room'].every(e => list.includes('`' + e + '`')));
ok('清单含换宿主接入顺序', list.includes('## 9. 换宿主'));
ok('清单含人工开关表', list.includes('## 6. 人工开关'));
ok('清单含第一版零改声明', list.includes('零改动'));

// ── 7. v0.32：后台别卡在半路 / 她说了要去就动 / 服务掉了看得见 ──────────
section('7. 后台节流与半路自愈（v0.32）');
const echoSrc = read('bridge-echo.mjs');
const actSrc = read('activity.mjs');
ok('SSE 心跳顺手推一帧演出', page.includes("'heartbeat'") &&
  /stream\.addEventListener\('heartbeat', \(\) => \{[^}]*step\(\)/.test(page));
ok('room / commands 事件也推帧', /stream\.addEventListener\('room'[\s\S]{0,220}step\(\)/.test(page) &&
  /stream\.addEventListener\('commands'[\s\S]{0,400}step\(\)/.test(page));
ok('回到前台补拍一帧', /const flush = \(\) => \{[\s\S]{0,120}step\(\)/.test(page));
ok('静音音频保活（后台不被节流）', page.includes('keepAliveCtx') &&
  page.includes('AudioContext') && page.includes('gain.gain.value = 0.00001'));
ok('保活不依赖用户手势才建', page.includes('keepAlive();') &&
  page.includes("'pointerdown'"));
ok('服务掉线时页面写明怎么重开', page.includes('paintConnection(false)') &&
  page.includes('2 打开她的房间.bat'));
ok('rAF / 兜底定时器 / 挂钟补时三层都还在', page.includes('requestAnimationFrame(frame)') &&
  page.includes('lastStepAt > 800') && page.includes('STALL_MS'));
ok('意图过期阈值默认 90 秒', actSrc.includes('intentTtlMs: 90000') &&
  actSrc.includes('intentTtlMs: positive(raw.intentTtlMs'));
ok('卡半路超时会自愈、不给她加话', actSrc.includes('意图过期，回到身体实际所在'));
ok('地点愿望在回响层最后兜底', echoSrc.includes('parseSpotLine(raw, kind)') &&
  echoSrc.includes("source: 'she_said_spot'"));

// 行为断言：真截图里的几句，和该排除的几句都不能搞反。
const { parseSpotLine } = await import('./bridge-echo.mjs');
const { ActivityFlow, activityConf } = await import('./activity.mjs');
const chatLine = (text, role = 'assistant', at = 1) => JSON.stringify({ at, role, text });
ok('「我试试挪到电脑前面去」→ 派动作', Boolean(parseSpotLine(chatLine('行，我试试挪到电脑前面去'))));
ok('「我去书架翻两页」→ 派动作', Boolean(parseSpotLine(chatLine('我去书架翻两页'))));
ok('「我去画板画一张」→ 派动作', Boolean(parseSpotLine(chatLine('我去画板画一张'))));
ok('「我起来走走看」没说去哪 → 不动', parseSpotLine(chatLine('醒了，我起来走走看')) === null);
ok('过去时「刚翻到1196字了」→ 不动', parseSpotLine(chatLine('顺手把书也带着，刚翻到1196字了')) === null);
ok('否定「我不去书架」→ 不动', parseSpotLine(chatLine('我不去书架')) === null);
ok('转述「我这边写的是正往手机那边走」→ 不动',
  parseSpotLine(chatLine('我这边写的是「正往手机那边走，还没到」')) === null);
ok('别人说的话不驱动动作', parseSpotLine(chatLine('你去书架拿书看', 'user')) === null);
ok('老边界没坏：设备句仍走设备分支', echoSrc.includes("OTHER_SPOT.test(flat)"));

ok('intentTtlMs 配置来源唯一', activityConf({}).intentTtlMs === 90000 &&
  activityConf({ activity: { intentTtlMs: 1234 } }).intentTtlMs === 1234);
let clock = 0;
const flow = new ActivityFlow({ now: () => clock, push: () => {} });
flow._setIntent('draw', 'test');
clock = 10_000;
flow.tick(clock, 'idle');
ok('不到 90 秒不撤她的念头', Boolean(flow.intent));
clock = 100_000;
flow.tick(clock, 'idle');
ok('90 秒身体没跟上就放下，不再永远说「正往那边走」', flow.intent === null && flow.stuck === null);

console.log(`\ntest-p5（P5 收尾）: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
