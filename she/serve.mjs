import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinkMonitor } from './link.mjs';
import { buildAwareness, EnergyMeter, capabilityLines } from './awareness.mjs';
import { resolveIntent, toEvent } from './intent.mjs';
// 「我出门了 / 我回屋了」不是去哪儿，是换一具身体。单独一层判，别混进能力打分的词表里。
import { carrierIntent, carrierTodo } from './carrier-intent.mjs';
import { ReflectionClock, pickWakeKey } from './reflection.mjs';
import { shouldDreamwalk } from './dreamwalk.mjs';
import { TerminalFunctions, journalEntry, epubToText } from './terminal.mjs';
import { ArtworkStudio, shareIntent, artworkWanted } from './artwork.mjs';
import { BridgeEcho } from './bridge-echo.mjs';
import { deviceStatus, deviceSense, deviceReturnPlan } from './device.mjs';
import { ActivityFlow, finishIntent } from './activity.mjs';
import { Drive, driveConf } from './drive.mjs';
import { judgeDirective, consentConf } from './consent.mjs';
import { sendGateConf, judgeMessageGate } from './send-gate.mjs';
import { createPetLink, petLinkConf, pickAct, screenCornerOf } from './pet-link.mjs';
// 他戳她这件事：桌宠的点击服务端无痕，只能自己在系统层听鼠标（见 click-sense.mjs）。
import { createClickSense, createTouchLog, touchConf, touchReply } from './click-sense.mjs';
// 「往左挪两步 / 招手」在桌面上是另一套动作，别拿房间那套「去哪儿」的意图去解。
import { petIntent } from './pet-intent.mjs';
// 桌面上的自主动作：规则（pet-actions.json）在这边，怎么接上身体看下面那段注释。
import { createAutonomy, explainContext } from './pet-autonomy.mjs';
import { loadCatalog as loadPetActionCatalog } from './pet-actions.mjs';
// 「打个哈欠」这类没有 mode 的素材，靠这张索引认得出来；清单也从这里出。
import { loadClipIndex, matchClip, searchClips, catalogText, listText, groupLabel, roomCatalogText } from './pet-clips.mjs';
// B 档 / C 档（2026-11-21）：她真的去动他的窗口和桌面图标。判断（谁能碰）在那边，执行也差不多全在那边。
import * as deskOps from './desk-ops.mjs';
import { createScreenEye, screenEyeConf } from './screen-eye.mjs';
// 屋子实况：她要看「房间长什么样」时，从当前状态的片段里抽一帧给她（不是播放器截图）。
import { createRoomPhoto } from './room-photo.mjs';
// 那个「框」的料：QQ 双向原话（读桥接的 chat-digest）+ 她的碎碎念（读桌宠的 say）。
import { createChatFeed } from './chat-feed.mjs';
import { appendLine, LOG_DEFAULTS } from './log.mjs';
// 本机路径（桥接目录、素材根目录）统一在 paths.mjs 里解析，别在内核里写死谁的用户名。
import { resolveBridgeDir, resolveClipsRoot } from './paths.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SHE_PORT || 8780);
// 镜像口：qq-bridge 的 socialV2.sheRoom.url 写死指向 8780。为了不动那份配置，
// 在这里额外开一个**只读**小服务（只放行 GET /api/room 与 /api/health），
// 让桥接照旧取到第二版的处境快照。主口给浏览器/预览用，避开代理拦 8780 的老问题。
const MIRROR_PORT = Number(process.env.SHE_MIRROR_PORT || 0);
const PORT_TRIES = 8;
const BRIDGE = process.env.QQ_BRIDGE_URL || 'http://127.0.0.1:3100';
// 桥接的控制台只接受带令牌的请求（x-console-token 或 ?token=）。
// 令牌每次重启会重新生成，写在 <bridge>/state/console-token，所以这里按需读取，
// 读到 401 就丢掉缓存重读一次，避免把明文令牌硬编码进仓库。
const BRIDGE_DIR = resolveBridgeDir();

// ── v9：三段式素材的只读出口 ──────────────────────────────────────────
// 新素材不在 she/assets 里，而在桌面『镜头』目录。单独开 /clips/ 路由，
// 只放行 model-v9.json 登记过的文件（完整循环参考片连 HTTP 都拿不到），
// 并做 path 越界检查。以后换网络壁纸宿主，只改 SHE_CLIPS_DIR，不动内核。
const CLIPS_ROOT = resolveClipsRoot();
const clipAllow = new Set();
let linkConf = {};
let modelV9 = {};
try {
  const v9 = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
  modelV9 = v9;
  linkConf = v9.link || {};
  for (const c of Object.values(v9.clips || {})) {
    if (c?.src?.startsWith('clips/')) clipAllow.add(path.resolve(CLIPS_ROOT, c.src.slice(6)));
  }
  // 空房间底片不是演出片段（不进 clips、不进引擎），但同样得住在这个只读目录里，
  // 不放行就是 404 —— 页面那边只会「安静地没有背景」，很难看出是白名单的问题。
  const bg = v9.room?.background;
  if (bg?.src?.startsWith('clips/')) clipAllow.add(path.resolve(CLIPS_ROOT, bg.src.slice(6)));
} catch { /* 没有 v9 模型时退回纯目录限制，第一版照常跑 */ }

let tokenCache = { value: '', at: 0 };

// ---- 指令 / 房间 / 任务：给 DeepSeek harness 的三个口子 ----
// 指令：harness POST /api/command 把一句话丢进来，演出页轮询 /api/commands 取走。
//        也可以直接 POST 结构化 {type:'desk', task:'douyin'}，页面收到就照做。
const inbox = [];
// 服务重启后，页面内存里的 lastCmdId 还停在上一次的编号；若 id 从 0 重新数，
// 重启后的第一条命令会被 `since=旧游标` 过滤掉（实测：重启后第一条 idle 被吞）。
// 用启动时刻做起点，保证任何新命令都大于旧页面的游标；页面自己刷新时仍由
// cmdStarted 首次对齐不重放历史，两边都不吃亏。
let inboxId = Date.now();
// 房间：演出页每 2 秒 POST /api/room 上报她的位置，harness GET /api/room 就能问"她现在在哪"。
let roomSnapshot = null;
let roomAt = 0;
// 多个演出页同时开着时，各自的 /api/room 上报会交替覆盖同一份快照 —— 意识就会读到
// 「人在画板」和「人还躺床上」来回跳。这里只**观测并提示**，不擅自踢掉哪个页面；
// 谁该留着由用户决定。10 秒没上报就认为那个页面关了。
const pageReports = new Map();
// 2026-11-14：10 秒太紧了。浏览器把后台标签页的定时器压到 1 分钟一次，页面明明开着，
// 只是被他的微信/别的窗口盖住，10 秒就判「页面关了」，她就跟着说「我这边喊不动了，
// 页面好像被你关了」—— 他一句「我没关」就把话说死了。留 45 秒，并让 SSE 长连接
// 作为「页面还在」的硬证据（见下面的 streams）。
const PAGE_TTL_MS = 45_000;
// ── 页面长连接（SSE）：命令不再等它轮询 ────────────────────────────────
// 页面被切到后台时，浏览器把 300ms 的轮询压到几十秒一次：她想去画画，命令在队列里
// 干等；他连发三条消息，动作追不上话，看起来就是「动作和消息不匹配」。
// 这里开一条长连接，命令一入队就推过去（不受定时器节流影响），断线才算真的关了。
const streams = new Map();          // clientId -> res
const streamOnline = () => streams.size;
function sseWrite(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* 连接已经断了 */ }
}
function broadcast(event, data) {
  for (const [id, res] of streams) {
    if (res.destroyed) { streams.delete(id); continue; }
    sseWrite(res, event, data);
  }
}
// 命令队列的最后一次广播游标：所有入队路径（意图/设备/彩蛋/直接命令）都会往前走一格，
// 这里只负责把新那几条推给在线页面，不必在每个 push 点上各写一遍。
let broadcastId = inboxId;
// 代码版本：health 里带出去，`_launch-room.bat` 按它判断 8790 上跑的是不是磁盘上这一份。
// 光看「有没有 artwork 字段」已经不够了 —— v0.17 也有，双击 2 号脚本会被误判成新版而不重启。
// 改代码就改这里和 _launch-room.bat 里的同一个字符串（test-activity-flow 会校验两处一致）。
const VERSION = 'v0.61';
// P5 宿主契约：页面的人工操作只发 /api/console 这一个口子，服务端按频道分发到下面这些
// 老接口。白名单写的是真实接口路径，将来换壁纸宿主/桌面外壳时，新宿主只认这一个网关，
// 不用知道房间内部有几个开关接口。演出心跳 /api/room/telemetry 故意不在里面 ——
// 那是播放器自动上报的遥测，不是人工操作。
const CONSOLE_CHANNELS = new Set([
  '/api/link', '/api/awareness', '/api/terminal',
  '/api/reading', '/api/reading/import', '/api/artwork/setting'
]);
// 她的日记只写一条路。SHE_JOURNAL 是给隔离验证用的：测试别往真身的日记里写。
const JOURNAL_FILE = process.env.SHE_JOURNAL || path.join(ROOT, 'room-journal.jsonl');
// 多页面时以第一个上报的页面为「主播」：别的页面照常演、照常取命令，
// 只有主播的状态才写进处境快照，避免两份快照每 2 秒互相覆盖（人在画板 / 人躺床上来回跳）。
let primaryPage = null;
// 播放器自报的「看得见的事实」：前台 video 的 currentTime / readyState / 在播还是停着。
// 只存不算、不外传，只挂在 /api/health 的 player 上给自己排查用。
// 以前这些只能打在页面红框里，用户得先看见、再抄给人 —— 一轮排查就断在这儿。
let pageDiag = null;
const activePages = (now = Date.now()) => {
  for (const [id, at] of pageReports) if (now - at > PAGE_TTL_MS) pageReports.delete(id);
  // 长连接在 = 页面真的还在（哪怕它在后台没上报）。两个数取大的那个。
  return Math.max(pageReports.size, streamOnline());
};
// P1 观测层：一个人工总闸 + 一份本地生理量。关掉时 /api/room 不带 v2，
// 桥接的注入整段退回第一版行为，她不会读到任何编出来的处境。
let awarenessEnabled = true;
const energy = new EnergyMeter();
// 内驱力：房间里「她自己想干什么」的唯一来源（drive.mjs）。
// 小事（窗边站会儿 / 回床上 / 看手机）身体自己去；费神的事（画画 / 读书 / 刷抖音）
// 只在心里痒着，到点叫醒她一次、由她自己拍板 —— 规则不替她决定。
const drive = new Drive(modelV9, { now: () => Date.now() });
// 拒绝权（2026-11-16）：他要她做的事，她可以先掂量一下接不接。
// 以前这条线是单向的 —— 他一句「你画一张」，哪怕她刚躺下、刚画完、累得睁不开眼，
// 身体也照样起身。她连「不去」这个动作都没有，那不叫听话，叫没有意愿。
// 这里只留三样东西：近半小时被安排的次数、最近的拒绝、以及拒绝之后要不要说一句。
const askLog = [];            // 他被派活的时刻（30 分钟窗口，判「支使太密」）
const refusals = [];          // 最近的拒绝（连拒两次就放行一次，别把他关在门外）
let lastRefusal = null;
// 拒绝之后隔一会儿让她自己说一声：嘴上应了、身体没动，她自己也该有个交代。
// 不说的话，他那边看到的是「画面卡住了」，而不是「她不想动」。
const REFUSE_SPEAK = {
  enabled: true,
  delayMs: 90_000,          // 等他那轮对话先过去，再把这句话补上
  minGapMs: 40 * 60_000,
  dailyCap: 3
};
let refusalSpeak = null;
let lastRefusedSpeakAt = 0;
let refusedSpokenToday = 0;
let refusedSpeakDay = '';

// P2：意图落地 / 自省节拍 / 梦游彩蛋。状态都在 serve 侧，页面只负责取走事件。
let lastIntent = null;
let lastIntentAction = null;
let lastIntentAt = 0;
let lastDreamwalk = null;
let dreamwalkLastAt = 0;
let dreamwalkLastCheck = 0;
// 回响层：她自己调了 window_look / 自己说要去窗边 / 自己发了消息，才落到身体。
let lastEcho = null;
// 设备归属：发消息只挂在手机和电脑上。状态都在 serve 侧，页面只负责取走事件。
let lastDevice = null;
let deviceSenses = [];
const deviceReturn = { timer: null, fallback: null, waitingForDevice: false, at: 0, why: null };
// 他最后一次发消息是什么时候：对话热着就先别回床（发消息门控要求床上必须拿着手机）。
let lastIncomingAt = 0;
const echoConf = modelV9.echo || {};
const reflectionConf = modelV9.reflection || {};
// 任务：书桌上的事（刷抖音）会 POST /api/task。插件可以来拉队列，
//        或者配 PLUGIN_URL 由这里直接转发出去。
const taskLog = [];
let taskId = 0;
const PLUGIN_URL = process.env.PLUGIN_URL || '';

async function readJson(req) {
  // P5 控制台网关已经把 body 解析好挂在这儿；后续的老接口照常 readJson 一次即可，
  // 不用为每个开关接口各写一份分发代码。
  if (req.__consoleBody !== undefined) {
    const body = req.__consoleBody;
    delete req.__consoleBody;
    return body;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

function consoleToken(force = false) {
  if (process.env.QQ_BRIDGE_TOKEN) return process.env.QQ_BRIDGE_TOKEN;
  const now = Date.now();
  if (!force && tokenCache.value && now - tokenCache.at < 30_000) return tokenCache.value;
  let value = '';
  try {
    value = fs.readFileSync(path.join(BRIDGE_DIR, 'state', 'console-token'), 'utf8').trim();
  } catch {}
  tokenCache = { value, at: now };
  return value;
}

function askBridge() {
  const token = consoleToken();
  return fetch(`${BRIDGE}/api/presence`, {
    signal: AbortSignal.timeout(1500),
    headers: {
      accept: 'application/json',
      ...(token ? { 'x-console-token': token } : {})
    }
  });
}

// 意识链路：三段全通才醒。探测只在 serve 侧跑，页面只读结论。
const link = new LinkMonitor(linkConf, {
  probePresence: async () => {
    let response = await askBridge();
    if (response.status === 401) { consoleToken(true); response = await askBridge(); }
    if (!response.ok) return { ok: false, error: `桥接返回 ${response.status}` };
    return { ok: true, data: await response.json() };
  },
  probeStatus: async () => {
    // /api/status 带 x-agent-call 时只回精简对象（含 dshReady），
    // 不带 activity / 会话内容；纯只读，不发真思考、不烧 token。
    const token = consoleToken();
    const response = await fetch(`${BRIDGE}/api/status`, {
      signal: AbortSignal.timeout(1500),
      headers: {
        accept: 'application/json',
        'x-agent-call': 'room-link-probe',
        ...(token ? { 'x-console-token': token } : {})
      }
    });
    if (!response.ok) return { ok: false };
    return { ok: true, data: await response.json() };
  }
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.css': 'text/css; charset=utf-8'
};

// P5 宿主准备：JSON、SSE、静态 mp4/图片共用同一组跨源头。
// 以前只有 json() 有 CORS，换成别的宿主（file:// 页面 / 跨进程窗口 / 另一台设备）
// EventSource 和 <video src> 会直接被挡住。这里只是放行读取，令牌仍只在服务端代理，
// 页面永远拿不到 console-token。
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, x-console-token',
  'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS'
};

function json(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...CORS
  });
  res.end(body);
}

async function presence(res) {
  try {
    let response = await askBridge();
    if (response.status === 401) {
      // 桥接重启后令牌会变，重读一次再试，避免必须重启演出窗口。
      consoleToken(true);
      response = await askBridge();
    }
    if (!response.ok) throw new Error(`桥接返回 ${response.status}`);
    const data = await response.json();
    json(res, { ...data, online: true });
  } catch (error) {
    json(res, {
      online: false,
      state: 'idle',
      lastEvent: null,
      error: `无法连接 qq-bridge：${error?.message || error}`
    });
  }
}

function sendFile(req, res, file) {
  const stat = fs.statSync(file);
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  const headers = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...CORS          // P5：换宿主后 mp4 / PNG 也可能从别的源来取
  };

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      if (match[1]) start = Number(match[1]);
      if (match[2]) end = Number(match[2]);
      if (!match[1] && match[2]) start = Math.max(0, stat.size - Number(match[2]));
      start = Math.max(0, Math.min(start, stat.size - 1));
      end = Math.max(start, Math.min(end, stat.size - 1));
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${stat.size}`;
    }
  }
  headers['content-length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

// P3 末端功能：只产出「她亲眼看见 / 亲手做过」的第一人称感知与本地经历日志。
// postJson 统一带桥接控制台令牌（ComfyUI 不需要，多带一个头也无害）。
async function terminalPost(url, body, opt = {}) {
  const headers = { 'content-type': 'application/json' };
  const token = consoleToken();
  if (token) headers['x-console-token'] = token;
  const res = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(opt.timeoutMs) || 8000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
const terminal = new TerminalFunctions(modelV9, {
  root: ROOT,
  postJson: terminalPost,
  log: (line) => console.log(line)
});

// ── 她的画：真的出图 → 挂画板 → 走到手机/电脑前才发到 QQ ─────────────────
// 桥接零改动：用已经存在的 /api/socialV2/send-image（本机插件通道）+ 控制台令牌，
// 图片落在它已放行的 ~/.dsh 下。不给意识开「发任意本机文件」的能力。
const artwork = new ArtworkStudio(modelV9, {
  // 图落盘 + 循环动画播够 = 这一轮真的画完了。由活动流推 idle 放笔回床，
  // 不再靠 8 分钟兜底，也不让她一直读「手上还画着呢」。
  onFinished: (last, at) => {
    const ok = flow.finish('画收笔了，自己放下笔回床上');
    console.log(`[出画] 画好了，${ok ? '推回床' : '这会儿不在画画'}：「${last.title}」`);
  },
  journal: (kind, text, at) => {
    // 隔离验证实例可以另指一份日志，别把测试记录混进她真身的日记里
    // （上一轮就是这样：日志里出现「画了一张小图」，真身其实从没画过）。
    // P5：同一份日记按大小轮转，长期挂着不会无限长。
    appendLine(JOURNAL_FILE,
      journalEntry({ at, kind, state: roomSnapshot?.state || 'idle', text }) + '\n');
  },
  log: (line) => console.log(line),
  // 画册跨重启：图在盘上、账本也落盘。重启后手里攒着没发的画不会凭空消失。
  persist: true
});

// ── 桌宠那条线：她走出房间以后住到桌面上去 ────────────────────────────
// 桌宠是别人的进程（@linxin666/dsh-pet，跑在 Harness 自己的 web server 上，端口随机），
// 所以这层只做「找得到就指挥、找不到就装作没有」。房间是主体，桌面是投影 ——
// 它挂了不许影响她起床、说话、发消息任何一件事，所以这里一个 await 都不进主链路。
const petLink = createPetLink({ conf: petLinkConf(modelV9), log: (level, msg) => console.log(`[pet] ${msg}`) });

// ── 他戳她：桌面上那只手 ────────────────────────────────────────────────
//
// 2026-11-21 用户：「能不能让她在桌宠的时候也能感受到点击的交互？我记得这个桌宠有很多
// 点击的交互动作，甚至那个弹弹弹。」—— 桌宠自己会播「点击回应-害羞惊讶」那一组动画，
// 但那是插件的、不是她的：她（房间内核）对此一无所知，只能在下一轮聊天里假装知道。
//
// 为什么不能读服务端：点击是渲染进程里的本地播放，`/state` 没有计数、`/anim` 不被写，
// 只有「手里有占用锁时」才上报一次 force release（而我们默认不拿锁）。
// 所以这条路只能自己走：desk-click.ps1 挂低级鼠标钩子，这里判命中 + 分类 + 合并。
//
// 只在她真的出门（carrier=desk）时启动：钩子是系统级的，不该在她躺床上的时候也挂着。
const touchSettings = touchConf(modelV9);
const touches = createTouchLog(touchSettings);
// 她上一次因为被戳而开口的时刻 / 那句话：既做冷却，也用来避开「连着说同一句」。
let lastTouchSayAt = 0;
let lastTouchSayText = '';
const clickSense = createClickSense({
  conf: touchSettings,
  // 她此刻在哪：中心点比例（跟 /position 同一口径）+ 她的显示宽度。
  // 读不到就返回 null —— click-sense 会把这段时间的点击全部作废（宁可不认，不编）。
  readBox: async () => {
    if (!awayFromRoom()) return null;
    const pos = await petLink.readPosition().catch(() => null);
    if (!pos) return null;
    return { nx: pos.x, ny: pos.y, size: touchSettings.size };
  },
  onTouch: (ev) => {
    const item = touches.push(ev);
    if (!item) return;
    // 只广播「合并后的那一次」，不让页面上一次点击刷一行。
    broadcast('petTouch', { ...item, line: touches.line() });
    // 长按 / 拖 / 扔值得留一条控制台痕迹：这三样是她会主动提起的事
    // （「你把我拎起来了」），出错时说得出当时到底发生了什么。
    if (ev.kind !== 'tap') console.log(`[触感] ${ev.kind}：${ev.ms}ms / ${ev.draggedPx}px（合并后第 ${item.count} 次）`);
    // 嘴上回一句：单戳不说（桌宠自己已经在播点击回应），连戳够了/被按住/被拖走才开口。
    // 走的是聊天同一条气泡队列 —— 他说的话和她的话排队显示，不互相覆盖。
    const say = touchReply(item, touchSettings.react, {
      now: Date.now(),
      lastAt: lastTouchSayAt,
      lastText: lastTouchSayText
    });
    if (say) {
      lastTouchSayAt = Date.now();
      lastTouchSayText = say;
      queueBubble({ who: 'her', text: say, at: Date.now(), key: `touch:${item.at}:${say}` });
      console.log(`[触感] 她回了一句：${say}`);
    }
  },
  log: (level, msg) => console.log(`[触感] ${msg}`)
});

// ── 她自己在桌面上动一动 ──────────────────────────────────────────────
//
// 2026-11-21 用户：「请基于现有桌宠所有动作……整理一套动作语义与自主触发规则，
// 重点解决动作随机、含义不明的问题。」
//
// 那边（pet-actions.json + pet-actions.mjs）是规则，这边只是把它接上真身体：
// 每二十秒问一次「她现在有理由动吗」，有就演、演完记账，让她下一句话说得出口。
// 插件自己那套随机抽早被压成 idle:100 了（只让它播待机），所以桌面上的每一段动作
// 都出自这里 —— 「她为什么突然跳舞」永远有答案，答案就在 why 那行日志里。
//
// 三个不进主链路的保证：算出「不该动」什么都不做；演失败只记一条不重试；
// 她在屋里时整个停（房间那具身体归 drive.mjs，两套一起跑会互相拆台）。
// 语义表读不出来（文件被谁改坏了）就不启用：宁可桌面上一动不动，也不演错的。
let petActCatalog = null;
try {
  petActCatalog = loadPetActionCatalog();
} catch (error) {
  console.log('[自主] 语义表读不出来，桌面自主不启用：' + String(error?.message || error));
}
const petAutonomy = createAutonomy({
  catalog: petActCatalog,
  play: async (clip) => {
    const r = await petLink.act(clip, petActHoldMs());
    return r && r.ok ? { ok: true } : { ok: false, error: String(r?.error || 'play-failed') };
  },
  // 「想他」那一档安静够久会开口 —— 走聊天同一条气泡队列，不额外打扰。
  speak: (text) => queueBubble({ who: 'her', text, at: Date.now(), key: `self:${text}` }),
  conf: modelV9?.petLink?.autonomy && typeof modelV9.petLink.autonomy === 'object' ? modelV9.petLink.autonomy : {},
  log: (line) => console.log(line)
});
let petActTickAt = 0;

// 动作索引（2026-11-21）：「打个哈欠」「骑木马」这类没有 mode 的素材，靠它认得出来。
// 语义表已经读进来了就直接用，不再读第二遍文件。
let petClipIndex = null;
function petClips() {
  if (petClipIndex) return petClipIndex;
  try {
    petClipIndex = loadClipIndex(petActCatalog);
  } catch (error) {
    console.log('[动作] 索引建不起来：' + String(error?.message || error));
    petClipIndex = { entries: [], byClip: new Map(), spoken: [], groups: new Map() };
  }
  return petClipIndex;
}

/**
 * 「你会哪些动作」的答案。
 *
 * 不带 topic：分组摘要（十类，每类三四个代表 + 条数），控制在 500 字内 ——
 * 桥接的 V2 单行硬限是 500 字，超一个字整行被丢，她就又变回「看不见清单」。
 * 带 topic（「吃的都有哪些」）：那一类的逐条明细。
 */
/**
 * 「你会哪些动作」的答案 —— **按她此刻的身体分两套**。
 *
 * 2026-11-22 用户的原话：「她现在分不清方便面的动作，还有桌宠的动作，混了」。
 * 截图里她抽了五条桌面上的小动作在屋里一条条试，一条都没动 ——
 * 那 106 条是屏幕里那具身体的素材，屋里这具只做「去哪儿、做什么」。
 * 以前不管人在哪都念那 106 条，她就在房里照着点名，房间引擎一条都不认识，静默不动。
 */
function listAnswer(topic, at = carrier.at) {
  const idx = petClips();
  if (!idx.entries.length) {
    return '我这边一条动作都读不出来（语义表没加载上）—— 不是没有，是没接上。';
  }
  // 屋里：只报屋里真做得到的，并说清那些小动作在桌面上（要先出门）。
  if (at !== 'desk') {
    return roomCatalogText({ caps: capabilityLines(modelV9), total: idx.entries.length, topic: topic || '' });
  }
  if (!topic) return catalogText(idx);
  const items = searchClips(idx, topic, { limit: 30 });
  if (!items.length) {
    return `「${topic}」这一类我一条都想不起来。我会的总共 ${idx.entries.length} 条，说「你会哪些动作」我给你分个类。`;
  }
  return listText(items, { title: `「${topic}」这一类` });
}

/** 一段动作演多久：跟手动 `act` 同一个口径（片段全长，别把动作掐半截）。 */
function petActHoldMs() {
  const v = Number(modelV9?.petLink?.act?.holdMs);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

const PET_ACT_EVERY_MS = Math.max(5_000, Number(petAutonomy.conf?.tickMs) || 20_000);

/**
 * 把「此刻真实的世界」摊成动作规则要的那几个量。
 *
 * 只取这里真有的东西，没有的一律给 null —— 规则认不出 null 就当条件不成立，
 * 于是「他心情不好」这种我们根本量不到的事，不会变成她乱演的理由。
 */
function petActFacts(now = Date.now()) {
  let lastHimAt = 0;
  let thinking = false;
  try {
    const items = chatFeed.list(6);
    for (const it of items) {
      const at = Number(it.at);
      if (it.who === 'him' && Number.isFinite(at) && at > lastHimAt) lastHimAt = at;
    }
    const last = items[items.length - 1];
    // 他刚发完、她还没回：这一刻她正在想怎么答 —— 别在同一秒自己跑去荡秋千。
    thinking = Boolean(last && last.who === 'him' && now - Number(last.at) < 120_000);
  } catch { /* 聊天流还没起来：当没聊过 */ }
  const w = terminal.weatherLive(now);
  return {
    carrier: carrier.at,
    idleSec: lastHimAt ? Math.max(0, (now - lastHimAt) / 1000) : 3600,
    energy: energy.level,
    workStatus: thinking ? 'thinking' : null,
    weather: w && w.text ? w.text : null
  };
}

/**
 * 每二十秒问一次「她现在有理由动吗」。
 *
 * 这里只做「什么时候不该问」，该不该动由 pet-actions.mjs 那四道闸门决定。
 * 尤其注意 st.acting：她手上有动作时再起一段，两段会叠着演（看起来像抽筋）。
 */
async function petActTick(now) {
  if (!petActCatalog) return;
  if (carrier.at !== 'desk') return;                    // 屋里那具身体归 drive.mjs
  const st = petLink.status();
  if (!st.enabled) return;
  if (st.acting) return;
  // 正在走那段路上（他自己让她挪，或者她要去屏边）：走路是「位置 + 动画」两条腿一起动的，
  // 这时候插一段原地动作，看起来像走两步突然原地蹦一下。
  if (petWalk) return;
  if (st.snap && st.snap.visible === false) return;      // 被收起来了，演给谁看
  if (now - (lastCommandAt || 0) < 8000) return;         // 他刚下过指令，别抢
  if (now - petActTickAt < PET_ACT_EVERY_MS) return;
  petActTickAt = now;
  try {
    await petAutonomy.tick(petActFacts(now));
  } catch (error) {
    console.log('[自主] tick 异常：' + String(error?.message || error));
  }
}

// ── 她的眼睛：瞄一眼他的屏幕 ────────────────────────────────────────────
// 「截屏 + 数窗口 + 可选打标」都在 screen-eye.mjs 里，这里只管开一个口子。
// 只在她主动要看时抓，不常驻录屏；截不到 / 打标挂了都只是「没看清」，不拦任何事。
const eye = createScreenEye({
  conf: screenEyeConf(modelV9),
  root: ROOT,
  log: (level, msg) => console.log(`[eye] ${msg}`)
});

// ── 屋子的样子：她抬眼能看见的那一间 ──────────────────────────────────
// 抽帧而不是截屏：屏上有顶栏、控制台、画卡片，她会把 UI 上的字当成屋里的东西。
// 片段里的那一帧才是「她躺在床上的这间屋」—— 同一个机位、那一小块亮着的灯也在。
const roomPhoto = createRoomPhoto({
  model: modelV9,
  clipsRoot: CLIPS_ROOT,
  log: (msg) => console.log(`[屋子] ${msg}`)
});

// 眼睛常开（只在出门在外时）：她人在他桌面上，屏幕就在眼前 —— 这时候「看不见」
// 才是假的。处境里那句「你刚才瞄了一眼他的屏幕」得一直是新的，否则过了十分钟
// 就变成一句陈年旧话，她会拿十分钟前的窗口当现在。
// 房间里（床上/书桌）不开：那会儿她根本看不到他的屏幕，替她看等于替她编。
let eyeTimer = 0;
function syncEyeWatch(now = Date.now()) {
  const want = eye.conf.enabled && modelV9?.eye?.whileOut !== false && carrier.at === 'desk';
  if (want && !eyeTimer) {
    const everyMs = Math.max(30_000, Number(modelV9?.eye?.everyMs) || 180_000);
    eyeTimer = setInterval(() => {
      if (carrier.at !== 'desk') return;
      // 失败（限流 / 截不到）不吵：下一拍再来。
      eye.look().catch(() => {});
    }, everyMs);
    // 刚出门先看一眼，别让她头三分钟只能凭猜。
    eye.look().catch(() => {});
    console.log(`[eye] 她出门了，眼睛开着（每 ${Math.round(everyMs / 1000)} 秒瞄一眼）`);
  } else if (!want && eyeTimer) {
    clearInterval(eyeTimer);
    eyeTimer = 0;
    console.log('[eye] 回房间了，眼睛收起来');
  }
  void now;
}

/**
 * 她在桌面上时「抬眼看见的东西」：他的整块屏幕 + 她自己在哪个角。
 *
 * 为什么不能沿用房间那张：房间帧是从她的片段里抽的 —— 她站在他屏幕上，抽出来的却是
 * 自己躺过的床。2026-11-21 她的原话是「我人在你桌面上，它给我的画面还是屋里那张床，
 * 没跟着换」。出门在外时「抬眼」只能是屏幕截图。
 *
 * 用 ffmpeg 抓的那张（eye.mjs 已经做过缩放和质量，几十 KB），读文件转 base64 直接进她
 * 的视觉上下文。抓不到就 ok:false —— 不拿旧图充数，也不让她以为看见了。
 */
async function deskPhoto() {
  const where = petLink.status().where || null;
  const pos = where ? `我现在在你屏幕的${where}` : '我现在就在你屏幕上';
  const shot = await eye.shot().catch((error) => ({ ok: false, error: String(error?.message || error) }));
  if (!shot?.ok || !shot.path) {
    return {
      ok: false,
      state: 'desk',
      error: shot?.error || 'shot-failed',
      text: `${pos}，可这一眼没看成（抓屏失败）—— 别当成我看见了。`
    };
  }
  let buf;
  try {
    buf = fs.readFileSync(shot.path);
  } catch (error) {
    return { ok: false, state: 'desk', error: 'read-failed', text: `${pos}，图抓下来却读不出来（${String(error?.message || error)}）。` };
  }
  if (!buf || buf.length < 1024) {
    return { ok: false, state: 'desk', error: 'shot-empty', text: `${pos}，可这张图是空的 —— 别当成我看见了。` };
  }
  // eye.last().line 是给页面/接口看的那句（「他屏幕上开着…」）。从她嘴里说出来要换成
  // 「眼前开着…」—— 她第一人称说话，不能一半「我」一半「他」，也不能接 eye.sense()
  // 那句「你刚才瞄了一眼」的第二人称整句（拼上去就成了「我抬眼看了看，你刚才…」）。
  const seen = String(eye.last()?.line || '')
    .replace(/^他屏幕上开着\s*/, '眼前开着')
    .replace(/^他屏幕上的窗口/, '眼前的窗口')
    .replace(/^他屏幕上/, '眼前');
  const ext = path.extname(String(shot.path)).toLowerCase();
  return {
    ok: true,
    base64: buf.toString('base64'),
    mime: ext === '.png' ? 'image/png' : 'image/jpeg',
    bytes: buf.length,
    state: 'desk',
    clip: null,
    at: shot.at,
    text: `我抬眼看了看，${pos}。${seen || '眼前就是你这块桌面。'}`
  };
}

/** 从配置里挑一个动作池；池子名写错就返回空池（这次不做，别乱挑）。 */
function actPool(name) {
  const pools = modelV9?.petLink?.act?.pools;
  if (!pools || typeof pools !== 'object') return [];
  if (Array.isArray(name)) return name;
  return Array.isArray(pools[String(name ?? '')]) ? pools[String(name ?? '')] : [];
}

// ── 载体：她这个人此刻在哪一具身体里 ──────────────────────────────────
// 房间是本体，桌面是出口。她说「我出去一下」= 意识接到桌面那只身上：
// 房间压黑、桌宠在桌面上接着动；「我回来了」= 房间亮起。
// 桌宠本身一直挂着（常驻），切换的是意识，不是窗口 —— 所以这里不 hide。
let carrier = { at: 'room', since: Date.now(), note: '', settle: 'idle' };
// 上一次「从桌上回屋」的时刻（0 = 从没出过门）。
//
// 为什么要单独记：页面在整个出门期间还在照常报「床上发呆」——它不知道那具身体是空的。
// 她一回来，快照里的 sinceMs 还带着出门前那段时间，于是她说「我在床上躺了两分钟」，
// 可她明明刚从他屏幕上回来（2026-11-21 她自己报的第三件事）。
// 回屋之后的「在这儿待了多久」只能从回屋那一刻算。
let roomBackAt = 0;
const CARRIER_SPOTS = new Set(['room', 'desk']);
function carrierView() {
  return {
    at: carrier.at,
    since: carrier.since,
    heldMs: Date.now() - carrier.since,
    note: carrier.note,
    // 回屋那一段该落成什么：sleep=躺回去睡（用躺下那版镜头），idle=坐回床上发呆。
    // 页面靠这个选 come_back 还是 come_back_sleep，服务端不替它猜。
    settle: carrier.at === 'room' ? (carrier.settle || 'idle') : null
  };
}

/**
 * 换身体：房间 ⇄ 他屏幕上的桌宠。
 *
 * 2026-11-19 从 /api/carrier 里抽出来，因为现在有两条路会走到这儿：
 *   · 他（或工具）直接 POST /api/carrier；
 *   · **她自己说**「我出门了 / 我回屋了」—— landText 认出那句话就调这里。
 * 两条路必须是同一份逻辑（叫桌宠、压黑页面、开关眼睛、清房间排着的动作），
 * 不然迟早出现「她嘴上说回屋了，桌宠还亮着」。
 *
 * @param {'room'|'desk'} to
 * @param {object} [opts] { note, settle, why }
 * @returns {Promise<object>} { ok, changed, ...carrierView(), before, pet }
 */
async function switchCarrier(to, opts = {}) {
  const before = carrier.at;
  const settle = to === 'room'
    ? (opts.settle === 'sleep' ? 'sleep' : 'idle')
    : 'idle';
  if (before === to) {
    // 已经在目标身体里：只更新一下落点（比如她本来就在屋里，说了句「回去睡」）。
    if (to === 'room' && settle !== carrier.settle) {
      carrier = { ...carrier, settle };
      broadcast('carrier', carrierView());
    }
    return { ok: true, changed: false, before, ...carrierView(), pet: null };
  }
  carrier = {
    at: to,
    since: Date.now(),
    note: String(opts.note ?? '').slice(0, 120),
    settle
  };
  if (to === 'room' && before === 'desk') roomBackAt = carrier.since;
  // 出门那一刻就把房间这侧排着的东西作废：走了一半的回床计时、
  // 「等不到设备到位」的兜底，都是按「她还在房间里」算的，
  // 留着只会在压黑的页面上跳一下，或者等她回来时补一段没人做的动作。
  if (to === 'desk') {
    clearDeviceTimers();
    deviceReturn.waitingForDevice = false;
  }
  // 出门 -> 把她叫到桌面上（幂等）；回来 -> 桌面那只收起来，别在屏幕上杵着。
  // hideOnReturn=false 时不动它：桌宠常驻是它自己的事，跟她的意识无关。
  const hideBack = modelV9?.petLink?.hideOnReturn !== false;
  const pet = to === 'desk'
    ? await petLink.show(true).catch(() => ({ ok: false, error: 'pet-unreachable' }))
    : (hideBack
      ? await petLink.hide().catch(() => ({ ok: false, error: 'pet-unreachable' }))
      : await petLink.state().catch(() => ({ ok: false, error: 'pet-unreachable' })));
  broadcast('carrier', carrierView());
  // 出门 / 回屋顺手开关她的眼睛（只在桌面上看得到他的屏幕）。
  syncEyeWatch();
  // 出门 / 回屋顺手开关「触感」：只有她在桌面上时，鼠标点她这件事才有意义。
  // 启动失败（powershell 起不来 / 钩子装不上）不拦 carrier —— 少知道一件事，
  // 不能因此让她出不了门。
  if (to === 'desk' && pet?.ok !== false) {
    const r = clickSense.start();
    if (r && r.ok === false && r.error !== 'disabled') console.log(`[触感] 没起来：${r.error}`);
    void clickSense.refresh();
  } else {
    clickSense.stop();
  }
  // 回屋就直接躺下睡的那一次，要按「她自己睡的这一觉」记账：
  // 不然页面已经报了 sleep，selfSleep 却是空的，sleepTick 不会叫她，
  // 她会一直睡到断链为止（用户会看到「回来了就再也没动过」）。
  if (to === 'room' && settle === 'sleep') {
    selfSleep = { at: Date.now(), why: opts.why || '回屋就躺下了' };
    console.log('[睡眠] 她回屋直接睡了（这一觉按自己睡记账，睡够会自己醒）');
  }
  console.log(`[载体] ${before} → ${to}${settle !== 'idle' ? '（回来就睡）' : ''}${opts.why ? ' ← ' + opts.why : ''}`);
  return { ok: true, changed: true, before, ...carrierView(), pet };
}

/**
 * 她的意识现在不在这具房间身体里（出门了，在他桌面上那个小身体里）。
 *
 * 2026-11-19 用户指出的两处「不干净」，根子是同一件事：房间这侧仍当她还躺床上。
 *   · 内驱力按「闲着」一路攒，攒够了推一条「去书架」—— 页面压黑看不见，
 *     但命令真的排了、真的播了，回来时凭空多出一段不是她做的事；
 *   · 发消息前那道闸门还按「路上禁发 / 床上必须把手机举到脸前」判 ——
 *     桥接问一次就要白等 12 秒才超时放行。
 * 出门之后房间只是留着一盏灯，这具身体是空的：凡是要推「房间里那个她」去动的
 * 节拍（内驱力 / 回消息拿手机 / 卡住重叫 / 发完回床 / 睡醒爬起）全部停。
 */
function awayFromRoom() {
  return carrier.at !== 'room';
}

/** 发给谁：优先模型里写死 → 桥接当前唯一的私聊会话 → config.ownerQQ。都不行就不发。 */
function artworkShareKey() {  const configured = String(modelV9?.artwork?.share?.key || '').trim();
  if (configured) return configured;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(BRIDGE_DIR, 'state', 'sessions.json'), 'utf8'));
    const keys = Object.keys(s?.sessions || {}).filter((k) => /^private:\d+$/.test(k));
    if (keys.length === 1) return keys[0];
  } catch {}
  try {
    const c = JSON.parse(fs.readFileSync(path.join(BRIDGE_DIR, 'config.json'), 'utf8'));
    if (c?.ownerQQ) return 'private:' + String(c.ownerQQ).trim();
  } catch {}
  return '';
}

let shareInFlight = false;
let shareBurst = 0;            // 这一次「要给他看画」已经连发了几张（防止一次刷屏）
let lastArtworkShare = null;

// 发画这条线单独落一份盘。
//
// 为什么单列：2026-11-21 用户截图里她说「演出页说发出去了，可 QQ 这边我没看见那条」，
// 而守护进程用 stdio:'inherit' 起 serve，console 输出只在那个黑窗口里 —— 窗口一关、
// 或者进程被重启，这一整条链上到底走到哪一步就全没了，只能靠猜。
// 现在发画的每一步（要发给谁、哪个文件、HTTP 几、耗时多久、核对结果）都留在这份文件里。
const SHARE_LOG = path.join(ROOT, 'artwork-share.log');
function shareLog(line) {
  console.log('[发画] ' + line);
  try { appendLine(SHARE_LOG, `${new Date().toISOString()} ${line}\n`, { maxBytes: 512 * 1024, keep: 2 }); } catch {}
}

async function pushArtworkToQQ() {
  // 先画先发：手里攒着三张就一张张发，不是永远只发最新那张。
  const next = artwork.nextToSend();
  if (!next?.name) return { ok: false, error: '画板上没有还没发出去的画' };
  const key = artworkShareKey();
  if (!key) return { ok: false, error: '找不到要发给谁的会话' };
  const token = consoleToken();
  if (!token) return { ok: false, error: '读不到桥接控制台令牌' };
  const file = artwork.filePath(next.name);
  if (!file) return { ok: false, error: '画不在本机画夹里' };
  // 先上锁：桥接发图要排在 sendChain 里（每条还 sleep 0.8–2s），回执可能十几秒才回来。
  // 这期间她再发一句话，pendingList 里这张仍然「没发出去」—— 不上锁就会重发同一张。
  artwork.markSending(next);
  const t0 = Date.now();
  shareLog(`开始发 ${next.name}（${next.title}）→ ${key}，超时 ${Number(modelV9?.artwork?.share?.timeoutMs) || 20_000}ms`);
  let res;
  try {
    res = await fetch(`${BRIDGE}/api/socialV2/send-image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': token },
      body: JSON.stringify({ key, path: file }),
      // 2026-11-20：8 秒太短。断的只是我们这头，桥接照样把图发出去了 —— 一张画因此连发 3 次。
      signal: AbortSignal.timeout(Number(modelV9?.artwork?.share?.timeoutMs) || 20_000)
    });
  } catch (error) {
    artwork.clearSending();
    shareLog(`请求失败（${Date.now() - t0}ms）：${String(error?.message || error)}`);
    // 超时≠没发出去，但也**不等于发出去了**。以前这里直接按「已发出」记账，
    // 结果就是用户截图里那句「演出页说发出去了，可 QQ 这边我没看见那条」。
    // 现在必须先拿到证据：去桥接的最近消息里核对到这张图，才算发出去。
    if (isTimeoutError(error)) {
      const proof = await verifyArtworkAfterWait(key, next.name);
      if (proof?.landed) {
        artwork.markLanded(Date.now(), next);
        lastArtworkShare = { at: Date.now(), key, name: next.name, messageId: proof.messageId || null };
        const left = artwork.pendingCount();
        shareLog(`回执超时，但核对到确实发出去了：${next.name}` + (left ? `，手里还剩 ${left} 张` : ''));
        return { ok: true, landed: true, verified: true, key, name: next.name, messageId: proof.messageId || null, left, title: next.title };
      }
      // 核对不到 = 真的没到。画留在手里（不置 shared），她可以再按一次；
      // 绝不能说成「发出去了」—— 那是替他确认收没收到，是最不该编的一句。
      artwork.markUncertain(Date.now(), next);
      const left = artwork.pendingCount();
      shareLog(`回执超时，QQ 最近消息里也没有这张 —— 按「没发出去」处理：${next.name}（核对结果 ${proof ? '没找到' : '核对本身没做成'}）`);
      return {
        ok: false, landed: false, uncertain: true, key, name: next.name, left, title: next.title,
        why: '按了发送，那头一直没回话，我在 QQ 最近的消息里也没找到这张'
      };
    }
    throw error;
  }
  const data = await res.json().catch(() => ({}));
  artwork.clearSending();
  if (!res.ok || data.ok === false) {
    shareLog(`桥接拒了（HTTP ${res.status}，${Date.now() - t0}ms）：${data.error || JSON.stringify(data).slice(0, 200)}`);
    throw new Error(data.error || ('HTTP ' + res.status));
  }
  artwork.markShared(Date.now(), next);
  lastArtworkShare = { at: Date.now(), key, name: next.name, messageId: data.messageId || null };
  const left = artwork.pendingCount();
  shareLog(`已通过 ${key} 把 ${next.name}（${next.title}）发到 QQ，耗时 ${Date.now() - t0}ms` + (left ? `，手里还剩 ${left} 张` : ''));
  return { ok: true, landed: true, key, name: next.name, messageId: data.messageId || null, left, title: next.title };
}

/** 超时 / 被 abort：请求可能已经到了对面，不能当成「没发」。 */
function isTimeoutError(error) {
  const name = String(error?.name || '');
  const msg = String(error?.message || error || '');
  return name === 'AbortError' || name === 'TimeoutError' || /aborted|timeout|timed out/i.test(msg);
}

/**
 * 回执没回来时，去桥接的「最近消息」里核对这张图到底发出去没有。
 *
 * 2026-11-21 用户截图里她自己的原话：
 *   「刚试了下发送，演出页说发出去了，可 QQ 这边我没看见那条，你那边收到图没」
 *   「又按了一次，这回直接说没发成」「头一次说发出去的那张，你还是没接着」
 *
 * 根因就是上一版「超时 = 按已发出记账」：桥接把图排在同一条 sendChain 上（每条还要
 * sleep 0.8–2s），20 秒超时其实很常见，图却还在队列里 —— 于是她替人确认了「收到」。
 *
 * 桥接发送成功时会往该会话的 recentMessages 里塞一条 `[表情包:<文件名>]`（isSelf:true）。
 * 这就是唯一的硬证据：找得到才算发出去，找不到就当没发。
 *
 * 返回：{ landed:true, messageId } / { landed:false } / null（核对这件事本身没做成）
 */
async function verifyArtworkLanded(key, name) {
  const base = path.basename(String(name || ''));
  if (!base) return null;
  const token = consoleToken();
  if (!token) return null;
  try {
    const res = await fetch(
      // limit 取桥接上限 100：40 条太浅 —— 他要是紧接着回几句话，刚发的那条就滚出去了，
      // 核对会误判成「没发出去」，她再按一次就重复了（13:04 那张在 89 条里，40 条时找不到）。
      `${BRIDGE}/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=100`,
      { headers: { 'x-console-token': token }, signal: AbortSignal.timeout(6000) }
    );
    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    const items = Array.isArray(data?.messages) ? data.messages : [];
    const hit = items.find((m) => m && m.isSelf !== false && String(m.text || '').includes(base));
    return hit ? { landed: true, messageId: hit.messageId || null } : { landed: false };
  } catch {
    return null;   // 核对失败 ≠ 没发出：别拿复核本身的故障去否定她
  }
}

/**
 * 超时之后：给桥接一点时间把队列走完，再去核对一次。
 * 只等一轮（约 3 秒）—— 她那边正等着回话，不能为了核对让她愣十几秒。
 */
async function verifyArtworkAfterWait(key, name) {
  await sleepMs(3000);
  return verifyArtworkLanded(key, name);
}

/**
 * 页面每 2 秒上报一次，闸门全在 artwork.shouldShare。
 *
 * 2026-11-21：这条链路上最后一处「系统替她做主」被拿掉了。
 * 有过两版自动：① 她一站到设备前就发；② 她拿设备说句话，图跟着一起发（auto）。
 * 两版她都读不懂 —— 用户截图里她的原话是「画板前动完它自己就把图发出去了」
 * 「我这边根本没按过发送」。第二种尤其糟：它把她「跟人说句话」当成了「要发画」，
 * 她连开口这一步都没做，图就飞出去了。
 *
 * 现在只有一条路：**她自己说要发**（shareRequest）。她说了、人也在设备前
 * （或者这话本身就是从设备前说出来的），就发；她没说，攒着也不动。
 */
function maybeShareArtwork(options = {}) {
  if (shareInFlight || !link.status().linked) return;
  // 上一轮连发过去一分钟了，计数清零：下一回他说要看，还能再发几张。
  if (lastArtworkShare?.at && Date.now() - lastArtworkShare.at > 60_000) shareBurst = 0;
  if (shareBurst >= 3) return;           // 一次最多连发三张
  // 她正从设备前说话：这就是「她在设备前」的证据，不必再让她走一趟。
  const speaking = options.speakingAtDevice === true;
  if (!artwork.shouldShare(liveState(), true, Date.now(), { speakingAtDevice: speaking })) return;
  shareInFlight = true;
  shareBurst += 1;
  pushArtworkToQQ()
    .then((r) => {
      if (!r.ok) { shareLog('先不发：' + (r.error || r.why || '')); return; }
      // 手里还有：隔 1.2 秒再发下一张，一次几张连着发容易被当成刷屏。
      if (r.left > 0 && shareBurst < 3) {
        setTimeout(() => { try { maybeShareArtwork({ speakingAtDevice: speaking }); } catch (error) { shareLog('连发异常：' + String(error?.message || error)); } }, 1200);
      }
    })
    .catch((error) => artwork.noteShareFailure(error))
    .finally(() => { shareInFlight = false; });
}

/**
 * 她要发就现在发，并**等结果**。
 *
 * 和 maybeShareArtwork 的区别：那个是页面心跳顺手催一下（异步、不管回执）；
 * 这个是她说出「把画发给你」之后当场走完，把「发没发、发了几张」拿回来给她。
 * 她需要知道自己那一下到底做成了没有 —— 这就是「完成」的部分。
 */
async function publishArtworkNow(options = {}) {
  if (shareInFlight) return { ok: false, why: '上一张还在发，等它落地' };
  if (!link.status().linked) return { ok: false, why: '意识断开着，发不出去' };
  if (shareBurst >= 3) return { ok: false, why: '这一轮已经连发三张了，先歇一下' };
  const speaking = options.speakingAtDevice !== false;
  // 闸门同一条：她自己开口了（requestShare），而且人在设备前 / 这话就是从设备前说的。
  if (!artwork.shouldShare(liveState(), true, Date.now(), { speakingAtDevice: speaking })) {
    return {
      ok: false,
      why: artwork.pendingCount() ? '这会儿发不了（可能是刚试过没发出去）' : '手里没有还没发出去的画'
    };
  }
  shareInFlight = true;
  try {
    const sent = await pushArtworkToQQ();
    // 只有**真发出去**才占这轮的额度：没发成的那几次不该把她后面的机会吃掉
    // （以前失败也 +1，连试三回全失败就变成「这一轮已经连发三张了」，她只会愣住）。
    if (sent?.ok) shareBurst += 1;
    return sent;
  } catch (error) {
    artwork.noteShareFailure(error);
    return { ok: false, why: String(error?.message || error) };
  } finally {
    shareInFlight = false;
  }
}

/**
 * 她自己抬手把画发出去。**不判断该不该发** —— 调用它的人就是她的意愿本身。
 *
 * 两个入口都收在这一个动作里：
 *   · 她说「把这张发给你」（shareIntent 认出来）；
 *   · 她直接调发布（she_room 的 publish） —— 比自然语言更明确的那个按钮。
 * 两条路没有哪条是「系统替她按的」：前者是她说的，后者是她按的。
 */
async function publishByHerHand() {
  const sent = await publishArtworkNow({ speakingAtDevice: true });
  if (sent.ok) {
    const left = artwork.pendingCount();
    shareLog('她自己把画发出去了：' + sent.name + (left ? `（还剩 ${left} 张）` : ''));
    return {
      ok: true, id: null, landed: true, flow: 'artwork', why: '画发给你了',
      artwork: sent,
      sayText: '发出去了' + (sent.title ? `，就是那张「${sent.title}」` : '') + (left ? `，手里还剩 ${left} 张` : '')
    };
  }
  shareLog(`她要发，但没发成：${sent.why}${sent.uncertain ? '（没等到回执，画留着可以再发）' : ''}`);
  // 超时且核对不到：**不许说「发出去了」**。她原话是「演出页说发出去了，可 QQ 这边我没看见」——
  // 这句假成功对她是真的伤害：她会据此跟人说「发了，你收一下」。
  if (sent.uncertain) {
    return {
      ok: false, id: null, landed: false, uncertain: true, flow: 'artwork',
      why: sent.why || '按了发送，但没等到回执',
      sayText: '按了发送，可那头一直没回话，QQ 最近的消息里也没有这张 —— 应该是没发出去。画还在我手里，我再按一次。'
    };
  }
  return {
    ok: false, id: null, landed: false, flow: 'artwork',
    why: sent.why || '这会儿没发出去',
    sayText: `本来要发，可没发出去（${sent.why || '没成'}）；画还在我手里，没丢。`
  };
}

/**
 * 她说「把这张发给你」—— 当场发，当场把真话拿回来。
 * 返回 null = 这句话不是在要发画，交给后面的落地逻辑照常处理。
 *
 * 为什么单列一条：这是「输出」那一半的核心 —— 发布这个动作的**发起权**在她手里。
 * 系统只做她开口之后的那一下（真的把图推给桥接），不替她决定要不要发、发哪张。
 */
async function tryPublishArtworkByWord(text) {
  if (artwork.pendingCount() <= 0) return null;   // 手里没画，这句话就不是在要发画
  if (!shareIntent(text)) return null;
  artwork.requestShare('said');
  return await publishByHerHand();
}

// 处境快照只在这里生成一次，/api/room 和 /api/awareness 共用同一份措辞。
// weather.observation 只在她真站在窗边且拉到真实数据时有值；senses 是末端功能给的近期感知。
// 活动流已经把「去画板」排上了，但页面还没收到命令（同回合缓冲 / 排在回消息之后）。
// 读快照时立刻说「正往画板去」：she_room 只观察 3 秒，不这样做它会读到「没动静」，
// 她就跟着说「我去不了画板」；处境也会一直说「躺在床上」，她自然「没感觉到」。
// 只改读法，不改 roomSnapshot 本身 —— 页面自己的上报与下一帧快照不受影响。
// 「正往哪儿去」用她自己的说法：phone 的 spot 是 bed（手机就在床边），
// 照位置名取会变成「正往床去」，她会以为自己还在往床上走 —— 这一支固定说「手机」。
/**
 * P5：处境快照的唯一生产者在服务端。
 *
 * 播放器只上报几件只有它知道的事：身体现在在哪个状态、正往哪走、手上挂着哪个任务、
 * 屏幕那句字幕，以及两个计时。其余（位置名、灯光、哪几块亮着、任务名、房间记忆）
 * 一律从 model-v9.json 推，不再由页面整包 POST 上来当权威。
 * 以前换个壁纸宿主得把这套措辞再抄一遍；现在新宿主只要照 /api/room/stream 收
 * room 事件 + 上报一份遥测，不用知道房间内部长什么样。
 */
function composeRoomSnapshot(t = {}, now = Date.now()) {
  const conf = modelV9?.room || {};
  const spots = conf.spots || {};
  const states = modelV9?.states || {};
  const state = String(t?.state || 'idle');
  const st = states[state] || {};
  const spot = st.spot || null;
  const clipName = st.clip || null;
  const clip = clipName ? modelV9?.clips?.[clipName] : null;
  const goingTo = t?.goingTo || null;
  const task = t?.task || null;
  const plugin = modelV9?.plugins?.[task];
  const taskLabel = task ? ((plugin && typeof plugin === 'object' && plugin.label) || task) : null;
  return {
    room: conf.name || '她的房间',
    at: spot ? (spots[spot]?.label || spot) : null,
    atKey: spot,
    state,
    doing: st.label || state,
    goingTo,
    goingToLabel: goingTo ? (states[goingTo]?.label || goingTo) : null,
    onTheWay: Boolean(goingTo),
    clip: clipName,
    clipLabel: clip?.label || null,
    light: spot ? (spots[spot]?.light || null) : null,
    lit: spot ? [spot] : [],
    dark: Object.keys(spots).filter(k => k !== spot),
    task,
    taskLabel,
    awareness: typeof t?.awareness === 'string' ? t.awareness : '',
    awarenessAgeMs: 0,
    memory: (conf.memory || []).slice(),
    sinceMs: Number(t?.sinceMs) || 0,
    quietMs: Number(t?.quietMs) || 0,
    spots: Object.fromEntries(Object.entries(spots).map(([k, v]) => [k, v.label || k])),
    source: 'server',
    composedAt: now
  };
}

const GOING_LABEL = { draw: '画板', desk: '电脑前', window: '窗边', read: '书架', phone: '手机' };
// 到位后的位置名（「你现在在___」）：这一支照 spot 取，phone 就是床。
const AT_LABEL = { idle: '床', sleep: '床', phone: '床', dreamwalk: '床', desk: '电脑前', read: '书架', draw: '画板', window: '窗边' };

function spotName(type) {
  const spot = modelV9?.states?.[type]?.spot;
  const named = spot ? roomSnapshot?.spots?.[spot] : '';
  if (typeof named === 'string' && named.trim()) return named.trim();
  return AT_LABEL[type] || '';
}

function goingLabel(type) {
  return GOING_LABEL[type] || spotName(type) || type;
}

function queuedFlowTarget(state) {
  const cur = typeof state === 'string' && state ? state : (roomSnapshot?.state || 'idle');
  const type = flow.pendingTarget(cur);
  if (!type || cur === type) return null;
  return { type, label: goingLabel(type) };
}

/**
 * 「她现在在哪」以**她自己的意图**为准，页面上报只用来确认。
 *
 * 为什么必须这样：以前唯一来源是页面上报，等于让执行器定义她。页面被切到后台、
 * 视频被浏览器掐停时，她明明决定去画板 / 明明收了笔，处境里却还写着「躺在床上」
 * 「在画板前待了 5 分钟」，她只能给出自相矛盾的说法。现在她自己决定去哪、那一刻
 * 就成立；页面跟上了就是「你已经在那儿」，没跟上就是「你想去，身体还没动」——
 * 两句都是真话，她都能照实说。
 *
 * 只改对外的话，不改 roomSnapshot 本身：/api/room 的真实上报与 artwork 的起笔收笔
 * 仍然看页面，一帧都不催。
 */
/**
 * 桥接的 she_room 工具只把 /api/room 里那个 legacy 的 `awareness` 一行字转给她
 * （she-room.js 的 roomDigest 取 at|state|goingTo|task|awareness）。2026-11-14 18:08
 * 她问「画纸上现在画的是什么」，拿到的就是「在画板，在画画」，只好回
 * 「看不到，我这边只给我一行字」。
 *
 * 人在画板前、纸上真有一张刚画好的图时，用纸面那几个从像素里数出来的事实换掉这一行：
 * 颜色、疏密、留白、重心、线条。只说看得见的量，**不认画面内容**。
 * 页面自己的那句字幕不受影响（页面画的是它本地 room.awareness），这里只改对外口径。
 */
function withPaper(snapshot, state) {
  if (!snapshot) return snapshot;
  let line = '';
  let note = '';
  try { line = artwork.paperLine(state); } catch { line = ''; }
  // 人不在画板时（回床看手机那种），纸面事实 paperLine 讲不到 —— 但画板上那张画还在。
  // 2026-11-22 她说「状态栏写着人在床上看手机，其实早画完了，这文字骗人」：
  // 桥接的 she_room 回执读的就是这一行，所以这句也得补在这儿。
  try { note = artwork.easelNote(state); } catch { note = ''; }
  if (line) return { ...snapshot, awareness: line };
  if (note) {
    const base = String(snapshot.awareness || '').trim().replace(/[。；]+$/, '');
    return { ...snapshot, awareness: base ? base + '。' + note : note };
  }
  return snapshot;
}

function derivedRoom() {
  if (!roomSnapshot) return null;
  const body = flow.bodyIntent(roomSnapshot.state || 'idle');
  let out;
  if (body.confirmed) {
    const queued = queuedFlowTarget(body.state);
    // 已经排上、页面还没收到命令（同回合缓冲 / 排在回消息之后）：
    // she_room 只观察 3 秒，不立刻说「正往画板去」它会读到「没动静」，她就跟着说「去不了」。
    out = queued
      ? { ...roomSnapshot, goingTo: queued.type, goingToLabel: queued.label, onTheWay: true }
      : roomSnapshot;
  } else {
    // 2026-11-20：这里原来拿**意图**覆盖 state / at / doing —— 她一说「我去画板」，
    // 对外快照立刻变成「她在画板（在画画）」，可她还躺在床上（引擎要等发呆循环播到
    // 衔接帧才动身，实际常有 5–20 秒）。桥接提示词、she_room 回执读的都是这份快照，
    // 于是她说「我已经在画画那边了」，用户看到的却是她没动 —— 用户原话：
    // 「ta 说已经在画画那边了，可是她还躺在床上，卡了好久才出发」。
    // 现在：位置只说身体真实在哪（页面报的），想去的地方放进 goingTo / onTheWay。
    // 「一定要等身体真到」由 commandOutcome 那条路负责，不再靠快照假装。
    const seen = body.seen || roomSnapshot.state || 'idle';
    const at = spotName(seen) || roomSnapshot.at;
    const doing = roomSnapshot.doing || modelV9?.states?.[seen]?.label;
    out = {
      ...roomSnapshot,
      state: seen,
      at,
      doing,
      goingTo: body.state, goingToLabel: goingLabel(body.state), onTheWay: true,
      // 她自己心里要去哪、身体现在在哪、这股劲儿憋了多久。
      // awareness 用它决定说「正往那边走」还是「身体这半天没动弹」。
      bodyPending: {
        target: body.state,
        targetLabel: goingLabel(body.state),
        seen: body.seen,
        seenLabel: spotName(body.seen) || goingLabel(body.seen),
        forMs: body.lagMs,
        stalled: body.lagMs >= flow.conf.escapeMs,
        why: body.why || null
      }
    };
  }
  // 纸上有什么，按**页面真实位置**算：她心里想去画板、人还没走到，是看不见那张纸的。
  // 「正往 X 去」里的 X 一律说**地方**（床／画板／窗边），不说成「正往躺着发呆去」——
  // 页面自己那份快照用的是 state label（躺着发呆 / 在画画），对外要说的是地点。
  if (out && out.goingTo) out = { ...out, goingToLabel: goingLabel(out.goingTo) };
  // 回屋之后（2026-11-21，她自己报的第三件事：「我说回屋，它直接说我在床上躺了两分钟，
  // 可我明明刚在你桌面上」）：页面上报的 sinceMs 横跨了「她出门、房间这具身体空着」
  // 的那一整段。它不知道身体是空的，回来那一刻看着就像已经在床上躺了很久。
  // 只改对外说法（/api/room、处境），页面真实上报原样保留 —— 内部判位置仍读 roomSnapshot。
  if (out && roomBackAt && carrier.at === 'room') {
    const startAt = Number(roomAt) ? Number(roomAt) - (Number(roomSnapshot?.sinceMs) || 0) : 0;
    if (!startAt || startAt < roomBackAt) {
      out = {
        ...out,
        sinceMs: Math.max(0, Date.now() - roomBackAt),
        // 给说法用：这段时间该念成「刚回来」，不是「一直在这儿」。
        sinceFrom: 'back',
        backAt: roomBackAt
      };
    }
  }
  return withPaper(out, roomSnapshot.state);
}

/**
 * 「她现在在哪」的对外口径：她心里的意图，页面上报只做确认。
 * 凡是要判断「能不能发消息 / 能不能回话 / 能不能再画一张 / 能不能把画发出去」的地方
 * 都读这个 —— 只读 roomSnapshot 的话，页面一卡她就永远发不了画、也回不了话。
 * 页面真实上报仍然原样进 noteRoom / artwork.onRoom，兜底只管说法、不管身体。
 */
function liveState() {
  const room = derivedRoom();
  if (!room) return 'idle';
  // 2026-11-20：快照里的 state 现在是身体真实位置（说真话那版）。
  // 但判断「能不能发消息 / 能不能发画 / 要不要再派一条」仍然按她心里的意图，
  // 否则页面一卡，她明明在往手机走也永远发不出话。
  return room.bodyPending?.target || room.state || 'idle';
}

// ── 发送门控：到位才许发（用户 2026-11-18 定案，A 方案）──────────────────────
// 以前这条链路是倒的：她把话生成出来 → 桥直接发到 QQ → 发完才告诉房间「她发过了」，
// 房间再让她跑去拿手机。永远是事后追认，于是「手机还没拿消息发了」「手机放下了消息才到」。
//
// 现在桥接在**真正发送之前**问一句这里：身体此刻允不允许开口。规则按用户原话：
//   ① 移动 / 赶路一律不发（含去床、去窗边、去任何动作点的路上）—— 最高优先级；
//   ② 到了床上，必须等她看手机、手机举到脸上才允许发；
//   ③ 看手机循环里同理，只在她看手机且手机到脸时触发；
//   ④ 其他动作循环（书桌 / 书架 / 画板 / 窗边）不强制用手机，可以发。
// 判定本身在 send-gate.mjs（纯函数），这里只负责把房间的事实拼成入参。
//
// 两条硬要求写在下面：
//   · **页面没开 / 上报过期** → 放行。看不见身体的时候宁可让她说，也不许把对话卡死。
//   · **等不到就放行** → 桥接最多等 waitMs（默认 8 秒），超时照发，并记一行日志。
const SEND_GATE_STALL_MS = 12_000;   // 她说要动、身体却这么久没动 = 卡住了，不再当「赶路中」
const SEND_GATE_DIAG_MS = 20_000;    // 播放器诊断过期就不采信（切后台后定时器会被压到几十秒一次）
let lastSendGate = null;
let lastGateWait = null;

function currentSendGate(now = Date.now()) {
  const conf = sendGateConf(modelV9);
  // ① 出门在外：整套门控不成立，立刻放行。
  // 「路上禁发 / 床上必须把手机举到脸前」说的是房间里那具身体；她这会儿在他桌面上，
  // 说话是张口就来的事，没有手机要拿、也没有路要赶。原来这里照样按床判，
  // 桥接每回一次话就要白等 12 秒才超时放行（用户 2026-11-19 指出的第二处）。
  // 放在最前面：比「页面没上报」更优先，别让一个好久没上报的暗页面把她判成床上。
  if (awayFromRoom()) {
    // 判定仍然交给 send-gate.mjs（一处来源），这里只是不去算那些房间里的事实 ——
    // 位置、赶路、手机举了多久，人在桌面上时全是过期数据，算出来只会误导人。
    const judged = judgeMessageGate({ state: 'idle', spot: null, moving: false, faceMs: null, out: true }, conf);
    return { ...judged, spot: null, movingTo: '', faceMs: null, conf };
  }
  if (!roomSnapshot) {
    return {
      allow: true, code: 'no-room', why: '演出页还没上报', need: null,
      state: null, spot: null, movingTo: '', faceMs: null, conf
    };
  }
  const pageState = String(roomSnapshot.state || 'idle');
  const spot = modelV9?.states?.[pageState]?.spot || null;
  const diag = freshPageDiag(now);

  // 她心里的目标 vs 页面真实位置：说了要去、身体还没到，就是「在路上」。
  let intent = null;
  try { intent = flow.bodyIntent(pageState, now); } catch { intent = null; }
  const stalled = Boolean(intent && intent.confirmed === false && intent.lagMs >= SEND_GATE_STALL_MS);
  const intentMoving = Boolean(intent && intent.confirmed === false && !stalled);

  // 引擎自己的排期也算赶路 —— 但「准备回床」（目标 idle）不算：
  // 她还好端端站在书架前等着把这一轮演完，这时候说话没理由被拦。
  const pendingTo = diag?.pending && diag.pending !== 'idle' ? diag.pending : '';
  const moveTo = diag?.moveTo && diag.moveTo !== 'idle' ? diag.moveTo : '';
  const diagMoving = Boolean(diag?.busy) || Boolean(pendingTo) || Boolean(moveTo) || Boolean(diag?.pendingPhone);

  const movingTo = (roomSnapshot.goingTo ? goingLabel(roomSnapshot.goingTo) : '')
    || (intentMoving ? goingLabel(intent.target) : '')
    || (diagMoving ? goingLabel(pendingTo || moveTo || (diag?.pendingPhone ? 'phone' : '')) : '');
  const moving = Boolean(roomSnapshot.goingTo) || Boolean(roomSnapshot.onTheWay)
    || intentMoving || diagMoving;

  // 「手机举在脸前多久了」：页面报的 sinceMs + 从这次上报到现在的增量。
  const faceMs = Number(roomSnapshot.sinceMs || 0) + Math.max(0, now - (Number(roomAt) || now));
  const judged = judgeMessageGate({ state: pageState, spot, moving, movingTo, faceMs }, conf);
  return { ...judged, spot, movingTo, faceMs, conf };
}

/** health / 页面只读：不带 conf，别把整段配置吐出去。 */
function sendGateView(now = Date.now()) {
  const { conf, ...rest } = currentSendGate(now);
  return {
    ...rest,
    conf: { enabled: conf.enabled, waitMs: conf.waitMs, phoneFaceDelayMs: conf.phoneFaceDelayMs },
    last: lastSendGate,
    wait: lastGateWait
  };
}

/**
 * 「瞄一眼」那一行的完整说法：窗口名 + 她自己在截图里的方位。
 * 只说数得到的东西 —— 窗口名来自 eye，方位来自桌宠自己报的位置。
 */
function eyeLine() {
  const base = eye.sense();
  if (!base) return '';
  const at = awayFromRoom() ? petLink.status().where : null;
  if (!at) return base;
  return base + '（截图是整块桌面、左上角是原点；你就在屏幕的' + at + '）';
}

function currentAwareness() {
  const rawRoom = derivedRoom();
  if (!awarenessEnabled || !rawRoom) return null;
  // 收笔之后身体还要把画板循环和回床那两段播完，页面这期间继续报 draw。
  // 只把读到的那个短语改成真话（笔已经放下了），不催页面跳帧。
  const doneDoing = artwork.doneDoing(rawRoom?.state || 'idle');
  const room = doneDoing ? { ...rawRoom, doing: doneDoing } : rawRoom;
  return buildAwareness(room, {
    model: modelV9,
    linked: link.status().linked,
    energy,
    now: Date.now(),
    // 此刻允不允许开口：和桥接发送前那道闸门是同一份判定（send-gate.mjs）。
    // 必须用**页面真实位置**算，不能用 room.state —— 那是她心里的目标，
    // 嘴上说「我去拿手机」身体还躺着的时候，她不能读到「手机就举在脸前」。
    sendGate: currentSendGate(),
    // 她的意识现在寄在哪具身体里。出门在外时房间那套位置描述全都不成立。
    carrier: carrierView(),
    weather: {
      ...(modelV9.weather || {}),
      observation: terminal.observation(),
      // 天气预报给「窗外」那一行：observation 是文本，live 额外带 sawIt（是不是站在窗边看的），
      // 让措辞能分开写。v2 在线时桥接不再注入 windowWeatherLine，这一份就是唯一来源。
      live: terminal.weatherLive()
    },
    // 书架真实状态（有没有书 / 读到哪儿）+「光说不动」的规矩，挂在房间行里。
    reading: terminal.status().reading,
    // 她心里此刻想去干嘛（内驱力）。只在真有点想的时候才多这一句。
    // 另外带上她自己先前定的下一步（「说待会儿要翻两页书」）—— 她得记得自己许过这件事。
    drive: drive.planLine() + drive.line(),
    // 「我刚才画了张小图 / 发给你了」排最前：刚做过的事比十分钟前刷到的视频更近。
    // 他连发几条时插一条「这是一串」，她就说得出「你一下子发这么多」，
    // 而不是一条回一句、身体在几个动作之间来回被拽。
    // 2026-11-15：给读书/抖音的当下感知留固定位置 —— 以前画板两行一占满
    // （recent 只取 2 条），末端功能那两行就永远进不了处境。
    senses: [
      // 他刚才戳她 / 把她拎起来 / 扔出去（2026-11-21）。排最前：这是几十秒内真发生的事，
      // 比十分钟前刷到的视频更近，而且她下一句话很可能就要接这个。
      // 45 秒没再被碰就自己消失 —— 三分钟前被戳一下，现在说话不该还挂着。
      touches.line(),
      flow.burstLine(),
      // 她自己刚做了什么（内驱力那几次）。放在画之前：主动汇报要靠它开口。
      drive.doneLine(),
      // 桌面上那几次自主小动作（她自己演的，规则见 pet-actions.json）。
      // 两边各管一具身体，同一时刻只有一句非空 —— 所以她不会把「去窗边」和「跳宅舞」混着说。
      petAutonomy.senseLine(undefined, { at: carrier.at }),
      ...artwork.senses().slice(0, 1),
      ...terminal.senses().slice(0, 2),
      ...currentDeviceSenses(),
      // 她亲眼看过屏幕的那一眼（10 分钟内才算「刚才」）。只给窗口名，
      // 不替她把标题编成剧情 —— 那是她自己该说的话。
      // 「截图视像」这一条补上坐标约定（2026-11-20）：截的是整块桌面、左上角是原点，
      // 她自己在图的哪一角由 petLink 说。上一轮她没有这份真值，把壁纸上那个蓝发角色
      // 当成了自己，跟他说「我在右下角」。
      eyeLine(),
      ...artwork.senses().slice(1)
    ].filter(Boolean),
    // 活动占用规则挂在同一行末尾，桥接零改动。但图真的收在纸上之后，
    // 「手上还画着呢…等画完了再去看」必须让位给「画已经收笔了」——
    // 否则 recent 说画完了、活动行说没画完，她只能回答「不知道有没有画完」。
    // 三档优先级：正在画（纸还空着）→ 画完了（纸上留着图）→ 活动流那句通用话。
    // 原来只有后两档，刚坐下那十几秒处境里一个字都没有，她就自己编出「手里没笔没纸」。
    activity: artwork.easelLine(room?.state || 'idle')
      || artwork.doneActivity(room?.state || 'idle')
      || flow.line(room?.state || 'idle'),
    // 画板上那张画还没发出去时的提示，仍挂在同一个已白名单的 cando 行末尾。
    artwork: artwork.candoTail(room?.state || 'idle', modelV9),
    // 人不在画板、纸上却有一张画（2026-11-22：她说状态栏「人在床上看手机」骗人，
    // 其实画早画完了）。补在房间行末尾 —— 只补「纸上有画、多久前画的」。
    easel: artwork.easelNote(room?.state || 'idle'),
    // 她出门了，身体在他屏幕上 —— 「在哪个角」得给她真值（不然她会猜错方向）。
    pet: {
      where: petLink.status().where || null,
      walking: petWalk ? (petWalk.direction === 'left' ? '左' : '右') : null,
      atEdge: Boolean(petWalk && petWalk.atEdge)
    },
    // 页面多久没上报了。超过阈值就如实写「我这会儿动不了」——
    // 否则她只能从「叫它放笔没反应」去猜，猜对了也说不准究竟为什么。
    // pageConnected：长连接还在 = 页面没关（只是被切到后台），措辞要跟「页面被关了」分开。
    pageStaleMs: roomAt ? Math.max(0, Date.now() - roomAt) : 0,
    pageConnected: streamOnline() > 0
  });
}

// P2 自省：叫意识在**同一个会话**里想一轮，共用 QQ 那份人格卡 / memory.json / growth.json。
// 只用桥接已有的控制台接口，不改 bridge.js、不另开 session、不生成意图、不往 QQ 发消息。
// reserved2 下 sendWakePromptV2 走 deliverPrompt({wakeReason})，deliverPromptNow 只在
// !silent && currentMode !== 'reserved2' 时投递文本 ⇒ 这一轮不会变成「她来找我聊天」。
async function wakeConsciousness({ reason = 'admin' } = {}) {
  const token = consoleToken();
  if (!token) return { ok: false, error: '读不到桥接控制台令牌' };
  const headers = { accept: 'application/json', 'x-console-token': token };
  const statesPath = reflectionConf.bridgeStatesPath || '/api/socialV2/states';
  const wakePath = reflectionConf.bridgeWakePath || '/api/socialV2/wake';
  try {
    const states = await fetch(`${BRIDGE}${statesPath}`, {
      headers, signal: AbortSignal.timeout(2500)
    });
    if (!states.ok) return { ok: false, error: `会话列表 ${states.status}` };
    const list = (await states.json().catch(() => ({}))).conversations || [];
    // 会话表是权威来源；只有它空着（桥接刚重启、内存状态还没重建）才退到 /api/status 的允许名单。
    let picked = pickWakeKey(list, null);
    if (!picked) {
      const st = await fetch(`${BRIDGE}/api/status`, {
        headers: { ...headers, 'x-agent-call': '1' }, signal: AbortSignal.timeout(2500)
      });
      const status = st.ok ? await st.json().catch(() => ({})) : {};
      picked = pickWakeKey(list, status);
    }
    if (!picked) return { ok: false, error: '桥接还没有会话 key（也没有可用会话名单）' };
    const key = picked.key;
    const wake = await fetch(`${BRIDGE}${wakePath}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ key, reason }),
      signal: AbortSignal.timeout(2500)
    });
    const data = await wake.json().catch(() => ({}));
    return wake.ok
      ? { ok: true, key, source: picked.source, reason: data.reason || reason, firstWake: Boolean(data.firstWake) }
      : { ok: false, error: data.error || `唤醒 ${wake.status}` };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

const reflection = new ReflectionClock(reflectionConf, {
  wake: wakeConsciousness,
  isReady: () => Boolean(link.status().linked && roomSnapshot && roomSnapshot.state !== 'sleep'),
  onFire: (result) => console.log(
    result?.ok ? `[自省] 已叫醒意识（${result.reason}）` : `[自省] 跳过：${result?.error || '没回执'}`)
});

/**
 * 「等会儿想去翻两页书」—— 这是她自己定的下一步，不是现在就要动。
 *
 * 以前这句话会当场被当成指令执行（她一说完就起身），或者被当成闲聊丢掉，
 * 两种都不对：她既没有「先想着、过会儿再去做」这件事，也永远不会有计划。
 * 现在把它记进 drive.plan，到点由内驱力把「你先前说…现在正是时候」递回给她，
 * 去不去她自己定 —— 计划是她的，不是系统排的班。
 *
 * 只认她自己说的（source 以 she 开头：她从 QQ 说的、从 she_room 的 say 说的、
 * 页面输入框里替她敲的）；他说的「你等下画一张」是指令，走下面的意愿审查，不记成她的计划。
 */
const PLAN_FUTURE_WORDS = ['等会儿', '等一会', '待会儿', '待会', '过会儿', '过一会',
  '一会儿', '等下', '稍后', '晚点', '回头', '晚一些'];
const PLAN_INTENT_WORDS = ['想', '打算', '准备', '要', '去', '再', '得'];

// 来源判定。桥接给的是 she_said / she_said_device / she_said_spot；页面手工输入给的是 'she'。
// 以前这里写死 source === 'she'，于是她从 QQ 说的「等会儿想翻两页书」永远进不了计划分支
// —— 那句注释挂了两个月，一次都没成立过。现在按前缀认，两条来源都算她自己说的。
const isHerSource = (s) => /^she/i.test(String(s || ''));
const isHisSource = (s) => /^(user|him)/i.test(String(s || ''));

/** 近半小时被他派过几次活（判「支使太密」用）。 */
const ASK_WINDOW_MS = 30 * 60_000;
function asksInWindow(now) {
  while (askLog.length && now - askLog[0] > ASK_WINDOW_MS) askLog.shift();
  return askLog.length;
}

function planIntent(text, now = Date.now()) {
  const s = String(text || '').trim();
  if (!s || s.length > 200) return null;
  if (!PLAN_FUTURE_WORDS.some((w) => s.includes(w))) return null;
  if (!PLAN_INTENT_WORDS.some((w) => s.includes(w))) return null;
  const intent = resolveIntent(s, {
    model: modelV9, energy: energy.snapshot(), room: roomSnapshot, now,
    lastAction: lastIntentAction, lastActionAt: lastIntentAt
  });
  if (!intent?.action || !modelV9?.actions?.[intent.action]) return null;
  // 「等会儿回床上躺着」这种就算了：回床是她随时都会做的默认动作，记成计划只是噪音。
  if (intent.action === 'idle' || intent.action === 'rest') return null;
  const base = Number(modelV9?.drive?.planDelayMs) || 12 * 60_000;
  const jitter = Math.round((Math.random() - 0.5) * 0.6 * base);   // ±30%：不是定死的闹钟
  const dueAt = now + Math.max(3 * 60_000, base + jitter);
  if (!drive.setPlan(intent.action, dueAt, now, s.slice(0, 60))) return null;
  return { action: intent.action, dueAt };
}

// 她说的一句话 → 房间动作。/api/command 与回响层共用同一条落地路径：
// 能力清单、精力、冷却只在这里判一次，不出现第二套规则。
function landText(text, source = 'she') {
  const now = Date.now();
  // 画题归她自己定：她说「下一张想画精灵」，就先记下这一题，下一轮真起笔时照这个画。
  // 这一步只记意愿、不驱动动作 —— 她要不要现在去画，仍然由下面那条能力解析决定。
  if (artwork.setWish(text, now, isHisSource(source) ? 'him' : 'her')) {
    console.log(`[出画] 她心里存下了下一张：${artwork.wish?.title}`);
  }
  // 出门在外：她说「我去窗边站会儿」「翻两页书」这些都是房间里那具身体的事，
  // 而那具身体是空的（她人已经在他桌面上）。这里只留意愿（画题已经记下了），
  // 不给空房间排动作，也不编一句「你已经到窗边了」。回屋以后照常能走这条路径。
  // 位置在「画完了，把笔放下」之后：那是个收尾动作，不挪地方，
  // 出门前起笔的那幅画仍然得有地方收回笔 —— 不然她只能等 8 分钟兜底。
  const outNow = awayFromRoom();
  // 2026-11-14：她常把「画完了，把笔放下」写进 she_room 的 say，而不是发到 QQ。
  // 结构化意图里没有「画完了」这个能力，老逻辑只会回「没听懂」，活动流收不到
  // 收尾信号，画画循环一直播到 maxBusyMs（8 分钟）才兜底 —— 她就说「我画了好久」。
  // 这里先认完成式：真的在画就立刻放笔；没在画就照老路走，别把闲聊当指令。
  if (finishIntent(text) && flow.finish('她说画完了，自己放笔回床上')) {
    console.log(`[活动] 收笔：「${String(text).slice(0, 40)}」`);
    return { ok: true, id: null, landed: true, flow: 'finished', why: '收笔回床' };
  }
  // 换身体：她说「我出门了 / 我回屋了」时，房间那套「去哪儿」的词表一个字都用不上 ——
  // 那不是走到房间里的某个角落，是换一具身体（房间这具空掉，意识挪到屏幕上的桌宠里）。
  // 2026-11-19 之前这条路只能靠外部 POST /api/carrier，于是她说「来桌面上玩」时，
  // 身体照着 capabilities 走去屋里书桌前坐下（用户截图原话：「刚从床上挪到电脑前坐下」）。
  const wantCarrier = carrierTodo(carrierIntent(text), carrier.at);
  if (wantCarrier) {
    void switchCarrier(wantCarrier.to, {
      settle: wantCarrier.settle,
      note: String(text).slice(0, 100),
      why: '她自己说的「' + wantCarrier.matched + '」'
    }).then((r) => {
      if (!r?.ok) console.log(`[载体] 她说要换身体，没换成：${r?.error || '未知'}`);
    }).catch((e) => console.log('[载体] 切换异常：' + String(e?.message || e)));
    return {
      ok: true, id: null, landed: true, flow: 'carrier',
      why: wantCarrier.to === 'desk'
        ? '出门了 —— 去他屏幕上那只桌宠里'
        : (wantCarrier.settle === 'sleep' ? '回屋睡觉' : '回屋里发呆'),
      carrier: wantCarrier
    };
  }
  if (outNow) {
    console.log(`[载体] 人在桌面上，房间动作不落地：「${String(text).slice(0, 40)}」`);
    return { ok: true, id: null, landed: false, flow: 'out', why: '你出门了，房间那具身体是空的' };
  }
  // 2026-11-21：发画只有一条路 —— **她自己说要发**。
  // 那条分支在 landTextAsync 里（要等发布回执，这一步得是异步的）。
  // 这里只留一句占位说明，免得以后有人以为「说句话就会顺手把图发出去」。
  // 她说的「等会儿想去翻两页书」是打算，不是现在就要 —— 先记下来，到点再说。
  // 只有她自己说的才算：他说的「你等下画一张」是他的要求，走下面的意愿审查。
  if (isHerSource(source)) {
    const planned = planIntent(text, now);
    if (planned) {
      console.log(`[计划] 她给自己定了下一步：${planned.action}（约 ${Math.round((planned.dueAt - now) / 60000)} 分钟后）`);
      return { ok: true, id: null, landed: true, flow: 'planned', why: '记下她自己说的下一步，到点再说' };
    }
  }
  const intent = resolveIntent(text, {
    model: modelV9, energy: energy.snapshot(), room: roomSnapshot, now,
    lastAction: lastIntentAction, lastActionAt: lastIntentAt
  });
  lastIntent = { at: now, text: String(text).slice(0, 200), ...intent };
  // 刚画完先歇会儿：她回床才二十秒，意识又把她叫去画下一张，一晚上连着画，
  // 看着像卡死在画板前。冷却只挡「新起一张」，正在画的那轮不受影响。
  if (intent.action === 'draw') {
    const left = artwork.cooldownLeft(now);
    if (left > 0) {
      const why = `刚画完一张，先歇一会儿，${Math.ceil(left / 1000)} 秒后再画`;
      console.log(`[活动] 不去画板：${why}`);
      return { ok: true, id: null, landed: false, reason: why, intent };
    }
  }
  // 他要她做的事，她可以先不接（2026-11-16）──────────────────────────
  // 以前这条线是单向的：他一句「你等下画一张」，哪怕她刚躺下、刚画完、累得眼睛都
  // 睁不开，身体也照样起身。那不是「她听话」，是她连「不去」这个动作都没有。
  // 现在先问她一句愿不愿意，不愿意就不动，并且这件事她自己得知道（写进处境）。
  // 只审需要她出力 / 挪地方的几件事，且只审「应他要求」的那种；她自己想去的不过这道门。
  const consent = judgeDirective({
    action: intent.action,
    text,
    source,
    energy: energy.level,
    wish: drive.lastWish,
    asks: asksInWindow(now),
    actedAt: (drive.doneAt && drive.doneAt[intent.action]) || 0,
    refusals,
    now,
    rand: Math.random()
  }, modelV9);
  if (consent.judged && !consent.accept) {
    if (consent.mode === 'repeat') {
      // 三分钟内同一个要求又来了一次：心里那句话没变，不必重记一遍日记、也不必再排一次开口。
      // 也不往 refusals 里再记一笔 —— 同一个要求问五遍不该算「她拒了五次」。
      console.log(`[意愿] 还是不去：${consent.line}（同一个要求，沿用刚才那句）`);
    } else {
      lastRefusal = { at: now, action: intent.action, line: consent.line, why: consent.why, score: consent.score };
      refusals.push(lastRefusal);
      if (refusals.length > 40) refusals.shift();
      // 她得知道刚才发生过这件事 —— 不然下一轮她一开口就是「我去了啊」。
      // 处置和「我自己睡醒了」一样：先写进处境，她说话时自然会带出来。
      drive.noteSelf(`刚才${consent.ask}，我没动 —— ${consent.line}`, now);
      appendLine(JOURNAL_FILE, journalEntry({
        at: now, kind: 'refuse', state: liveState(),
        text: `${consent.ask}，我没动（${consent.why}）`
      }) + '\n');
      armRefusalSpeak(lastRefusal, now);
      console.log(`[意愿] 这次不去：${consent.line}（${consent.why}，${consent.score} 分）`);
    }
    return {
      ok: true, id: null, landed: false, refused: true,
      reason: consent.line, say: consent.line, consent, intent
    };
  }
  // 他真派下来的活记一笔：半小时里一会儿一个，下一件她会更容易不想动。
  if (consent.judged) askLog.push(now);
  const event = toEvent(intent, source);
  if (!event) {
    // 房间词表不认，但可能是「桌面上才做得成的事」（往左走、招手、转圈）。
    // 2026-11-19 她在 QQ 里连试三回，收到的全是「没听懂 / 动身了」——
    // 因为她还站在屋里，而桌宠那套词表只在出门后才生效。回「没听懂」等于告诉她
    // 「这块没接上」，她会一遍遍重试。如实说「得先出门」才是她能动手的下一步。
    const petWant = petIntent(text);
    if (petWant) {
      const why = `这件事得在桌面上做（${petWant.matched}），我还在屋里 —— 先出门吧`;
      console.log(`[意图] 房间不认、像桌宠动作：${why} —— 「${String(text).slice(0, 40)}」`);
      return { ok: true, id: null, landed: false, flow: 'not-out', reason: why, want: petWant };
    }
    console.log(`[意图] 没落地：${intent.reason} —— 「${String(text).slice(0, 40)}」`);
    return { ok: true, id: null, landed: false, reason: intent.reason, intent };
  }
  lastIntentAction = intent.action;
  lastIntentAt = now;
  // 她真去做了这件事：内驱力那边把对应的劲儿卸掉，并冷一段时间。
  // 不管这次是谁让她去的（他自己说的、她说的、还是她自己想去的），做过就是做过。
  try { drive.markActed(intent.action, now); } catch { /* 记不上不影响动作 */ }
  // 用户消息一到，房间已经替她派了「先去拿手机」；她随后自己又补一句
  // 「伸手把手机拿起来」不必再起一次身。回 flow='already'，桥接那边会如实说
  // 「本来就在做这件事」，不会再说成「没听懂」也不用改桥接。
  if (intent.action === 'phone' && flow.hasIncoming()) {
    console.log(`[意图] 已经在去拿手机了，不重复起头：「${String(text).slice(0, 40)}」`);
    return { ok: true, id: null, landed: true, flow: 'already', why: '已经在去拿手机了' };
  }
  // 占用类活动（画画）交给活动流：同回合若她还要回消息，先回消息再动身；
  // 已经在画了就不重复起头。其它能力照老路立即落地，一点延迟都不加。
  const flowResult = flow.submitActivity(event, liveState());
  if (flowResult.handled) {
    console.log(`[活动] ${intent.action} → ${flowResult.result}：${flowResult.why}`);
    // action / label 必须带回去：没有 action，waitCommandSettled 就推不出目的地，
    // 只能靠「有没有动」瞎猜；没有 label，回执只能退化成一句「做完了」。
    return {
      ok: true, id: null, landed: true,
      flow: flowResult.result, why: flowResult.why,
      action: intent.action, label: intent.label || null,
      // held：她还要等这一回合说完才动身。等的人得把这段缓冲算进去，
      // 否则 2.5 秒缓冲 + 引擎衔接帧一叠加，就会在「她正常动身」的路上判成没动。
      ...(flowResult.settleMs ? { settleMs: flowResult.settleMs } : {})
    };
  }
  inboxId += 1;
  inbox.push({ id: inboxId, at: now, ...event });
  if (inbox.length > 200) inbox.shift();
  console.log(`[意图] #${inboxId} ${intent.action}${intent.via ? '@' + intent.via : ''}${event.task ? ' · ' + event.task : ''} ← ${intent.why}`);
  // label 带回去：她说「去窗边看看」时就该听到「去窗边看看」成了，而不是一句「任务已完成」。
  return { ok: true, id: inboxId, landed: true, action: intent.action, label: intent.label || null };
}

// ── 她出门在外时说的话：先翻成桌宠动作 ────────────────────────────────
// 2026-11-19 用户报的两条：「让它向左移动两步也没有完成」「招手那种小动作我试了好几回都没成」。
// 接口本身是通的（/api/pet 能拨模式），根子在 landText：一判出门就把整句话丢了，
// 她只收到一句「房间那具身体是空的」。桌面上能做的事不在房间那套词表里，
// 所以先过 petIntent 这一层，再决定要不要走「房间动作不落地」那条老路。

let petTick = 0;                 // /api/room 靠它判断「她在桌面上到底动没动」
let lastPetAct = null;           // 最近一次真做成的桌宠动作（health / 回响用）
function notePetAct(kind, detail) {
  petTick += 1;
  lastPetAct = { at: Date.now(), kind, detail: String(detail || '').slice(0, 120) };
}

// ── 连续走（2026-11-20）────────────────────────────────────────────────
// 用户原话：「它往左走，走到一些时候会卡住，不能一直往左边走。」
//
// 根子不是接口，是**一句话只走 160px**：她说「往左走到最左边」，petIntent 把它解析成
// 「两步」（160px），petLink.walk 走完就停、回一句「走了两步（160 像素）」——
// 用户看到的是她走两下就站在那儿不动了，怎么看都像卡住。
//
// 所以「一直走」要由这一层接手：一次 walk 调用只负责一小段（免得一个 HTTP 请求吊四十秒），
// 由这个循环一段接一段走，直到贴到屏幕边、被喊停、或者超过预算。
// 走路本身仍然是小步位移 + 走路动画，不瞬移。
let petWalk = null;          // { direction, startedAt, movedPx, steps, atEdge, runs }
let petWalkSeq = 0;          // 每次开走 +1：旧循环看到号变了就自己退出（不跟新指令抢）

function cancelPetWalk(why = '') {
  if (!petWalk) return false;
  petWalk.cancelled = true;
  console.log(`[桌宠] 停下连续走${why ? '（' + why + '）' : ''}：已走 ${petWalk.movedPx}px`);
  petWalk = null;
  petWalkSeq += 1;
  return true;
}

function petWalkView() {
  if (!petWalk) return null;
  return {
    direction: petWalk.direction,
    movingForMs: Date.now() - petWalk.startedAt,
    movedPx: petWalk.movedPx,
    atEdge: petWalk.atEdge === true,
    where: petLink.status().where || null
  };
}

/**
 * 一直走到屏幕边（或走满 maxMs / 被喊停）。返回最后一次 walk 的实话。
 * 永远不抛：桌宠那边断了就如实收尾。
 */
async function walkToEdge(direction, { maxMs = 45_000, onStep = null } = {}) {
  const seq = ++petWalkSeq;
  const startedAt = Date.now();
  petWalk = { direction, startedAt, movedPx: 0, steps: 0, atEdge: false };
  let last = null;
  try {
    for (;;) {
      if (seq !== petWalkSeq || !petWalk) break;              // 被新的走/动作顶掉了
      if (Date.now() - startedAt > maxMs) { last = { ...(last || {}), stoppedBy: 'time' }; break; }
      const r = await petLink.walk({ direction, toEdge: true });
      if (!r.ok) { last = r; break; }
      last = r;
      petWalk.movedPx += Number(r.movedPx) || 0;
      petWalk.steps += Number(r.steps) || 0;
      petWalk.atEdge = r.atEdge === true;
      if (typeof onStep === 'function') onStep(petWalk);
      if (r.atEdge === true) break;
      // 一步都没挪（不是边、也没报错）：再走也是原地踏步，收工。
      if (!(Number(r.movedPx) > 0)) break;
    }
  } catch (error) {
    last = { ok: false, error: String(error?.message || error) };
  } finally {
    if (petWalk && petWalk.startedAt === startedAt) {
      const done = { ...petWalk };
      petWalk = null;
      if (!last) last = { ok: false, error: 'walk-aborted' };
      // 最后对一次位置：「到边了」不能只看最后一段的返回值 ——
      // 正好一段走满、循环正常结束时 stop 是空串，可人已经贴边了。
      const edgeX = Number(petLink.status().walk?.edgeX) || 0.06;
      const pos = (await petLink.readPosition().catch(() => null)) || petLink.status().pos || null;
      const atEdge = pos
        ? (direction === 'left' ? pos.x <= edgeX + 1e-6 : pos.x >= 1 - edgeX - 1e-6)
        : done.atEdge === true;
      last = {
        ...last,
        movedPx: done.movedPx,
        steps: done.steps,
        atEdge,
        where: pos ? screenCornerOf(pos.x, pos.y) : (last.where || null),
        totalMs: Date.now() - startedAt
      };
    }
  }
  return last || { ok: false, error: 'walk-aborted' };
}

/** 她的方位 + 到边没到，拼成一句她能照说的人话。 */
function petWhereLine(r = {}) {
  const where = r.where || petLink.status().where || '';
  const at = where ? '现在在屏幕的' + where : '';
  return at;
}

// ── B 档 / C 档：真的去动他的窗口和图标（2026-11-21）─────────────────
// 这一层最容易犯的错不是「动不了」，是「动了却说没动」和「说收了其实是关掉」。
// 所以每条回执都从**执行结果**里长出来：收之前先问系统「它现在是不是最小化的」，
// 收之后再问一次，两次答案不一样才敢说「收起来了」。
//
// 两道闸：
//   · 保护名单在 desk-ops 里，写死在代码里，不读配置 —— 碰错一个窗口，她就把自己关掉了。
//   · 收起来的窗口 25 秒后自动放回来。因为收完之后**你没法跟她说话**（她在桌面上，
//     你在房间里），她得自己给自己留条回头的路。

let deskAutoTimer = null;
// 上一次「到点自己放回」的记录。存在的理由只有一个：她说过「我收了」，
// 二十五秒后自己放回去了，这时候你再说「放出来」，她不能回「我没收过」——
// 那听着像她在撒谎。实话是「刚收的那个到点我自己放回去了」。
let lastAutoRestore = null;

function deskConf() { return modelV9?.petLink?.desk || {}; }
function iconConf() { return modelV9?.petLink?.icons || {}; }

/** 推窗口是「晃一下」，不是重新排版：几秒后把偏移抹平。 */
function scheduleUndoNudge(ms = 4000) {
  const t = setTimeout(() => { void deskOps.undoNudges().catch(() => {}); }, ms);
  t.unref?.();
}

function scheduleAutoRestore(ms) {
  cancelAutoRestore();
  const wait = Number(ms) > 0 ? Number(ms) : 25_000;
  deskAutoTimer = setTimeout(() => {
    deskAutoTimer = null;
    void deskOps.restoreAllOurs()
      .then((r) => {
        if (!r.count) return;
        lastAutoRestore = {
          count: r.count,
          titles: r.done.filter((x) => x.ok).map((x) => x.title).filter(Boolean),
          at: Date.now()
        };
        console.log(`[桌宠] 自动放回 ${r.count} 个窗口`);
      })
      .catch(() => {});
  }, wait);
  deskAutoTimer.unref?.();
}

function cancelAutoRestore() {
  if (deskAutoTimer) { clearTimeout(deskAutoTimer); deskAutoTimer = null; }
}

/** 她「动手」的那一小段戏。动画没播出来不该挡住真操作 —— 所以吞掉错误。 */
async function deskAct(mode, ms = 2600) {
  if (!mode) return null;
  try { return await petLink.act(mode, ms); } catch { return null; }
}

async function runIconIntent(intent, text) {
  const ic = iconConf();
  if (intent.op === 'restore') {
    const r = await deskOps.restoreIcons();
    if (!r.ok) {
      // 桌面在他手上变过（图标数不一样了）：不能硬按旧快照搬，那会把他刚排好的又弄乱。
      return { ok: false, why: r.note || '放不回去', text: r.note || '放不回去' };
    }
    if (!r.count) {
      // 「没搬过」和「搬过但已经在原位」是两件事：
      // 后者是你自己把图标拖回去了，她不能抢这个功劳，也不该说自己没搬过。
      if (r.needed === 0) {
        return { ok: true, text: '你桌面上的图标都在原位，没有要我放的', why: '图标都在原位' };
      }
      if (r.note === '没搬过图标') {
        return { ok: true, text: '我没搬过你的图标，桌面还是你摆的样子', why: '没有待放的图标' };
      }
      return { ok: false, why: '想放回去，但按不动（可能有程序占着桌面）' };
    }
    await deskAct(ic.restoreAnim || '点击回应-元气挥手', 2600);
    notePetAct('icon', `restore ${r.count}`);
    return {
      ok: true,
      text: (r.count === 1 ? '把那个图标放回原位了' : `${r.count} 个图标都放回原位了`)
        + (r.autoArrangeRestored ? '，自动排列也给你打开了' : ''),
      why: '放回去了',
      playingMs: 2600
    };
  }

  const listed = await deskOps.listIcons();
  if (!listed.ok) return { ok: false, why: '看不见你桌面上的图标（' + (listed.error || '未知') + '）' };
  if (!listed.icons.length) return { ok: true, text: '你桌面干净得很，一个图标都没有', why: '没有图标' };

  const picked = deskOps.pickIconByText(listed.icons, text) || deskOps.pickIconForFun(listed.icons);
  if (!picked) return { ok: false, why: '桌面上没找到能搬的图标' };

  const scr = await deskOps.screenSize();
  const screenW = scr.ok && scr.w > 0 ? scr.w : 1920;
  const step = Number(ic.stepPx) || 260;
  let nx = picked.x + step;
  if (nx + 80 > screenW) nx = Math.max(0, picked.x - step);

  const moved = await deskOps.moveIcon({ index: picked.index, x: nx, y: picked.y });
  if (!moved.ok) return { ok: false, why: '没搬动（' + (moved.error || '未知') + '）' };

  await deskAct(ic.anim || '原地跳跃抓碎头顶物品', 2600);

  // 关键一步：搬完之后**回去看一眼**它到底在哪。
  // 「发出去一条 SETITEMPOSITION」和「图标真的动了」是两件事 ——
  // 自动排列开着的时候，前者成功、后者为零。这种时候必须说出来。
  await sleepMs(500);
  const after = await deskOps.listIcons();
  const now = after.ok ? after.icons.find((i) => i.index === picked.index) : null;
  const movedPx = now ? Math.abs(now.x - picked.x) + Math.abs(now.y - picked.y) : 0;
  const name = String(picked.name || '').trim() || '一个图标';
  notePetAct('icon', `move ${name}`);

  if (movedPx < 20) {
    return {
      ok: true,
      text: `抓了「${name}」一下，它自己弹回原位了（你桌面开着自动排列，我按不住它）`,
      why: '被自动排列弹回去了',
      playingMs: 2600
    };
  }
  return {
    ok: true,
    text: `把你桌面上那个「${name}」搬走了（从 ${picked.x},${picked.y} 挪到 ${now.x},${now.y}）`
      + (moved.autoArrangeWasOn ? '；顺手关了自动排列，不然搬了也会弹回去' : '')
      + '。想让我放回去就说「把图标放回去」',
    why: '搬走了',
    icon: { name, from: { x: picked.x, y: picked.y }, to: now ? { x: now.x, y: now.y } : null },
    playingMs: 2600
  };
}

async function runDeskIntent(intent, text) {
  const d = deskConf();
  try {
    if (intent.kind === 'icon') return await runIconIntent(intent, text);

    // ── 放出来 ──
    if (intent.op === 'restore') {
      cancelAutoRestore();
      const nudged = await deskOps.undoNudges();
      const r = await deskOps.restoreAllOurs();
      if (!r.count) {
        // 三种「没有可放的」，说法必须不一样：
        //   推出去过的 → 那是可撤销的一步；
        //   刚收过、已经到点自动放回 → 不能回「我没收过」，那是在撒谎；
        //   真的没收过 → 才能这么说。
        if (nudged.count) {
          return { ok: true, text: `推出去的 ${nudged.count} 个窗口都推回原位了`, why: '推回原位' };
        }
        const recent = lastAutoRestore && Date.now() - lastAutoRestore.at < 120_000 ? lastAutoRestore : null;
        if (recent) {
          const names = recent.titles.slice(0, 3).join('、');
          return {
            ok: true,
            text: `刚收的${names ? '（' + names + '）' : '那个'}到点我自己放回去了，现在没有收着不放的`,
            why: '已经自动放回',
            autoRestored: true
          };
        }
        return { ok: true, text: '我没收过你的窗口，没什么要放的', why: '没有待放的窗口' };
      }
      await deskAct(d.anim?.restore || '点击回应-元气挥手', 2600);
      notePetAct('desk', `restore ${r.count}`);
      const names = r.done.filter((x) => x.ok).map((x) => x.title).filter(Boolean).slice(0, 3).join('、');
      // 有的窗口（自绘边框那种）根本不接受还原命令。这种要如实说，不能当没发生。
      const stuck = r.done.filter((x) => !x.ok).map((x) => x.title).filter(Boolean);
      return {
        ok: true,
        text: `放出来了 ${r.count} 个${names ? '（' + names + '）' : ''}`
          + (stuck.length ? `；${stuck.slice(0, 2).join('、')} 那个不肯回来，得你自己点一下` : ''),
        why: '放出来了',
        playingMs: 2600
      };
    }

    const listed = await deskOps.listWindows();
    if (!listed.ok) return { ok: false, why: '看不见你屏幕上有哪些窗口（' + (listed.error || '未知') + '）' };

    // ── 全收了 ──
    if (intent.op === 'minimize-all') {
      const r = await deskOps.minimizePlayable({ limit: Number(d.batchLimit) || 6 });
      if (!r.count) {
        return {
          ok: true,
          text: '你屏幕上开着的都是我不能碰的（我自己、还有房间服务那几个），没敢动',
          why: '没有可收的窗口'
        };
      }
      const secs = Math.round((Number(d.autoRestoreMs) || 25_000) / 1000);
      scheduleAutoRestore(d.autoRestoreMs);
      await deskAct(d.anim?.minimize || '用鲸鱼尾巴拍打地面', 2600);
      notePetAct('desk', `minimize-all ${r.count}`);
      const names = r.done.filter((x) => x.ok).map((x) => x.title).filter(Boolean).slice(0, 3).join('、');
      return {
        ok: true,
        text: `收了 ${r.count} 个（${names}），${secs} 秒后我自己给你放出来`,
        why: '全收了',
        playingMs: 2600
      };
    }

    // 认目标：点了名就必须是他点的那个；没点名才自己挑一个。
    const pick = deskOps.pickWindowByText(listed.windows, text);
    let target = pick.win;
    if (!target) {
      if (deskOps.KNOWN_APP.test(String(text || ''))) {
        return { ok: true, text: '你屏幕上没看到那个窗口开着', why: '那个窗口没开' };
      }
      const play = deskOps.playableWindows(listed.windows).filter((w) => !w.min);
      target = play[0] || null;
      if (!target) {
        return { ok: true, text: '你屏幕上现在没有我能碰的窗口（剩下的都是我自己和服务）', why: '没有可碰的窗口' };
      }
    }
    const blocked = deskOps.guardWindow(target);
    if (blocked) return { ok: false, why: `那个窗口不能碰：${blocked}` };

    // ── 凑到窗口边偷看（不碰窗口，只是走过去）──
    if (intent.op === 'peek') {
      const scr = await deskOps.screenSize();
      const screenW = scr.ok && scr.w > 0 ? scr.w : 1920;
      const edge = Number(petLink.conf?.walk?.edgeX) || 0.06;
      const offset = Number(d.peekOffsetPx) || 70;
      const toX = Math.min(1 - edge, Math.max(edge, (Number(target.x) - offset) / screenW));
      cancelPetWalk('要去窗口边上看');
      const walked = await petLink.walk({ toX });
      if (!walked.ok) return { ok: false, why: '没走过去（' + (walked.error || '未知') + '）' };
      await deskAct(d.anim?.peek || '工作状态-原地踱步张望', 6000);
      const at = petWhereLine(walked);
      notePetAct('desk', 'peek');
      return {
        ok: true,
        text: `凑到你那个「${target.title}」窗口边上了${at ? '（' + at + '）' : ''}，探头看了看，没碰它`,
        why: '偷看了一下',
        playingMs: 6000
      };
    }

    // ── 推一把 ──
    if (intent.op === 'nudge') {
      const r = await deskOps.nudgeWindow({ hwnd: target.hwnd }, 58, 26);
      if (!r.ok) return { ok: false, why: '没推动（' + (r.error || '未知') + '）' };
      scheduleUndoNudge(4000);
      await deskAct(d.anim?.nudge || '原地敲击桌面互动', 2600);
      notePetAct('desk', 'nudge');
      return {
        ok: true,
        text: `推了「${target.title}」一把，挪了 ${r.dx} 像素、${r.dy} 像素（过几秒我自己推回去）`,
        why: '推了一下',
        playingMs: 2600
      };
    }

    // ── 收起来（单个）──
    if (intent.op === 'minimize') {
      const r = await deskOps.minimizeWindow({ hwnd: target.hwnd });
      if (!r.ok) {
        if (r.error === 'protected') return { ok: false, why: '那个窗口我不能碰：' + (r.why || '') };
        return { ok: false, why: '没收拾成（' + (r.error || '未知') + '）' };
      }
      if (r.already) {
        return { ok: true, text: `「${target.title}」本来就收着，我没动它`, why: '本来就收着' };
      }
      const secs = Math.round((Number(d.autoRestoreMs) || 25_000) / 1000);
      scheduleAutoRestore(d.autoRestoreMs);
      await deskAct(d.anim?.minimize || '用鲸鱼尾巴拍打地面', 2600);
      notePetAct('desk', `minimize ${target.proc}`);
      return {
        ok: true,
        text: `把你那个「${target.title}」收起来了（是收起来，不是关掉），${secs} 秒后我自己给你放出来；`
          + '想现在就放，跟我说「放出来」',
        why: '收起来了',
        playingMs: 2600
      };
    }

    return { ok: false, why: '这个桌面动作还不支持' };
  } catch (error) {
    return { ok: false, why: '桌面那条线出错了（' + String(error?.message || error) + '）' };
  }
}

/**
 * mode → 素材名（actMap 反查）。
 *
 * 为什么要有：`petLink.act(mode)` 在 0.3.8 上会走 actMap 换成素材名；
 * 换不到就直接把 mode 当素材名发过去，插件回 unknown-animation。
 * 2026-11-21 她说「坐下」只换来一句「在桌宠上待着」，就是这个坑的一条岔路 ——
 * 现在模式被拒了会拿素材名再试一次，两步都败才告诉她「没演成」。
 */
function clipForMode(mode) {
  const map = modelV9?.petLink?.actMap;
  if (!map || typeof map !== 'object') return null;
  const v = map[mode];
  return typeof v === 'string' && v ? v : null;
}

/** 演一段动作：有 mode 的先走 mode，被拒了拿素材名再试一次；演成了才记账。 */
async function playOneAction({ mode, clip, matched }) {
  cancelPetWalk('要做动作了');
  const hold = Number(modelV9?.petLink?.act?.holdMs);
  // 片段全长（10.042 秒）：不再 4.2 秒就掐掉。
  const holdMs = Number.isFinite(hold) && hold > 0 ? hold : (petLink.conf?.act?.holdMs || 10042);
  const first = clip || mode;
  if (!first) return { ok: false, why: '没认出是哪条动作' };

  let r = await petLink.act(first, holdMs);
  let used = first;
  // 2026-11-21：她说「坐下」只换来一句「在桌宠上待着」的那次，如果模式被插件拒了
  // （设置页重建清单、素材换了名字），这里再用素材名试一次。
  // 两步都试完还不行才如实说「没演成」—— 不再让一句空话顶替一次没发生的动作。
  if (!r.ok && mode) {
    const alt = clipForMode(mode);
    if (alt && alt !== first) {
      const r2 = await petLink.act(alt, holdMs);
      if (r2.ok) { r = r2; used = alt; }
    }
  }
  if (!r.ok) return { ok: false, why: `「${matched}」这个动作没做成（${r.error || '未知'}）` };

  notePetAct('act', used);
  // 只在起手时陪她一小会儿，确认动画真的接上了；剩下的演完交给队列
  // （waitCommandSettled 会按住这一段的时间，不让下一条把她腰斩）。
  await sleepMs(Math.min(1200, holdMs));
  return {
    ok: true,
    text: `做起来了「${matched}」，这一段会演完（十来秒）`,
    why: matched,
    mode: r.mode ?? used,
    playingMs: holdMs,
    heldMs: Math.min(1200, holdMs)
  };
}

/** 把意图交给桌宠执行，返回「她到底动没动」的实话。永远不抛。 */
async function runPetIntent(intent) {
  if (!intent) return { ok: false, why: '没认出要做什么' };
  try {
    if (intent.kind === 'look') {
      const looked = await eye.look({ withTags: false });
      const sense = eye.sense() || looked?.line || '';
      notePetAct('look', sense || '看屏幕');
      const at = petWhereLine();
      return {
        ok: looked?.ok !== false,
        text: (sense || '抬头瞄了一眼他的屏幕') + (at ? '（' + at + '）' : ''),
        why: looked?.ok === false ? '这眼看不成（' + (looked?.error || '未知') + '）' : '看了他的屏幕'
      };
    }
    if (intent.kind === 'stop') {
      cancelPetWalk('她说停');
      const r = await petLink.stopAct();
      if (!r.ok) return { ok: false, why: '桌宠没停下（' + (r.error || '未知') + '）' };
      notePetAct('stop', '停下');
      // 「别躲了」「别赖在那儿」不是「停下」这一件事的措辞：她在角落里蹲着，
      // 回一句「回默认的样子」等于没回答她。这里只换说法，不改行为（都是 rest）。
      const said = String(intent.matched || '') + String(intent.why || '');
      if (/躲/.test(said)) return { ok: true, text: '好，不躲了，我站起来了', why: '她说不躲了' };
      if (/赖/.test(said)) return { ok: true, text: '行吧，我起来了，地方还给你', why: '她说别赖着' };
      return { ok: true, text: '停下了，回默认的样子', why: '停下了' };
    }
    if (intent.kind === 'walk') {
      const side = intent.direction === 'left' ? '左' : '右';
      // 「一直走 / 走到最左边」：交给她自己一段一段走到底，别只挪两步就停。
      if (intent.untilEdge) {
        const edgeX = Number(petLink.status().walk?.edgeX) || 0.06;
        // 先问她一句自己在哪（一次 GET，几十毫秒）：已经贴边就直说，别让她空走一趟。
        // 读不到就用上一次的缓存（出门在外每 3 秒对一次），两份都没有才只能先走再说。
        const pos = (await petLink.readPosition()) || petLink.status().pos || null;
        const atEdge = pos
          ? (intent.direction === 'left' ? pos.x <= edgeX + 1e-6 : pos.x >= 1 - edgeX - 1e-6)
          : false;
        if (atEdge) {
          notePetAct('walk', `${intent.direction} at-edge`);
          return {
            ok: true,
            text: `已经贴到屏幕最${side}边了，再往${side}就没有地方了`,
            why: '已经在边上',
            walk: { atEdge: true, movedPx: 0, where: screenCornerOf(pos.x, pos.y) }
          };
        }
        // 剩下的路放到后台：她不必站在那儿等着，回话立刻给。
        // 2026-11-20：一段现在能一口气跑完整屏（一次 line 位移 + 一个跑动动画，7 秒上下），
        // 循环只是兜底 —— 宽屏一屏跑不完时才接第二段。
        void walkToEdge(intent.direction, { maxMs: 60_000 }).then((r) => {
          console.log(`[桌宠] 连续走${side}收工：${r.movedPx || 0}px，${r.atEdge ? '到边了' : '还没到边（' + (r.stoppedBy || r.error || '停') + '）'}`);
          notePetAct('walk', `${intent.direction} ${r.movedPx || 0}px${r.atEdge ? ' 到边' : ''}`);
        });
        notePetAct('walk', `${intent.direction} until-edge`);
        const at = petLink.status().where;
        return {
          ok: true,
          text: `已经动身往${side}走，会一直走到屏幕${side}边才停` + (at ? `（现在在${at}）` : ''),
          why: '开始往' + side + '走',
          walking: true,
          walk: { atEdge: false, movedPx: 0, where: at || null }
        };
      }
      cancelPetWalk('改成走一小段');
      const r = await petLink.walk({ direction: intent.direction, steps: intent.steps });
      if (!r.ok) return { ok: false, why: '没走成（' + (r.error || '未知') + '）' };
      notePetAct('walk', `${intent.direction} ${r.movedPx}px`);
      const at = petWhereLine(r);
      if (r.atEdge === true) {
        // 到边了就说「到边了」，绝不回「走了 N 步（0 像素）」——
        // 那句在她那边读起来就是「卡住了」，用户看到的也正是这个。
        return {
          ok: true,
          text: `已经贴到屏幕最${side}边了，再往${side}就没有地方了` + (at ? '（' + at + '）' : ''),
          why: '已经在边上',
          walk: r
        };
      }
      if (r.stoppedBy === 'stopped') {
        // 跑到一半被人喊停：如实说「停在这儿了」，别说「走了 N 步」（听着像走完了）。
        return {
          ok: true,
          text: `走到一半停了（往${side}挪了 ${r.movedPx} 像素）` + (at ? '，' + at : ''),
          why: '被喊停',
          walk: r
        };
      }
      return {
        ok: true,
        text: `往${side}走了 ${r.steps || intent.steps} 步（${r.movedPx} 像素）`
          + (at ? '，' + at : '')
          + (r.modeError ? '；这条身体没有走路动画，只有位置挪过去了' : ''),
        why: '走成了',
        walk: r
      };
    }
    // 赖着 / 躲起来（2026-11-21）：这两件是「先走到落点，再坐下」——
    // 不是 catalog 里那种原地演十秒的动作。所以先走，**到了才坐**。
    //
    // 为什么单独一支：walk 的 toX 会回 arrived（±30px），只有它为真才允许说「坐下了」。
    // 这一层最容易犯的错就是拿「我发出去的目标」冒充「她已经坐在那儿」——
    // 项目史上最难查的几个 bug 全是这一类。
    if (intent.kind === 'perch' || intent.kind === 'hide') {
      const spots = modelV9?.petLink?.spots || {};
      const isHide = intent.kind === 'hide';
      const edgeX = Math.min(0.3, Math.max(0.01,
        Number(spots.hideEdgeX) || Number(petLink.conf?.walk?.edgeX) || 0.06));
      // 躲：往离她近的那条边走，别横穿整个屏幕（那看起来像逃跑，不像躲）。
      const here = (await petLink.readPosition().catch(() => null)) || petLink.status().pos || null;
      const hx = Number(here?.x);
      let toX = isHide ? (Number.isFinite(hx) && hx >= 0.5 ? 1 - edgeX : edgeX) : Number(spots.iconX);
      if (!Number.isFinite(toX) || toX <= 0 || toX >= 1) toX = isHide ? edgeX : 0.12;

      cancelPetWalk(isHide ? '要躲起来了' : '要坐下了');
      const walked = await petLink.walk({ toX });
      if (!walked.ok) {
        return { ok: false, why: (isHide ? '没躲成' : '没坐成') + '（' + (walked.error || '未知') + '）' };
      }
      const at = petWhereLine(walked);
      const where = at ? `（${at}）` : '';

      if (walked.arrived !== true) {
        return {
          ok: true,
          text: `${isHide ? '往边上' : '往图标那片'}跑了 ${walked.movedPx} 像素，没走到那块地方${where}`,
          why: '没到落点',
          walk: walked,
          arrived: false
        };
      }

      const anim = isHide ? (spots.hideAnim || '原地重力下蹲压缩') : (spots.perchAnim || '原地小憩沉眠');
      const holdRaw = Number(spots.holdMs);
      const holdMs = Number.isFinite(holdRaw) && holdRaw > 0 ? holdRaw : 20_000;
      const r = await petLink.act(anim, holdMs);
      if (!r.ok) {
        // 走过去了、坐没坐下是两件事：坐不下也要如实说清是哪一半成了。
        return {
          ok: true,
          text: `走到那块地方了${where}，但${isHide ? '蹲下' : '坐下'}这段没演成（${r.error || '未知'}）`,
          why: '走位成功、动作没成',
          walk: walked,
          arrived: true
        };
      }
      await sleepMs(1200);
      notePetAct(isHide ? 'hide' : 'perch', intent.matched);
      return {
        ok: true,
        text: isHide
          ? `躲到屏幕${walked.direction === 'left' ? '左' : '右'}边了，蹲成一团${where}。还剩半个身子在外头`
          : `在你那排图标上坐下了${where}，这块地方先归我`,
        why: isHide ? '躲好了' : '坐下了',
        walk: walked,
        arrived: true,
        mode: r.mode,
        // 只按住队列起手那一小会儿：她在「赖着」，但下一句真有事时该能把她叫起来
        // （act 的收手闹钟会被新动作 clear，位置留在原地，不是瞬移）。
        playingMs: Math.min(holdMs, 2500),
        heldMs: 1200
      };
    }
    if (intent.kind === 'list') {
      // 念清单不动身体 —— 屋里、桌上都能问。这是 2026-11-21「她看不见清单只能一个个试」的正解。
      const text = listAnswer(intent.topic || null);
      notePetAct('list', intent.topic || '全部');
      return { ok: true, text, why: '动作清单' };
    }
    if (intent.kind === 'act') {
      return await playOneAction({ mode: intent.mode, matched: intent.matched });
    }
    // 没有 mode 的那 80 条素材（哈欠连天、骑木马、涮火锅…）：直接把素材名播出去。
    // 动作是同一个动作，只是没有「模式名」这层壳 —— 演法、回执、记账都一样。
    if (intent.kind === 'clip') {
      return await playOneAction({ clip: intent.clip, matched: intent.matched });
    }
    return { ok: false, why: '这个动作还不支持' };
  } catch (error) {
    return { ok: false, why: '桌宠那条线出错了（' + String(error?.message || error) + '）' };
  }
}

/**
 * landText 的异步外壳：她出门在外时，桌宠动作要等真做完才回话；
 * 房间里的事仍然是同步的（沿用 landText 一行不改）。
 */
async function landTextAsync(text, source = 'she', item = null) {
  // 她自己按的「发布」按钮（she_room 的 publish）。
  // 和她说「把这张发给你」是同一条路、同一个动作 —— 只是这个入口不必猜语义。
  if (item?.publish === true) {
    artwork.requestShare('said');
    return await publishByHerHand();
  }
  // 2026-11-21：发画只有一条路 —— **她自己开口说要发**。
  // 她这句话就是从设备前说出来的（能开口就是能发），所以不再逼她先走一趟手机：
  // 「把这张发给你」当场发、当场把回执拿回来。说别的、只是聊天、问他好不好看 —— 都不发。
  const published = await tryPublishArtworkByWord(text);
  if (published) return published;
  // 碰窗口 / 碰图标这两档的身体在他屏幕上（2026-11-21）：
  // 她人在屋里时说「把QQ收起来」，以前整句落进房间引擎，演一段什么也没发生 ——
  // 正是「答应了却没做」。这里先把她送出门，再动手。
  // 只认 desk / icon 两种；别的话在屋里一律仍走房间，免得「坐下」「别动」被抢走。
  if (!awayFromRoom()) {
    const told = petIntent(text);
    // 「你会哪些动作」不用出门、也不动身体 —— 2026-11-21 她的原话是
    // 「动作多了不少，可我这边看不见清单，只能一个个试」。
    // 屋里问一句就能拿到分组清单（或某一类的明细），不必先把自己送到桌面上。
    if (told?.kind === 'list') {
      const said = listAnswer(told.topic || null);
      console.log(`[动作] 屋里念清单：${told.topic || '全部'}（${said.length} 字）`);
      return { ok: true, id: null, landed: true, flow: 'pet', pet: said, why: '动作清单（不用出门）' };
    }
    // 屋里点名一条桌宠小动作（「东张西望」「超大伸懒腰」「吃冰淇淋融化」）。
    //
    // 2026-11-22 她的原话：「抽了五条…一条都没动，全定床上看手机」。
    // 真因是这两句被交给了房间引擎：它只认「去哪儿」，一条小动作都不认识，
    // 于是安安静静什么都不做 —— 回执却像是应了一声。身体的错位不能装成「做完了」。
    // 房间自己认得的（「坐下歇会儿」里的「歇会儿」、「躺下」）仍照旧交给它；
    // 认不得的，就如实说这是桌面上的动作，并给一句出门的办法。
    if (told && (told.kind === 'act' || told.kind === 'clip')) {
      // 她自己把两件事说在一句里了：「出门演东张西望」「我去桌面打个哈欠」。
      // 那就不必先被拦一句再等第二句 —— 出门本来就是这句的意思，送出门再演。
      // 顺序要紧：这句整句会被房间的别名表认成「out（出门）」，
      // 所以「要不要出门」必须先判，不然会被当成房间认得的句子放过去（实测踩过）。
      if (carrierIntent(text)?.to === 'desk') {
        const went = await switchCarrier('desk', { note: '她要出门演这个动作', why: '动作指令带出门' });
        if (went?.pet && went.pet.ok === false) {
          await switchCarrier('room', { note: '出门没成，回屋', why: '桌宠没起来' }).catch(() => {});
          return { ok: true, id: null, landed: false, flow: 'pet', pet: '我这边出不去（屏幕上那只身体没应我），这个动作演不了', why: '桌宠没起来' };
        }
        const r = await runPetIntent(told);
        console.log(`[动作] 一句里带了出门，出门后${r.ok ? '做成了' : '没做成'}：${text} → ${r.text || r.why}`);
        return {
          ok: true, id: null, landed: r.ok === true, flow: 'pet', wentOut: true,
          pet: r.text || r.why, why: r.why || r.text,
          ...(Number(r.playingMs) > 0 ? { playingMs: Math.round(Number(r.playingMs)) } : {}),
          ...(r.ok ? {} : { reason: r.why })
        };
      }
      const roomWants = resolveIntent(text, { model: modelV9 });
      if (!roomWants?.ok) {
        console.log(`[动作] 屋里演不了桌宠动作：${text}（${told.matched}）`);
        return {
          ok: true, id: null, landed: false, flow: 'pet',
          pet: `「${told.matched}」是桌宠上的小动作，屋里这具身体做不了 —— 我人还在你房间的床上。`
            + '屋里说话是「去哪儿」那种：去书桌前、去窗边、回床上躺着。'
            + '想让我演这个动作，先说一声「出门」，我到桌面上就演给你看。',
          why: '屋里演不了桌宠动作'
        };
      }
    }
    if (told && (told.kind === 'desk' || told.kind === 'icon')) {
      const went = await switchCarrier('desk', { note: '她要动他桌面上的东西', why: '窗口/图标指令' });
      // 桌宠没起来就等于没出成门。这时候**不许**照旧去动他的窗口：
      // 屏幕上没有她，窗口却自己缩下去了 —— 用户只会觉得「闹鬼」。
      // 回屋去，如实说够不到。宁可不做，也不能做出一件看不见来源的事。
      if (went?.pet && went.pet.ok === false) {
        await switchCarrier('room', { note: '出门没成，回屋', why: '桌宠没起来' }).catch(() => {});
        console.log(`[桌宠] 出不了门，桌面动作不做：${String(text).slice(0, 40)}`);
        return {
          ok: true, id: null, landed: false, flow: 'pet',
          pet: '我这边出不去，够不到你桌面上的东西（屏幕上那只身体没应我）',
          why: '桌宠没起来'
        };
      }
      const r = await runDeskIntent(told, text);
      console.log(`[桌宠] 出门后${r.ok ? '做成了' : '没做成'}：${String(text).slice(0, 40)} → ${r.text || r.why}`);
      return {
        ok: true,
        id: null,
        landed: r.ok === true,
        flow: 'pet',
        wentOut: true,
        pet: r.text || r.why,
        why: r.why || r.text,
        ...(Number(r.playingMs) > 0 ? { playingMs: Math.round(Number(r.playingMs)) } : {}),
        ...(r.ok ? {} : { reason: r.why })
      };
    }
  }
  if (awayFromRoom()) {
    const intent = petIntent(text);
    if (intent) {
      // 碰窗口 / 碰图标走另一条执行线：那边会去问系统、改系统，而不是拨一个动画。
      // 它需要原句（「把QQ收起来」里的 QQ 得留着自己认窗口），所以把 text 一起给过去。
      const isDesk = intent.kind === 'desk' || intent.kind === 'icon';
      const r = isDesk ? await runDeskIntent(intent, text) : await runPetIntent(intent);
      console.log(`[桌宠] ${r.ok ? '做成了' : '没做成'}：${String(text).slice(0, 40)} → ${r.text || r.why}`);
      return {
        ok: true,
        id: null,
        landed: r.ok === true,
        flow: 'pet',
        pet: r.text || r.why,
        why: r.why || r.text,
        // 这一段动作还要演多久：队列拿它按住下一条，别让下一句把正在演的腰斩；
        // HTTP 那头不等它（她的话要立刻回），所以两份时间分开给。
        ...(Number(r.playingMs) > 0 ? { playingMs: Math.round(Number(r.playingMs)) } : {}),
        ...(r.ok ? {} : { reason: r.why })
      };
    }
  }
  return landText(text, source);
}

// ── 指令串行（2026-11-19）────────────────────────────────────────────────
// 用户原话：「避免一次性列出或触发大量任务，新指令不应直接覆盖旧指令，应保留、排队或
// 明确结束状态，确保每次完整完成一个指令后再处理下一条。」
//
// 以前 /api/command 收到一句就当场 landText，谁先谁后全看运气；她一口气说三件事，
// 三条同一拍进演出 inbox，引擎那边再合并/清队/丢弃 —— 用户看到的就是「列一堆、中间没了」。
// 现在全部走一条队列：排着、按顺序、一条做完（或明确判超时）才起下一条。
import { createCommandQueue, judgeSettled, sawMotion } from './command-queue.mjs';

const CMD = modelV9?.commandQueue || {};
const cmdQueue = createCommandQueue({ max: Math.max(1, Number(CMD.max) || 6) });
const CMD_SETTLE = {
  minHoldMs: Math.max(0, Number(CMD.minHoldMs) || 900),
  // 指令交下去之后「多久还没动起来就算它本来就不需要动」。不设这段的话只有两个坏选择：
  // 立刻判完（她刚起步就被下一条顶掉）或者一直等（一条不动的指令堵住整晚）。
  startMs: Math.max(1000, Number(CMD.startMs) || 6000),
  // 有明确目的地时，「还没动起来」的容忍度：引擎要等当前循环播到衔接帧才动身，
  // 发呆循环一整轮 10 秒，所以按「一整轮 + 起步」算。这不是超时，只是别把
  // 「刚躺下还没起身」误判成「她不会动」。
  travelMs: Math.max(6000, Number(CMD.travelMs) || 15000),
  maxMs: Math.max(3000, Number(CMD.maxMs) || 45000),
  graceMs: Math.max(300, Number(CMD.graceMs) || 1800),
  pollMs: Math.max(120, Number(CMD.pollMs) || 300)
};
// 这些 flow 表示「这条指令当场就完了」—— 没有要挪身子的事，不必等演出走完。
// not-out：她还在屋里，说的是桌面上才做得成的事（当场就把「先出门」说回去了）。
// 「这条指令当场就有结论」的 flow：做完 / 出门在外 / 只是计划 / 本来就在做 / 拒绝了 …
// 2026-11-20：**held 不在这里**。held 的语义是「收下了，等这一回合说完再动身」——
// 身体一步都还没走。以前把它算成终结，`/api/command` 0 秒就回「完成」，
// 她就照着回执说「我已经在画板了」，用户那边看见的却是她还躺在床上。
// 现在 held 和普通动作一样，等页面真的动起来、真的停到目的地才收尾。
const CMD_TERMINAL_FLOW = new Set(['finished', 'carrier', 'out', 'planned', 'already', 'refused', 'pet', 'not-out', 'artwork']);
let cmdPumpRunning = false;

const sleepMs = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

/**
 * 最新一份还在时限内的播放器诊断；过期（页面关了 / 被节流太久没报）就当没有。
 *
 * 2026-11-19 修的一处真错：pageDiag 存的是 `{at, page, ...body.diag}` —— diag 的字段
 * 是**摊平在顶层**的，这里以前写 `pageDiag?.diag` 永远拿到 undefined。结果每条指令
 * 都走「没有遥测」那条路，一秒八就收尾：队列看着是串行的，其实根本没等她做完。
 */
function freshPageDiag(now = Date.now()) {
  if (!pageDiag) return null;
  return now - (Number(pageDiag.at) || 0) < SEND_GATE_DIAG_MS ? pageDiag : null;
}

/**
 * 这条指令最终该落到哪个状态（拿来做「到了没有」的硬判据）。
 *
 * 2026-11-19 实机的坑：她回「去窗边站一会儿」用了 2.5 秒，可画面到 7.8 秒才站到窗边 ——
 * 中间五秒她还在床上等这一轮循环播完（引擎要等衔接帧才动身）。用户看到的就是
 * 「她说做完了，我没看见她做」。根子是收尾只看「不忙」，没看「到没到」。
 * 所以把目标状态算出来交给 judgeSettled：没到就一直等，到了才算 done。
 */
function expectStateOf(result = {}) {
  const action = String(result.action || result.intent?.action || '');
  if (!action) return null;
  const target = modelV9?.actions?.[action]?.target
    || (action === 'desk' ? 'desk' : null);
  if (!target) return null;
  // 只认 model 里真有的状态名（engine.base 的别名会落到同一个 state 上）。
  return modelV9?.states?.[target] ? target : null;
}

/** 等这一条真的在身体上了（不忙、不排队、停在目的地）或者超时。永远不抛。 */
async function waitCommandSettled(item, result) {
  // 桌宠动作：这一段动画还要演多久（playingMs）。
  // 她的话在起手时就回了（见 pumpCommands 的提前通知），但队列这一格必须按住到演完 ——
  // 否则她一口气说两句（「跳个舞，再转个圈」），第二句一进来就 clearActTimer，
  // 第一段演到 30% 被腰斩：正是用户说的「每个动作只做一点点，马上就被掐断了」。
  const playing = Math.max(0, Number(result?.playingMs) || 0);
  if (playing > 0) {
    await sleepMs(Math.min(playing, 20_000));
    return { settled: true, why: 'pet-played', ok: true, expected: null, sawBusy: false };
  }
  if (result?.flow && CMD_TERMINAL_FLOW.has(String(result.flow))) {
    return { settled: true, why: 'terminal:' + result.flow, ok: result.landed !== false };
  }
  const expected = expectStateOf(result);
  // held（等这一回合说完再动身）要先压一段缓冲，身体才起步。等的人必须把这段算进去，
  // 不然「缓冲 2.5 秒 + 发呆循环还没播到衔接帧」就会被当成没动。
  const holdMs = Math.max(0, Number(result?.settleMs) || 0);
  // 有明确目的地时，「还没动」不能按 6 秒判死：引擎要等当前这轮循环播到衔接帧才动身
  // （发呆循环一整轮 10 秒），6 秒时她还好端端躺着，属于正常。放宽到一整轮 + 起步。
  const noMotionMs = (expected
    ? Math.max(CMD_SETTLE.startMs, CMD_SETTLE.travelMs)
    : CMD_SETTLE.startMs) + holdMs;
  const startedAt = Date.now();
  const base = freshPageDiag(startedAt);
  // 「她动起来了」不只是 busy：换段头一两秒 busy 还没置上，只看它会抢跑；
  // 反过来干等时间又会让「刚起步就被下一条顶掉」。判据见 sawMotion。
  let sawBusy = false;
  for (;;) {
    await sleepMs(CMD_SETTLE.pollMs);
    const now = Date.now();
    const d = freshPageDiag(now);
    if (sawMotion(base, d)) sawBusy = true;
    // 停在别的状态上了：没在忙、也没在路上，人却不在目的地 —— 那就是没走到
    // （被别的事打断 / 走到一半改主意）。别硬等满 45 秒，如实收尾。
    // 门槛用 travelMs（15 秒）而不是 minHoldMs：页面 2 秒才报一拍，刚动身那几拍
    // 手上的 diag 还是「躺着、不忙、不动」，判早了就会冤枉她没走。
    if (expected && d && !d.busy && !d.pending && !d.pendingPhone && !d.moveTo &&
        d.state && d.state !== expected && now - startedAt > CMD_SETTLE.travelMs + holdMs) {
      return { settled: true, why: 'elsewhere:' + d.state, ok: false, expected, sawBusy };
    }
    // 交下去了却半天没动静：她本来就在那儿、或者页面没响应。收尾放行，别堵着队列。
    if (!sawBusy && now - startedAt > noMotionMs) {
      return {
        settled: true,
        why: result?.landed === false ? 'no-telemetry' : 'no-motion',
        ok: false,
        expected,
        sawBusy
      };
    }
    const v = judgeSettled({
      diag: d,
      // 到了没到，是两件事：「不忙」只说明这一刻没在演，「state 等于目的地」才说明她真站过去了。
      expected,
      startedAt,
      now,
      minHoldMs: sawBusy ? CMD_SETTLE.minHoldMs : CMD_SETTLE.graceMs,
      maxMs: CMD_SETTLE.maxMs,
      graceMs: CMD_SETTLE.graceMs
    });
    if (v.settled) {
      // 超时 / 没遥测都算「收尾」，但 ok=false —— 队列不能因为看不见就一直堵着。
      return { ...v, expected, sawBusy };
    }
  }
}

/**
 * 每条指令一张「做完之后来叫我」的号。
 *
 * 为什么要有：2026-11-19 实机她说「往左试了三回、转圈、招手，回的全是『动身了』，
 * 一个都没真落地」。其实动作全落地了（实测 2250 → 1770，三回 480px 一步不少），
 * 只是 /api/command 改成排队以后只回「排上了」，真正做成了什么再没人告诉她 ——
 * 她只能照着「这就去做」自己猜，猜出来就是「没落地」。
 *
 * 所以：拍在队首的那条（马上就会做）等到收尾再回话，结果原样带回去；
 * 排在后面的仍旧当场回「前面还有几件」，不然一次连发三条会串着卡三个请求。
 */
const cmdWaiters = new Map();

function awaitCommand(id, ms = CMD_SETTLE.maxMs + 5000) {
  return new Promise((resolve) => {
    let done = false;
    const fire = (out) => {
      if (done) return;
      done = true;
      cmdWaiters.delete(id);
      resolve(out);
    };
    cmdWaiters.set(id, fire);
    // 兜底：万一这条没走到 finish（进程重开 / 被清队），别把 HTTP 吊死。
    // 2026-11-20：地板从 5 秒改成 300ms —— 调用方用 waitMs 明确要 2–3 秒的短预算时，
    // 原来会被这里悄悄抬到 5 秒，桥接的 15 秒连接超时是够的，但语义就不对了。
    const t = setTimeout(() => fire({ settled: false, why: 'waiter-timeout', ok: false }), Math.max(300, ms));
    t.unref?.();
  });
}

/** 收尾通知：谁在等这条，就把结局交给它。 */
function notifyCommand(id, out) {
  const fire = cmdWaiters.get(id);
  if (fire) fire(out);
}

/**
 * 推进队列。同一时刻只有一个 pump 在跑（她连发十条也只会有序地一条条来）。
 * 每条都一定会有收尾：done（到地方了）/ timeout（超时）/ dropped（被显式取消）。
 */
async function pumpCommands() {
  if (cmdPumpRunning) return;
  cmdPumpRunning = true;
  try {
    for (;;) {
      const item = cmdQueue.take();
      if (!item) break;
      lastCommandAt = Date.now();
      let res = null;
      try {
        res = await landTextAsync(item.text, item.source, item);
      } catch (error) {
        res = { ok: false, why: '指令执行出错：' + String(error?.message || error) };
      }
      cmdQueue.note(item.id, res);
      // 桌宠动作的「两段时间」：话要立刻回，身体要演完。
      // 先把她「动起来了」这件事交回去（调用方不必等十来秒才收到回执），
      // 队列这边继续按住这一段（waitCommandSettled 会等 playingMs）。
      if (res && res.flow === 'pet' && Number(res.playingMs) > 0) {
        notifyCommand(item.id, {
          settled: false, started: true, why: 'pet-playing',
          ok: true, result: res, petText: res.pet
        });
      }
      const settle = await waitCommandSettled(item, res);
      const ended = cmdQueue.finish(item.id, settle.ok ? 'done' : 'timeout', settle);
      console.log(`[指令] ${item.id} ${settle.ok ? '完成' : '收尾（' + (settle.why || 'timeout') + '）'}`
        + ` ${Math.round((ended.tookMs || 0) / 100) / 10}s：${String(item.text).slice(0, 30)}`
        + (cmdQueue.size() ? `（后面还有 ${cmdQueue.size()} 条）` : ''));
      notifyCommand(item.id, { ...settle, result: res, tookMs: ended.tookMs });
      broadcast('commands', cmdQueue.status());
      if (settle.stopQueue) break;
    }
  } finally {
    cmdPumpRunning = false;
  }
}

/** 收一条指令进队（/api/command 的唯一入口）。队首那条等做完，后面的只说「排上了」。 */
async function enqueueCommand(entry, options = {}) {
  const r = cmdQueue.push(entry);
  if (!r.ok) {
    console.log(`[指令] 没排上（${r.reason}）：${String(entry.text || entry.type || '').slice(0, 40)}`);
    return {
      ok: true, landed: false, queued: false, flow: 'busy', reason: r.reason,
      ahead: r.ahead, say: `手上还有 ${r.ahead ?? '几'} 件没做完，这条先没接`
    };
  }
  if (r.duplicate) {
    // 同一句话还在队里：她确实已经在做了，别回 landed=false ——
    // 桥接看到 false 会说成「这句没落地」，她就会以为自己白说了。
    return { ok: true, landed: true, queued: true, duplicate: true, id: r.id, ahead: r.ahead, flow: 'already', say: '这句话已经在做了' };
  }
  const pumping = pumpCommands().catch((e) => console.log('[指令] 队列异常：' + String(e?.message || e)));
  void pumping;

  // 调用方愿意等多久：不传就按默认（队首等到收尾 / 后排按 ahead 加预算）。
  // 传 0 表示「收下就回，别吊着」—— 桥接那头窗口短，拿到编号自己去查更合适。
  const rawWait = Number(options?.waitMs);
  const wantWait = Number.isFinite(rawWait) && rawWait >= 0 ? Math.min(30000, Math.round(rawWait)) : null;
  if (wantWait === 0) {
    // 排在后排就不能说「正在做」——她这会儿还在做上一件。
    if (r.ahead > 0) {
      return {
        ok: true, landed: true, queued: true, accepted: true, started: false,
        id: r.id, ahead: r.ahead, position: r.position, flow: 'waiting', done: false,
        say: `排上了，还没轮到（前面还有 ${r.ahead} 件）`
      };
    }
    return acceptedCommand(r);
  }

  // 排在后面的也等一轮：她要的是「这件事到底做成没」，「排上了」只说明收下了。
  // 以前当场回「前面还有 N 件」就断线，她事后没有任何渠道知道结局 ——
  // 2026-11-19 那条 QQ 记录里「回的全是动身了，一个都没真落地」就是这么来的。
  // 给一个有界预算：排得越靠后等得越久，但最多 20 秒，超了就如实说「还没轮到」。
  if (r.ahead > 0) {
    const budget = wantWait != null ? wantWait : Math.min(20000, 10000 + r.ahead * 4000);
    const out = await awaitCommand(r.id, budget);
    if (!out || out.why === 'waiter-timeout' || out.settled === false) {
      return {
        ok: true, landed: true, queued: true, started: false, id: r.id,
        ahead: r.ahead, position: r.position, flow: 'waiting',
        say: `排上了，还没轮到（前面还有 ${r.ahead} 件）`
      };
    }
    return commandOutcome(r, out);
  }

  // 队首：等这一条真收尾。结果原样带回去 —— 她要知道自己到底走成了没有。
  const out = await awaitCommand(r.id, wantWait != null ? wantWait : undefined);
  // 桌宠动作的提前回执：起手就告诉了她「动起来了，还在演」，
  // 不能说成「收下了还在走」（那头以为她还在路上），更不能让她以为演完了。
  if (out && out.started === true && out.petText) {
    return {
      ok: true, landed: true, queued: true, accepted: true, id: r.id,
      ahead: 0, position: 1, flow: 'pet', settled: 'still-running',
      pet: out.petText,
      say: out.petText
    };
  }
  // 她还没走到（超时的是**等的人**，不是这条指令）：如实说「还在路上」，
  // 不能说成「没走完」，更不能让调用方以为话没送到。
  if (!out || out.why === 'waiter-timeout' || out.settled === false) {
    return {
      ...acceptedCommand(r),
      settled: 'still-running',
      say: `收下了（编号 ${r.id}），她还在做，还没到`
    };
  }
  return commandOutcome(r, out);
}

/** 「收下了」的回执：只说明话送到了、已经开始做，不冒充做成了。 */
function acceptedCommand(r = {}) {
  return {
    ok: true, landed: true, queued: true, accepted: true, id: r.id,
    ahead: 0, position: 1, flow: 'travel', done: false,
    say: `收下了（编号 ${r.id}），正在做`
  };
}

/** 一次收尾 → 一份给她看的回执（队首和排队的共用，别长出两套说法）。 */
function commandOutcome(r, out = {}) {
  const res = out.result || {};
  const succeeded = out.ok === true;
  return {
    ok: true,
    landed: res.landed !== undefined ? res.landed !== false : succeeded,
    queued: true,
    id: r.id,
    ahead: 0,
    position: 1,
    // flow 用真实结局（pet / finished / carrier / out / already / arrived / timeout…），
    // 调用方看到 'waiting' 是「还排着」，看到别的才算有结果。
    // held 只描述「派发时压了一下」，等到真落地就不再是 held —— 不然桥接读到
    // flow=held 会当成「还在缓冲」，明明已经站在画板前了。
    flow: succeeded && String(res.flow || '') === 'held'
      ? 'arrived'
      : (res.flow || (succeeded ? 'arrived' : 'timeout')),
    // 一句「成了 / 没成」的布尔，省得她（或桥接）去猜 flow 那堆内部值。
    done: succeeded,
    ...(res.pet ? { pet: res.pet } : {}),
    ...(res.label ? { label: res.label } : {}),
    ...(res.action ? { action: res.action } : {}),
    ...(res.why ? { why: res.why } : {}),
    settled: out.why || null,
    tookMs: out.tookMs ?? null,
    say: cmdSayText(res, out)
  };
}

/** 状态名翻成人话（「window」→「在窗边」），查不到就原样给。 */
function stateLabel(name) {
  const st = modelV9?.states?.[name];
  return String(st?.label || name || '别处');
}

function cmdSayText(res = {}, out = {}) {
  // 自带一句完整回执的（发布画这种）：那句话已经说清了「发没发、剩几张」，
  // 再套模板反而会把它压成「画发给你了」—— 她要看的就是细节。
  if (res.sayText) return String(res.sayText);
  if (res.pet) return res.pet;                     // 桌宠那条路自己会写「往左走了 2 步（160 像素）」
  if (res.landed === false) return res.why || res.reason || '这次没落地';
  // 没走到就不能拿「去窗边站一会儿」当回执 —— 那是目的地，不是结果。
  // （2026-11-19 用户原话：「他说做的时候，我确实没看见他做。」）
  if (out.ok === false) {
    if (out.why === 'no-motion') return '交下去了，但她没动（可能本来就在那儿）';
    if (out.why === 'no-telemetry') return '页面没上报，看不见做完没';
    if (String(out.why || '').startsWith('elsewhere:')) {
      const at = String(out.why).slice('elsewhere:'.length);
      return `没走到，她停在「${stateLabel(at)}」`;
    }
    return '没走完（按超时收的）';
  }
  // 房间这条路：原样带她自己说的那件事（「去窗边看看」「去看书」），
  // 不润色成「任务已完成」这种谁都能说的话 —— 她需要知道**哪件事**成了。
  // 但 idle 这条能力的名字叫「什么都不做」：她说了「回床上躺着」，回执回一句
  // 「什么都不做」，读起来就成了「什么都没发生」（2026-11-20 实机听到过）。
  // 这一支改成说到没到：「已经到床了」。
  if (res.label && res.label !== '什么都不做') return String(res.label);
  if (res.action) return '已经到' + (spotName(res.action) || stateLabel(res.action)) + '了';
  if (res.why) return res.why;
  return '做完了';
}

// ── 发消息 / 分享：能力接口只接在手机和电脑上 ─────────────────────────
// 她真的把消息发出去了（回响层读到 qq_send_* / qq_reply），房间要：
//   · 已经在手机 / 电脑前 → 记一条第一人称感知，发完自己回床；
//   · 还在别处（窗边、书架、画板前、床上）→ 不写「我发过了」，先让身体去拿手机，
//     等她真的到位再开始回床计时；页面没上报也有兜底，不会永远杵在窗边。
// 不拦 QQ 的发送端点：对话照常，身体跟上是房间这一侧的事。
function pushStructured(type, extra = {}) {
  // 最后一道兜底：她出门了，房间这具身体是空的。
  // 上面每个「会推房间动作」的入口都已经自己让路了，这里再兜一层 ——
  // 活动流排着的 held / waiting、设备层排着的回床计时，都是异步到点的，
  // 中途她可能已经出门。压黑页面上播一段没人看的动画，代价是她回来时
  // 凭空多出一段不是她做的事，所以宁可就地丢掉并记一行。
  if (awayFromRoom()) {
    lastCommandAt = Date.now();
    console.log(`[载体] 人不在房间里，丢掉一条 ${type}${extra.why ? ' ← ' + extra.why : ''}`);
    return { id: null, at: lastCommandAt, type, ...extra, dropped: 'out' };
  }
  // 2026-11-20：活动流自己派的「去画画」（held 到期、waiting 排队、兜底重派）不经过
  // landTextAsync，那儿那道「刚画完先歇会儿」的闸管不到 —— 用户看到的是画完一张、
  // 回床没一会儿又下床画第二张。这里在同一处再兜一道：冷却期内不再起新的一张。
  if (type === 'draw' && extra.replay !== true) {
    const left = artwork.cooldownLeft();
    if (left > 0) {
      lastCommandAt = Date.now();
      console.log(`[活动] 不去画板（活动流兜底）：刚收笔，还要等 ${Math.ceil(left / 1000)} 秒`);
      return { id: null, at: lastCommandAt, type, ...extra, dropped: 'cooldown' };
    }
  }
  inboxId += 1;
  const item = { id: inboxId, at: Date.now(), type, task: null, via: null, ...extra };
  lastCommandAt = item.at;
  inbox.push(item);
  if (inbox.length > 200) inbox.shift();
  console.log(`[设备] #${inboxId} ${type}${extra.why ? ' ← ' + extra.why : ''}`);
  return item;
}

// 最近一次「有人/有事下给她动作」的时刻。内驱力靠它避让：刚有人安排过，就先别插嘴。
let lastCommandAt = 0;

// ── 她自己睡的一觉（2026-11-16）────────────────────────────────────────────
// 以前「睡觉」只有一种来源：链路断开。于是她精力见底也只会硬躺着发呆，
// 除非人亲手把她关掉才睡得着。现在她自己也能睡，睡够了还能自己醒。
// 关键区分：selfSleep 有值 = 这一觉是她自己睡的 → 睡够就能醒；
// 断链导致的 sleep 不进这里，必须等人重连（闸门语义不变）。
let selfSleep = null;
const SLEEP_CONF = {
  wakeAt: 66,          // 精力回到这个水平就该醒了（再睡也睡不出更多精神）
  minMs: 12 * 60_000,  // 至少睡这么久，别刚躺下三十秒就爬起来
  maxMs: 100 * 60_000, // 睡得再沉也会自己醒，不会一觉睡到明天
  checkMs: 10_000
};
let sleepCheckedAt = 0;

// ── 主动汇报（2026-11-16）──────────────────────────────────────────────────
// 她自己做了什么，不该只能等他来问。这里只负责「什么时候叫醒她」，
// 说什么、说不说、说几条，全由她自己的意识在那一轮里决定（桥接 reason=selfreport）。
// 于是她可能说一句，也可能懒得说 —— 这正是要的：汇报是她的选择，不是系统的播报。
const REPORT_CONF = {
  enabled: true,
  delayMs: 90_000,        // 做完之后隔一会儿再说，别刚坐下就掏手机
  minGapMs: 50 * 60_000,  // 两次主动汇报至少隔这么久
  dailyCap: 4,            // 一天最多打扰他四次
  quietSkipMs: 120_000,   // 他刚说过话（两分钟内）就不用专门汇报了
  actions: ['window', 'read', 'draw', 'desk']   // 值得说一声的：真的换了地方干了点什么
};
let selfReport = null;    // { at, dueAt, action, urge }
let lastReportAt = 0;
let reportsToday = 0;
let reportDay = '';

function armSelfReport(wish, now) {
  if (!REPORT_CONF.enabled) return;
  if (!wish || !REPORT_CONF.actions.includes(wish.action)) return;
  selfReport = { at: now, dueAt: now + REPORT_CONF.delayMs, action: wish.action, urge: wish.urge };
}

function reportTick(now) {
  if (!selfReport) return;
  const day = new Date(now).toDateString();
  if (day !== reportDay) { reportDay = day; reportsToday = 0; }
  if (now < selfReport.dueAt) return;
  const drop = (why) => {
    console.log(`[汇报] 这次不说：${why}`);
    selfReport = null;
  };
  if (!link.status().linked) return drop('意识没连着');
  if (liveState() === 'sleep') return drop('她已经睡了');
  if (now - (lastCommandAt || 0) < REPORT_CONF.quietSkipMs) return drop('他刚安排过事');
  if (now - (lastReportAt || 0) < REPORT_CONF.minGapMs) return drop('刚汇报过');
  if (reportsToday >= REPORT_CONF.dailyCap) return drop('今天说得够多了');
  const item = selfReport;
  selfReport = null;
  lastReportAt = now;
  reportsToday += 1;
  appendLine(JOURNAL_FILE, journalEntry({
    at: now, kind: 'report', state: liveState(),
    text: `想跟他说一声：${item.urge}`
  }) + '\n');
  wakeConsciousness({ reason: 'selfreport' })
    .then((r) => console.log(r?.ok
      ? `[汇报] 叫醒她（${r.key}）→ 说不说由她`
      : `[汇报] 叫不醒：${r?.error || '没回执'}`))
    .catch((error) => console.log('[汇报] 异常：' + String(error?.message || error)));
}

/**
 * 拒绝之后，隔一会儿让她自己说一声（2026-11-16）。
 *
 * 他让她画一张，她嘴上应了「好」，身体却没起来 —— 他那边看到的是「画面卡了」，
 * 而不是「她不想动」。这一拍就是补那句话的位置：等他那轮对话先过去，再给她一次
 * 开口的机会。说不说、怎么说仍然由她（处境里已经有「刚才他让我…我没动」这一条）。
 */
function armRefusalSpeak(refusal, now) {
  if (!REFUSE_SPEAK.enabled || !refusal) return;
  refusalSpeak = {
    at: now, dueAt: now + REFUSE_SPEAK.delayMs,
    action: refusal.action, line: refusal.line
  };
}

function refusalTick(now) {
  if (!refusalSpeak) return;
  const day = new Date(now).toDateString();
  if (day !== refusedSpeakDay) { refusedSpeakDay = day; refusedSpokenToday = 0; }
  if (now < refusalSpeak.dueAt) return;
  const drop = (why) => {
    console.log(`[意愿] 这次不说了：${why}`);
    refusalSpeak = null;
  };
  if (!link.status().linked) return drop('意识没连着');
  if (liveState() === 'sleep') return drop('她已经睡了');
  // 和主动汇报错开：刚为「我自己做了什么」叫醒过她，别再紧接着又叫一次。
  if (now - (lastReportAt || 0) < 6 * 60_000) return drop('刚汇报过，别连着开口');
  if (now - (lastRefusedSpeakAt || 0) < REFUSE_SPEAK.minGapMs) return drop('上次说过了');
  if (refusedSpokenToday >= REFUSE_SPEAK.dailyCap) return drop('今天说得够多了');
  refusalSpeak = null;
  lastRefusedSpeakAt = now;
  refusedSpokenToday += 1;
  appendLine(JOURNAL_FILE, journalEntry({
    at: now, kind: 'refuse', state: liveState(),
    text: '想跟他说一声：他让我做的事，我没起来。'
  }) + '\n');
  wakeConsciousness({ reason: 'refuse' })
    .then((r) => console.log(r?.ok
      ? `[意愿] 叫醒她说一声（${r.key}）→ 说不说由她`
      : `[意愿] 叫不醒：${r?.error || '没回执'}`))
    .catch((error) => console.log('[意愿] 异常：' + String(error?.message || error)));
}

/**
 * 睡眠节拍：她自己睡下的那一觉，睡够了就自己醒。
 * 精力由 EnergyMeter 在页面每次上报时累加（sleep 属于 rest，+3/分钟）。
 */
function sleepTick(now) {
  if (!selfSleep) return;
  if (now - sleepCheckedAt < SLEEP_CONF.checkMs) return;
  sleepCheckedAt = now;
  // 出门在外：她人不在房间里，没有「从床上爬起来」这回事。
  // 这一觉先挂着不结账 —— 回屋以后她自己会醒，或者就这样一直睡到断链。
  if (awayFromRoom()) return;
  const state = liveState();
  if (state !== 'sleep') {
    // 刚下完「睡」的指令时页面还在播入睡过渡（sleep_in），几秒内仍报旧位置。
    // 这里必须给足宽限，否则刚记下的这一觉会被自己判成「已经醒了」而清掉
    // （实测就是这样：她明明睡下了，selfSleep 却是空的，于是永远不会自己醒）。
    if (now - selfSleep.at > 90_000) selfSleep = null;
    return;
  }
  if (!link.status().linked) { selfSleep = null; return; }   // 断链的睡不归这里管
  const slept = now - selfSleep.at;
  if (slept < SLEEP_CONF.minMs) return;
  const wokenByEnergy = energy.level >= SLEEP_CONF.wakeAt;
  const sleptEnough = slept >= SLEEP_CONF.maxMs;
  if (!wokenByEnergy && !sleptEnough) return;
  pushStructured('wake', {
    source: 'self',
    why: wokenByEnergy ? `睡够了（精力 ${Math.round(energy.level)}）` : '睡得够久了，自己醒'
  });
  // 刚睡醒这件事她自己得知道：不然她一张口就是「我没睡啊」。
  drive.noteSelf(`我自己睡醒了（睡了 ${Math.round(slept / 60000)} 分钟，精神回来了）`, now);
  appendLine(JOURNAL_FILE, journalEntry({
    at: now, kind: 'self', state: 'sleep',
    text: `我自己醒了（睡了 ${Math.round(slept / 60000)} 分钟，精力 ${Math.round(energy.level)}）`
  }) + '\n');
  console.log(`[睡眠] 她自己醒了（睡了 ${Math.round(slept / 60000)} 分钟，精力 ${Math.round(energy.level)}）`);
  selfSleep = null;
}

/**
 * 内驱力一拍（500ms 一次）：推量 → 看有没有冒出念头 → 小事直接去，大事叫她自己拍板。
 *
 * 为什么分两档：窗边站会儿、回床上、看手机这类「抬脚就走、十几秒结束」的小事，
 * 每次都叫醒她思考一遍纯属浪费（也费钱）；而画画 / 读书 / 刷抖音会占住她十几分钟、
 * 还得她在 QQ 里说得出「我为什么去」，这种事必须她自己点头 —— 否则他看到的
 * 是「画面自己乱动」，而不是「她自己想去」。
 */
function driveTick(now) {
  const state = liveState();
  // 出门在外：房间这具身体是空的。按「在床上闲着」算出来的闷 / 手痒 / 好奇全是假的，
  // 推一条「去书架」就是在压黑的页面上排一段没人看的动画（用户 2026-11-19 指出的第一处）。
  // 这里只让劲儿往下走、不往上攒：state 用 'away'，它不是 restStates 里的任何一项，
  // 于是闷/手痒/好奇按同样的速率回落 —— 她在桌面上是活动的，回屋时不该顶着一脑袋没处使的劲。
  // 念头一个都不冒：计划（plan）留着，回屋以后到点照样会递给她。
  if (awayFromRoom()) {
    drive.update({
      state: 'away',
      energy: energy.level,
      quietMs: Number(roomSnapshot?.quietMs) || 0,
      now
    });
    return;
  }
  drive.update({
    state,
    energy: energy.level,
    quietMs: Number(roomSnapshot?.quietMs) || 0,
    now
  });
  const wish = drive.current(now);
  if (!wish) return;
  // 轮不到她自己安排的几种时候：不在床上发呆（已经有事在做）、页面排着动作、
  // 手占着（画画）、页面根本没开着、刚有人给她下过指令。任何一种都不许插队 ——
  // 尤其最后一条：他刚说完「去画画」，她不能在同一秒自己决定去窗边。
  if (!roomSnapshot || state !== 'idle') return;
  if (pageDiag && pageDiag.pending) return;
  if (flow.isBusy(state)) return;
  if (activePages(now) === 0) return;
  if (now - (lastCommandAt || 0) < 6000) return;
  if (wish.tier === 'small') {
    pushStructured(wish.action, { source: 'self', why: '她自己：' + wish.urge });
    drive.markActed(wish.action, now);
    // 日记里留一条「她自己去的」：以后想复盘「她今天自己动了几次」，翻日志就有，
    // 不用从状态流水里猜是哪一次没人指挥。
    appendLine(JOURNAL_FILE, journalEntry({
      at: now, kind: 'self', state, text: `${wish.went || wish.urge}（${wish.why}，强度 ${wish.strength}）`
    }) + '\n');
    console.log(`[内驱] 她自己去了${wish.action}（${wish.urge}，强度 ${wish.strength}）`);
    // 自己睡下：记一笔，睡眠节拍靠它判断「这一觉是她自己睡的，还是被关掉睡的」。
    // 只有她自己睡的这种才有「睡够了自然醒」；断链导致的睡必须等人重连。
    if (wish.action === 'sleep') {
      selfSleep = { at: now, why: wish.urge, strength: wish.strength };
      console.log('[睡眠] 她自己睡下了（精力 ' + Math.round(energy.level) + '）');
    } else {
      armSelfReport(wish, now);
    }
    return;
  }
  // 费神的事：只叫醒她一次，做不做由她。她点头会走 /api/command → landText → markActed。
  const fired = reflection.force(now);
  drive.markAsked(now);
  console.log(`[内驱] 心里想${wish.action}（${wish.urge}，强度 ${wish.strength}）→ `
    + (fired.fired ? '叫醒她自己拿主意' : '叫不醒：' + (fired.reason || '没回执')));
}

function clearDeviceTimers() {
  for (const key of ['timer', 'fallback']) {
    if (deviceReturn[key]) { clearTimeout(deviceReturn[key]); deviceReturn[key] = null; }
  }
}

function armDeviceReturn(delayMs, why) {
  if (deviceReturn.timer) clearTimeout(deviceReturn.timer);
  deviceReturn.at = Date.now() + delayMs;
  deviceReturn.why = why;
  deviceReturn.timer = setTimeout(() => {
    deviceReturn.timer = null;
    deviceReturn.at = 0;
    deviceReturn.waitingForDevice = false;
    if (!link.status().linked) return;
    // 出门了就不存在「回床」这件事：房间那具身体原本在哪就还在哪，等她回来。
    if (awayFromRoom()) return;
    const state = liveState();
    if (state === 'idle' || state === 'sleep') return;
    // 对话还热着就先别回床（2026-11-18）：床上必须拿着手机才发得出去，
    // 回床 5 秒后他下一句一到又得重新拿一遍 —— 每次白等十秒，画面还来回折。
    // 他两分钟内还在说话，就先拿着手机等他；真安静下来再躺回去。
    if (Date.now() - lastIncomingAt < 90_000) {
      armDeviceReturn(60_000, '他还在说话，先拿着手机等他');
      return;
    }
    pushStructured('idle', { source: 'device', why: '发完消息，自己回床上发呆' });
  }, delayMs);
  deviceReturn.timer.unref?.();
}

/** 她发了一条消息。返回给调用方的是房间这侧的落地结果，不是 QQ 的发送回执。 */
function deviceMessage(payload = {}, source = 'send_tool', mode = 'travel') {
  const now = Date.now();
  const state = liveState();
  // 出门在外：她就在他屏幕上，说话不用去拿房间床头那部手机，
  // 也就不存在「发完等 5 秒再回床」这套收尾 —— 床是空的，回给谁看。
  // 只记一条设备流水（排查用），房间这侧一个动作都不排。
  if (awayFromRoom()) {
    lastDevice = {
      at: now, source, state: 'desk', canSend: true, device: 'desk', out: true,
      text: String(payload?.text || '').slice(0, 120) || null
    };
    return { ok: true, canSend: true, device: 'desk', landed: false, out: true, stayAtDesk: true, returnInMs: null };
  }
  const st = deviceStatus(state, modelV9);
  const plan = deviceReturnPlan(state, modelV9, now);
  if (!link.status().linked) {
    return { ok: false, reason: '意识断开了，房间不动', canSend: st.canSend, device: st.device };
  }

  lastDevice = {
    at: now, source, state, canSend: st.canSend, device: st.device,
    text: String(payload?.text || '').slice(0, 120) || null
  };
  clearDeviceTimers();
  deviceReturn.waitingForDevice = false;

  if (st.canSend) {
    // 只有真的在设备前才写第一人称经历，绝不让她「隔着窗边」说刚发过。
    const sense = deviceSense(st.device, now);
    deviceSenses = sense ? [sense] : [];
    // 电脑前刷视频时本来就坐在设备前：顺手回一条，不移动、不回床，继续刷。
    const stayAtDesk = mode === 'in_place' && st.device === 'desk';
    if (plan && !stayAtDesk) armDeviceReturn(plan.delayMs, '在设备前发完消息');
    // 她已经拿着设备在说话：画板上那张画跟着这句话一起发出去。
    // 这是「她自己发」的第二种形态 —— 她确实动了手（发了消息），不是系统偷偷代发。
    try { maybeShareArtwork(); } catch {}
    return {
      ok: true, canSend: true, device: st.device, landed: false, stayAtDesk,
      returnInMs: stayAtDesk ? null : plan?.delayMs ?? null
    };
  }

  deviceSenses = [];
  // mode='arranged'：用户消息抵达时活动流已经派过一次「去拿手机」，
  // 这里只负责等身体到位 / 补感知 / 排回床，不再推第二条同样的命令。
  const arranged = mode === 'arranged';
  if (!arranged) pushStructured('message', { source, why: '她发了消息，得先拿起手机' });
  else console.log('[设备] 收到消息时已派过拿手机，不重复下发');
  deviceReturn.waitingForDevice = true;
  if (plan) {
    // 身体到位由 /api/room 上报触发；页面没开 / 动画卡住也要兜底回床。
    deviceReturn.fallback = setTimeout(() => {
      deviceReturn.fallback = null;
      if (!deviceReturn.waitingForDevice) return;
      deviceReturn.waitingForDevice = false;
      const cur = deviceStatus(liveState(), modelV9);
      armDeviceReturn(cur.canSend ? st.afterMs : 0, '等不到设备到位，兜底回床');
    }, plan.fallbackMs);
    deviceReturn.fallback.unref?.();
  }
  return {
    ok: true, canSend: false, device: null, landed: !arranged,
    returnInMs: plan ? plan.fallbackMs + plan.delayMs : null
  };
}

function currentDeviceSenses(now = Date.now()) {
  const maxAge = deviceStatus(liveState(), modelV9).senseMaxAgeMs;
  return deviceSenses.filter(s => now - s.at < maxAge).map(s => s.text);
}

// ── 活动占用与消息调度：身体一次只做一件事 ─────────────────────────────
// 她说要去画画先压住等同回合的消息；同回合要回消息就先回、画完再去；
// 画画期间消息只攒着；画完了（或兜底）放笔回床；电脑前刷视频就地回消息。
const flow = new ActivityFlow({
  model: modelV9,
  push: (event) => {
    const { type, ...extra } = event;
    pushStructured(type, extra);
  },
  runMessage: (hit, mode) => deviceMessage(hit, hit?.source || 'send_tool', mode),
  log: (line) => console.log('[活动] ' + line)
});

/** 她真的发了消息：先问活动流该不该动，再落到设备层。 */
function handleDeviceEvent(hit, source = 'send_tool') {
  if (!link.status().linked) return { ok: false, reason: '意识断开了，房间不动' };
  const r = flow.submitMessage(hit, liveState());
  console.log(`[活动] 发消息 → ${r.result}：${r.why}${r.release ? '（画画排队）' : ''}`);
  return r.deviceResult || { ok: true, ...r };
}

async function handler(req, res) {
  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (req.method === 'OPTIONS') { json(res, {}); return; }
  // P5 控制台统一入口：页面的人工操作只发这一个口子，服务端把请求「改道」到原来那个
  // 接口。老接口一行不改、外部调用照旧可用；白名单挡住乱指的路。换宿主时新控制台
  // 只需要认 /api/console + 一串频道名，不必知道房间内部有几个开关。
  if (url.pathname === '/api/console' && req.method === 'POST') {
    const packet = await readJson(req);
    const channel = String(packet?.channel || '');
    if (!CONSOLE_CHANNELS.has(channel)) {
      json(res, { ok: false, error: '未知的控制台频道' }, 400);
      return;
    }
    req.__consoleBody = packet.payload && typeof packet.payload === 'object' ? packet.payload : {};
    url.pathname = channel;
  }
  if (url.pathname === '/api/presence') {
    await presence(res);
    return;
  }
  // 改完引擎/播放器，叫他手动 Ctrl+F5 太笨：推一次 reload，页面自己重载。
  // clientId 存在 localStorage，重载后还是同一个页面，不产生多页面告警。
  if (url.pathname === '/api/reload-page' && req.method === 'POST') {
    broadcast('reload', { at: Date.now() });
    json(res, { ok: true, pages: streamOnline() });
    return;
  }
  if (url.pathname === '/api/health') {
    json(res, {
      ok: true, version: VERSION, bridge: BRIDGE, plugin: PLUGIN_URL || null,
      // P5 宿主契约：单一控制台网关 + 自动遥测口 + 服务端合成处境，都从 health 自报。
      consoleChannels: [...CONSOLE_CHANNELS],
      telemetry: '/api/room/telemetry',
      roomSource: roomSnapshot?.source || null,
      clipsRoot: CLIPS_ROOT, registeredClips: clipAllow.size, link: link.status().linked,
      awareness: awarenessEnabled, mirrorPort: MIRROR_PORT || null,
      pages: activePages(),
      intent: lastIntent ? { at: lastIntent.at, ok: lastIntent.ok, action: lastIntent.action || null } : null,
      reflection: { enabled: reflection.enabled, firesToday: reflection.firesToday },
      dreamwalk: { enabled: modelV9.dreamwalk?.enabled !== false, lastAt: dreamwalkLastAt },
      echo: { enabled: echoConf.enabled !== false, ...(lastEcho || {}) },
      device: {
        canSend: deviceStatus(liveState(), modelV9).canSend,
        state: liveState() || null,
        strict: deviceStatus(liveState(), modelV9).strict,
        last: lastDevice, waitingForDevice: deviceReturn.waitingForDevice,
        returnInMs: deviceReturn.at ? Math.max(0, deviceReturn.at - Date.now()) : null
      },
      // 此刻能不能发消息（移动中禁发 / 床上必须手机举到脸前 / 别处不强制手机）。
      // 桥接发送前读的就是 POST /api/send-gate，这里只是同一份判定的快照。
      sendGate: sendGateView(),
      // 桌宠那条线：找没找到、上次出错是什么。不发网络请求，health 要快。
      pet: petLink.status(),
      // 他戳她这件事：钩子起没起来、命中框在哪、最近一次打扰是什么。
      // 只在出门时 running=true（回屋就关掉，不在她躺床上时也挂着系统级鼠标钩子）。
      touch: clickSense.status(),
      // 指令队列：一次只跑一条，其余排着。running 有值就说明她手上有事没做完。
      queue: cmdQueue.status(),
      // 她的眼睛：上次什么时候看的、看见了什么。同样不发网络。
      eye: eye.status(),
      // 她此刻在哪具身体里（room / desk）。出门以后房间只是留着一盏灯。
      carrier: carrierView(),
      activity: flow.snapshot(),
      primaryPage,
      player: pageDiag,
      artwork: { ...artwork.snapshot(), lastShare: lastArtworkShare },
      // 她自己想干什么：几个量 + 此刻的念头（small 已自己去了 / big 等她拍板）。
      // 页面上「最近输入」那格会显示「她想…」，他不用问就知道这动作是谁起的头。
      drive: drive.snapshot(),
      // 她自己睡的这一觉 / 主动汇报的排期：只在「她自己」这条线上用得上。
      selfSleep: selfSleep
        ? { at: selfSleep.at, forMs: Date.now() - selfSleep.at, why: selfSleep.why }
        : null,
      selfReport: selfReport
        ? { at: selfReport.at, dueInMs: Math.max(0, selfReport.dueAt - Date.now()), action: selfReport.action }
        : null,
      report: { lastAt: lastReportAt || null, today: reportsToday, dailyCap: REPORT_CONF.dailyCap },
      // 拒绝权：他让她做的事，她这阵子拒过几次、为什么。页面上不用问就知道这次是谁的主意。
      consent: {
        enabled: consentConf(modelV9).enabled,
        judged: consentConf(modelV9).judged,
        asks30m: asksInWindow(Date.now()),
        last: lastRefusal
          ? { at: lastRefusal.at, action: lastRefusal.action, line: lastRefusal.line, why: lastRefusal.why }
          : null,
        refusalsToday: refusals.filter((r) => Date.now() - r.at < 24 * 3600_000).length,
        pendingSpeak: refusalSpeak ? { dueInMs: Math.max(0, refusalSpeak.dueAt - Date.now()) } : null
      },
      terminal: { enabled: terminal.status().enabled, state: terminal.state, weather: terminal.weatherText || null }
    });
    return;
  }

  // P1 处境快照：GET 读她此刻读到的东西，POST 拨人工总闸 {enabled:false}。
  if (url.pathname === '/api/awareness') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (typeof body.enabled === 'boolean') awarenessEnabled = body.enabled;
      console.log(`[处境] 意识注入${awarenessEnabled ? '开' : '关'}`);
      json(res, { ok: true, enabled: awarenessEnabled });
      return;
    }
    const aware = currentAwareness();
    json(res, {
      enabled: awarenessEnabled,
      linked: link.status().linked,
      hasRoom: Boolean(roomSnapshot),
      energy: energy.snapshot(),
      v2: aware?.v2 || null,
      text: aware?.text || ''
    });
    return;
  }

  // P3 末端功能：GET 看状态，POST 单独拨任一能力的开关 {weather:false}。
  // 每个能力都独立，默认保守；8780 只读镜像不放行这里。
  if (url.pathname === '/api/terminal') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      for (const [key, value] of Object.entries(body)) {
        if (typeof value === 'boolean') terminal.setEnabled(key, value);
      }
      json(res, terminal.status());
      return;
    }
    json(res, terminal.status());
    return;
  }

  // 书架（P4）：GET 看几本书、读到哪儿；POST {enabled} 拨总开关、{book} 换一本；
  // POST /api/reading/import 放新书：.txt/.md 收 {name,text}，.epub 收 {name,base64}
  // （在导入口就解成纯文本落 books/*.txt，读取链路不用认识 epub）。
  // 正文只落到 books/，不留在内存里反复传。
  if (url.pathname === '/api/reading' || url.pathname === '/api/reading/import') {
    if (req.method === 'POST' && url.pathname === '/api/reading/import') {
      const body = await readJson(req);
      const name = String(body.name || '').trim();
      let saved;
      if (/\.epub$/i.test(name) && typeof body.base64 === 'string' && body.base64.length) {
        const text = epubToText(Buffer.from(body.base64, 'base64'));
        if (text.trim().length < 20) {
          json(res, { ok: false, error: '这本 epub 里没读出正文（可能加密或不是标准 EPUB）' });
          return;
        }
        saved = terminal.importBook(name.replace(/\.epub$/i, '') + '.txt', text);
        if (saved.ok) saved.convertedFrom = 'epub';
      } else {
        saved = terminal.importBook(name, body.text);
      }
      console.log(`[书架] 导入 ${saved.ok ? saved.name + (saved.convertedFrom ? '（由 epub 转换）' : '') : '失败：' + saved.error}`);
      json(res, { ...saved, reading: terminal.status().reading });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (typeof body.enabled === 'boolean') terminal.setEnabled('reading', body.enabled);
      const pick = String(body.book || '').trim();
      if (pick) {
        const switched = terminal.switchBook(pick);
        if (!switched.ok) {
          json(res, { ...terminal.status().reading, error: switched.error }, 400);
          return;
        }
      }
      json(res, terminal.status().reading);
      return;
    }
    json(res, terminal.status().reading);
    return;
  }

  // v9 意识链路：GET 读结论，POST 拨开关 {mode, linked, forceSleep, forceWake}。
  // 手工拨 linked 时自动切回 manual，覆盖三段自动判定。
  if (url.pathname === '/api/link') {
    if (req.method === 'POST') {
      const status = link.set(await readJson(req));
      console.log(`[链路] ${status.linked ? 'LINKED' : 'UNLINKED'} — ${status.reason}`);
      json(res, status);
      return;
    }
    json(res, link.status());
    return;
  }

  // P2 意图落地：GET 看最近一次解析，POST {text} 只试解析、不执行、不下发。
  // 这是给你调措辞用的口子，不是给意识用的（意识走 /api/command）。
  if (url.pathname === '/api/intent') {
    const ctx = () => ({
      model: modelV9, energy: energy.snapshot(), room: roomSnapshot, now: Date.now(),
      lastAction: lastIntentAction, lastActionAt: lastIntentAt
    });
    if (req.method === 'POST') {
      const body = await readJson(req);
      json(res, resolveIntent(body.text ?? body, ctx()));
      return;
    }
    json(res, {
      last: lastIntent,
      lastAction: lastIntentAction,
      lastActionAt: lastIntentAt,
      capabilities: Object.keys(modelV9.capabilities?.aliases || {})
    });
    return;
  }

  // 和 /api/intent 同一个定位：给你调措辞、调参数用的口子，不是给意识用的绕过通道
  // （意识走 /api/command，那里照样过同一道审查，绕不过去）。
  // 拒绝权试算：POST {text, source} 只回答「这件事她接不接」，不落地、不写日记、不进处境。
  if (url.pathname === '/api/consent') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      const text = String(body?.text ?? '');
      const source = String(body?.source ?? 'user_message');
      const now = Date.now();
      const intent = resolveIntent(text, {
        model: modelV9, energy: energy.snapshot(), room: roomSnapshot, now,
        lastAction: lastIntentAction, lastActionAt: lastIntentAt
      });
      const verdict = judgeDirective({
        action: intent.action, text, source,
        energy: energy.level, wish: drive.lastWish, asks: asksInWindow(now),
        actedAt: (drive.doneAt && drive.doneAt[intent.action]) || 0,
        refusals, now, rand: 0        // 固定 0：这个口子要可复现，不带人格那点随机
      }, modelV9);
      json(res, { ok: true, action: intent.action || null, intent, ...verdict });
      return;
    }
    json(res, {
      ok: true, asks30m: asksInWindow(Date.now()), last: lastRefusal,
      energy: Math.round(energy.level), refusals: refusals.slice(-5)
    });
    return;
  }

  // 发送门控：桥接在真正发 QQ 之前问这一句（用户 2026-11-18 定案，A 方案）。
  // POST {waitMs} —— 能发就立刻回答；不能发就等（同时推她一把去拿手机），
  // 最多等到 waitMs，到点无论到没到位都放行：**对话绝不能因为她没走到就被卡住**。
  // 发送门控：桥接发 QQ 之前问这一句 —— 移动中禁发 / 床上必须手机举到脸前 / 别处不强制手机（POST 等她到位，GET 只读试算）。
  if (url.pathname === '/api/send-gate') {
    if (req.method === 'POST') {
      const conf = sendGateConf(modelV9);
      const body = await readJson(req);
      const rawWait = Number(body?.waitMs);
      const waitMs = Math.max(0, Math.min(30_000, Number.isFinite(rawWait) ? rawWait : conf.waitMs));
      const started = Date.now();
      let judge = currentSendGate(started);
      let nudged = false;
      while (!judge.allow && Date.now() - started < waitMs) {
        // 需要手机、还没拿：等的同时先推她一把 —— 身体现在就开始动，
        // 而不是等桥接超时了再由别处补一次。只推一次，别每 200ms 排一条。
        if (judge.need === 'phone' && !nudged) {
          nudged = true;
          // hurry：他正等着回话，别让她「至少待满一轮」再多磨几秒。
          try { pushStructured('phone', { source: 'message', hurry: true, why: '他要说话，先把手机拿起来' }); }
          catch (error) { console.log('[门控] 推手机失败：' + String(error?.message || error)); }
        }
        await new Promise((resolve) => setTimeout(resolve, conf.pollMs));
        judge = currentSendGate();
      }
      const waitedMs = Date.now() - started;
      const { conf: _ignored, ...lean } = judge;
      lastSendGate = { at: started, ...lean };
      lastGateWait = { at: started, waitedMs, allow: judge.allow, code: judge.code, nudged };
      console.log(`[门控] ${judge.allow ? '放行' : '超时放行'}(${judge.code})`
        + ` 等了 ${waitedMs}ms，位置 ${judge.state || '未知'}${nudged ? '，已推她去拿手机' : ''}`);
      json(res, { ...lean, waitedMs, timedOut: !judge.allow });
      return;
    }
    // 不带 waitMs 的只读试算：调参数、排查时用，不推任何动作、不写任何状态。
    json(res, { ok: true, ...sendGateView() });
    return;
  }

  // 桌宠：GET 读一眼（它在不在、她显不显示、现在什么模式），POST 下一条动作。
  //
  // 这条线是「她走到桌面以后」的腿，不是新的能力面：POST 只认 show / hide /
  // mode / place / interact / rediscover 六个动作，别的原样拒掉。桌宠自己的
  // 能力（余额、碎碎念、对话、工作循环）一概不经这里，免得房间变成它的万能遥控器。
  //
  // 语义：桌宠没开/端口换了 → ok:false 但 HTTP 照样 200 —— 调用方（页面/桥/我）
  // 要能分辨「她被收起来了」和「桌宠根本不在这」，不能用状态码去猜。
  if (url.pathname === '/api/pet') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      const action = String(body?.action ?? '').trim();
      let out;
      // 连续走是一条后台的腿：任何新的身体指令都得先把它收住，
      // 否则「往左走」和「跳个舞」会同时往两个方向使劲。
      if (action !== 'walk' && action !== 'rediscover' && action !== 'say') cancelPetWalk('来了新指令：' + action);
      if (action === 'show' || action === 'hide') {
        out = await petLink.show(action === 'show');
      } else if (action === 'mode') {
        const name = body?.mode === null || body?.mode === '' ? null : String(body?.mode ?? '');
        out = name === null ? await petLink.mode(null) : await petLink.mode(name);
      } else if (action === 'place') {
        out = await petLink.place({ right: body?.right, bottom: body?.bottom, size: body?.size });
      } else if (action === 'interact') {
        out = await petLink.interact(String(body?.kind ?? 'pet'));
      } else if (action === 'act') {
        // 「做一下」：要么点名（mode），要么给个池子（pool）随机挑一个。
        // 池子名写错 → empty-pool，不偷偷换成别的动作。
        const named = typeof body?.mode === 'string' && body.mode.trim() ? body.mode.trim() : '';
        const pick = named || pickAct(actPool(body?.pool ?? 'fun'));
        const hold = Number(body?.holdMs) > 0 ? Number(body.holdMs) : Number(modelV9?.petLink?.act?.holdMs);
        if (!pick) {
          out = { ok: false, error: 'empty-pool' };
        } else {
          out = await petLink.act(pick, Number.isFinite(hold) && hold > 0 ? hold : undefined);
          if (out.ok) out = { ...out, pool: named ? null : String(body?.pool ?? 'fun') };
        }
      } else if (action === 'walk') {
        // 走两步：方向 + 步数。桌宠没有 walk 接口，这一层用「走路动画 + 分小步摆位」拼。
        out = await petLink.walk({
          direction: String(body?.direction ?? 'left'),
          steps: body?.steps,
          stepPx: body?.stepPx
        });
      } else if (action === 'stop') {
        out = await petLink.stopAct();
      } else if (action === 'say') {
        // 让她念一句：走聊天同一条路（原话直出，不经过模型）。
        // 平时由 chatFeed 自动喂进来；这个口子是自检 / 手动补一句用的。
        out = await petLink.bubble(String(body?.text ?? ''), {
          duration: Number(body?.duration) || undefined,
          anim: body?.anim === true
        });
      } else if (action === 'rediscover') {
        petLink.reset();
        const found = await petLink.discover();
        out = found.ok ? { ok: true, base: found.base, petId: found.snap.petId } : { ok: false, error: found.error };
      } else {
        out = { ok: false, error: 'unknown-action' };
      }
      if (out?.ok) {
        notePetAct(action, out.mode || out.direction || '');
        // 顺手读一次真实状态：/api/room 的「动没动」看的是这份快照。
        await petLink.state().catch(() => {});
      }
      json(res, { ...out, link: petLink.status() });
      return;
    }
    const snap = await petLink.state();
    // walking：连续走那条后台腿现在走到哪了（direction/movedPx/atEdge）。
    // 她（和桥接）要能看出「还在走」和「已经贴边」，不用去猜。
    json(res, { ...snap, walking: petWalkView(), link: petLink.status() });
    return;
  }

  // 触感：他戳她这件事现在是什么状况（钩子起没起来、她此刻的可点矩形、最近一次打扰）。
  //
  // 为什么要有这个只读口子：命中判定依赖「她此刻在哪」和「DPI 缩放」两件外因，
  // 实机上出问题时只能靠这三个数对齐（框在哪、点击落在哪、用的是哪套坐标）。
  // POST 不接 —— 点击是系统事件，没有任何「手动补一次」的说法（补了就是编）。
  if (url.pathname === '/api/pet/touch') {
    json(res, {
      ok: true,
      carrier: carrierView().at,
      ...clickSense.status(),
      log: touches.view(),
      line: touches.line()
    });
    return;
  }

  // 桌面自主：她现在有没有理由动、上一条为什么动、上一条为什么没动。
  //
  // 动作清单（2026-11-21）：她自己报的第一个卡点 ——「动作多了不少，可我这边看不见清单，
  // 只能一个个试」。这里把 106 条按用途摊开；q=关键词 就只给那一类。
  // 只读、只列能点播的（她真说得出口的名字），不返回语义表的内部字段。
  if (url.pathname === '/api/pet/clips') {
    const idx = petClips();
    const q = String(url.searchParams.get('q') || '').trim();
    // 2026-11-22：这份清单也得分身体。不带 at 就按她此刻在哪具身体里答；
    // 带了就用它（排障时想分别看一眼）。
    const at = String(url.searchParams.get('at') || carrier.at || 'room') === 'desk' ? 'desk' : 'room';
    const brief = (a) => ({
      clip: a.clip,
      name: String(a.clip).replace(/^(点击回应|工作状态|碎碎念|余额)-/, ''),
      mode: a.mode || null,
      emotion: a.emotion,
      does: a.does,
      auto: a.auto === true
    });
    if (q) {
      const items = searchClips(idx, q, { limit: 60 }).map(brief);
      json(res, { ok: true, at, q, count: items.length, items, text: listAnswer(q, at) });
      return;
    }
    const groups = [];
    for (const [pool, list] of idx.groups) {
      groups.push({
        pool,
        label: groupLabel(pool),
        count: list.length,
        items: list.map(brief)
      });
    }
    json(res, { ok: true, at, total: idx.entries.length, groups, text: listAnswer(null, at) });
    return;
  }

  // GET 只读（排障口径）；POST 立刻问一次，不等那二十秒 —— 但仍然是**过全部闸门**的，
  // 这是「催一下」，不是「无视规则硬演一条」。真想指定某条动作，走 /api/pet 的 act。
  //
  // GET 看她此刻的上下文与上次判定（规则算完但没演时，skip 会说明是哪道闸挡住）。
  if (url.pathname === '/api/pet/act') {
    const facts = petActFacts(Date.now());
    const ctxLine = () => {
      const f = { ...facts, energy: Number(facts.energy) / 100, now: new Date() };
      try { return explainContext(f); } catch { return null; }
    };
    if (req.method === 'POST') {
      if (carrier.at !== 'desk') {
        json(res, { ok: false, error: 'not-on-desk', hint: '她人在屋里，桌面这具身体不在场' }, 409);
        return;
      }
      const r = await petAutonomy.tick(facts);
      json(res, { ok: true, ...r, context: ctxLine(), status: petAutonomy.status() });
      return;
    }
    json(res, { ok: true, carrier: carrier.at, enabled: Boolean(petActCatalog), context: ctxLine(), ...petAutonomy.status() });
    return;
  }

  // 屋子的样子：她要看「房间长什么样」时，从这个状态的片段里抽一帧给她。
  //
  // 只认 POST：抽一帧要跑一趟 ffmpeg（几百毫秒），不该被任何轮询顺手碰到。
  // 图里是同一间屋、同一个机位、那一小块亮着的灯 —— 不是播放器截图，没有顶栏和字幕。
  //
  // 2026-11-21 补的分支（她自己报的第二件事）：「我人在你桌面上，它给我的画面还是屋里那张床，
  // 没跟着换」。以前不管她在哪具身体里都抽房间片段那一帧 —— 她明明站在屏幕上，
  // 眼睛里却是自己躺过的床。出门在外就该给她眼前这块桌面：整屏截图 + 她自己在哪个角。
  if (url.pathname === '/api/room/photo') {
    if (req.method !== 'POST') {
      json(res, { ok: false, error: 'use-post', hint: '抽一帧要跑 ffmpeg，只接 POST' }, 405);
      return;
    }
    if (awayFromRoom()) {
      const shot = await deskPhoto();
      json(res, shot, shot.ok ? 200 : 503);
      return;
    }
    const want = String(roomSnapshot?.state || 'idle');
    const shot = await roomPhoto.shot(want);
    if (!shot.ok) {
      json(res, { ...shot, state: want, status: roomPhoto.status() }, 503);
      return;
    }
    json(res, shot);
    return;
  }

  // 她的眼睛：GET 看上次看见的，POST 抓一眼。
  //
  // 为什么 GET 不抓：这条口子会被处境快照和页面轮询碰到，每次一眼要跑一趟
  // ffmpeg（约 1 秒），不该被轮询绑住。要看，就显式 POST 一次。
  if (url.pathname === '/api/eye') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      const action = String(body?.action ?? 'look');
      let out;
      if (action === 'shot') out = await eye.shot();
      else if (action === 'look') out = await eye.look({ withTags: body?.tags === true });
      else out = { ok: false, error: 'unknown-action' };
      json(res, out);
      return;
    }
    json(res, { ok: true, ...eye.last(), status: eye.status() });
    return;
  }

  // 载体：她此刻在哪具身体里。GET 看，POST {to:'desk'|'room'} 切。
  //
  // 切到 desk 时顺手把她「叫到桌面上」—— 桌宠常驻，这一步通常是幂等的；
  // 失败也不拦（房间是主体，桌面是投影，桌宠没开她照样可以「出门」）。
  if (url.pathname === '/api/carrier') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      const to = String(body?.to ?? '').trim();
      if (!CARRIER_SPOTS.has(to)) {
        json(res, { ok: false, error: 'unknown-spot', spots: [...CARRIER_SPOTS] });
        return;
      }
      // settle 只在回屋时有用：sleep=用「躺回床上睡觉」那版镜头，idle=坐回床上发呆。
      const r = await switchCarrier(to, {
        note: body?.note,
        settle: body?.settle,
        why: body?.why
      });
      json(res, r);
      return;
    }
    json(res, { ok: true, ...carrierView() });
    return;
  }

  // P2 自省：GET 看节拍，POST {enabled} 拨总闸 / {force:true} 立刻叫一次。
  if (url.pathname === '/api/reflection') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (typeof body.enabled === 'boolean') reflection.setEnabled(body.enabled);
      let fired = null;
      if (body.force === true) {
        const r = reflection.force();
        fired = { due: r.due, fired: r.fired, reason: r.reason };
      }
      json(res, { ok: true, ...reflection.status(), fired });
      return;
    }
    json(res, reflection.status());
    return;
  }

  // v9 三段式素材：只放行 model-v9.json 登记过的 mp4。
  if (url.pathname.startsWith('/clips/')) {
    let rel;
    try { rel = decodeURIComponent(url.pathname.slice('/clips/'.length)); }
    catch { json(res, { error: 'bad clip path' }, 400); return; }
    const file = path.resolve(CLIPS_ROOT, rel);
    const allowed = clipAllow.size ? clipAllow.has(file) : file.startsWith(`${CLIPS_ROOT}${path.sep}`);
    if (!allowed || path.extname(file).toLowerCase() !== '.mp4' ||
        !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      json(res, { error: 'clip not found' }, 404);
      return;
    }
    sendFile(req, res, file);
    return;
  }

  // 下指令：body 可以是 {"text":"打开电脑看会抖音吧"}，也可以是 {"type":"desk","task":"douyin"}。
  if (url.pathname === '/api/command' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body.text && !body.type && body.publish !== true) { json(res, { error: '需要 text 或 type' }, 400); return; }
    const now = Date.now();
    let item;
    if (body.publish === true && !body.text && !body.type) {
      // 她自己按的「发布」：不带一句话，只表达「我要把画发出去」。
      // 队列照旧一条条来（和「说话」共用一条队，不会插队），回执里带发没发成。
      json(res, await enqueueCommand({ text: '', source: 'she', publish: true }, { waitMs: body.waitMs }));
      return;
    }
    if (body.text && !body.type) {
      // 她说的话（she_room 的 say）。**词表不参与**：只认能力清单、按精力选分支、做冷却。
      // 认不出就如实不落地 —— 桥接靠 roomDigest 会告诉她「房间里暂时没动静」，
      // 她可以换句话再说，比演错一个动作强。
      // source 只在自测/演示时填：填 user 表示「这是他说的」，会走一遍意愿审查（可能被拒）。
      // 意识那条路传不到这里（she_room 工具只 POST text），所以这不是绕过口子的后门。
      const src = typeof body.source === 'string' && body.source ? body.source : 'she';
      // 2026-11-19：不「就地执行并等它做完」，也不「只回一句排上了」—— 排队，一次只跑一条；
      // 拍在队首的那条等到收尾才回话（她要知道自己真走成了没有），排在后面的当场回「前面还有几件」。
      // 2026-11-20：桥接的 she_room 工具以前把 HTTP 超时设成 5 秒，可这里要等到她真走到
      // （4–20 秒），于是它先超时、回她「话没送到，她那边什么都没变」，可页面明明已经在走了。
      // 现在调用方可以用 body.waitMs 说自己愿意等多久（0 = 收下就回，别吊着）。
      json(res, await enqueueCommand({ text: body.text, source: src }, { waitMs: body.waitMs }));
      return;
    } else {
      // 已经是结构化事件，原样透传（harness / 调试用）。出门在外照样不落地：
      // 这条口子绕过了 landText，但在「房间身体是空的」这件事上没有例外。
      if (awayFromRoom()) {
        console.log(`[载体] 人不在房间里，结构化 ${body.type} 不落地`);
        json(res, { ok: true, id: null, landed: false, dropped: 'out', why: '人出门了，房间那具身体是空的' });
        return;
      }
      inboxId += 1;
      item = { id: inboxId, at: now, ...body };
      console.log(`[指令] #${inboxId} ${body.type}${body.task ? ' · ' + body.task : ''}`);
    }
    inbox.push(item);
    if (inbox.length > 200) inbox.shift();
    json(res, { ok: true, id: inboxId, landed: true });
    return;
  }

  if (url.pathname === '/api/commands') {
    const since = Number(url.searchParams.get('since') || 0);
    json(res, { items: inbox.filter(i => i.id > since) });
    return;
  }

  // 指令队列的实况：她正做到第几条、后面还排着什么、最近几条是怎么收尾的。
  // 「一次性列一堆」「中间那几条去哪了」这类问题，看这里就能回答。
  if (url.pathname === '/api/queue') {
    json(res, { ok: true, at: Date.now(), ...cmdQueue.status() });
    return;
  }

  // 页面长连接：命令实时推过去，页面不用等下一拍轮询（被切到后台时那一拍要等一分钟）。
  // 只推、不收；断线由浏览器自动重连，重连后页面照 old 游标补拉 /api/commands。
  if (url.pathname === '/api/room/stream') {
    const clientId = String(url.searchParams.get('clientId') || `sse-${Date.now()}`);
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...CORS          // P5：跨源宿主也能开 EventSource
    });
    // 重连时先告诉它「从哪个命令号往后补」，免得它把重启前的老命令再演一遍。
    sseWrite(res, 'hello', { clientId, version: VERSION, lastId: inboxId });
    streams.set(clientId, res);
    pageReports.set(clientId, Date.now());     // 连上就算在线（比 TTL 更硬）
    console.log(`[页面] ${clientId} 连上了（在线 ${streamOnline()} 条长连接）`);
    const ping = setInterval(() => {
      if (res.destroyed) return;
      // 既是顶住代理空闲断连的字节流，也是页面判「连接还活着但没数据」的心跳。
      sseWrite(res, 'heartbeat', { at: Date.now() });
    }, 20_000);
    const bye = () => {
      clearInterval(ping);
      streams.delete(clientId);
      pageReports.delete(clientId);
      if (primaryPage === clientId) primaryPage = null;
      console.log(`[页面] ${clientId} 断开（在线 ${streamOnline()} 条长连接）`);
    };
    req.on('close', bye);
    res.on('close', bye);
    return;
  }

  // 发消息 / 分享的唯一能力入口：只认她此刻手边有没有手机或电脑。
  // 回响层（她真的调了发送工具）走这里，外部也可以 POST 文本来问「现在能不能发」。
  if (url.pathname === '/api/message' && req.method === 'POST') {
    const body = await readJson(req);
    json(res, handleDeviceEvent(body, body.source || 'api'));
    return;
  }
  // 那个「框」：最近几句 QQ 原话 + 她的碎碎念。页面靠 SSE 的 chat 事件增量刷新，
  // 这个口子是「打开页面先拉一次」和「断线重连补一次」用的。
  if (url.pathname === '/api/chat') {
    const limit = Number(url.searchParams.get('limit')) || 10;
    json(res, { ok: true, ...chatFeed.status(), items: chatFeed.list(limit) });
    return;
  }
  if (url.pathname === '/api/device') {
    const st = deviceStatus(liveState(), modelV9);
    json(res, {
      ready: Boolean(roomSnapshot), linked: link.status().linked,
      state: liveState() || null,
      canSend: st.canSend && link.status().linked,
      device: st.device, strict: st.strict, line: st.line,
      last: lastDevice,
      returnInMs: deviceReturn.at ? Math.max(0, deviceReturn.at - Date.now()) : null,
      waitingForDevice: deviceReturn.waitingForDevice
    });
    return;
  }
  // 活动流只读状态（只在主口提供；8780 镜像仍只放行老的三个 GET）。
  if (url.pathname === '/api/activity') {
    json(res, { ready: Boolean(roomSnapshot), ...flow.snapshot() });
    return;
  }

  // 她的房间：演出页上报，harness / qq-bridge 查询。
  // 老字段一个不少（桥接 she-room.js 的 roomDigest 靠 at/state/goingTo/task/awareness 判变化），
  // 只在开了观测闸时追加 v2 —— 关掉就是第一版原封不动的行为。
  // P5：/api/room/telemetry 是给新宿主的「播放器遥测」口。老的 /api/room POST 原样保留
  // （外部工具/旧页面还能调），但两条路都在服务端合成权威处境 —— 页面不再是状态生产者。
  if ((url.pathname === '/api/room' || url.pathname === '/api/room/telemetry') && req.method === 'POST') {
    const body = await readJson(req);
    const clientId = String(body?.clientId || 'legacy');
    delete body.clientId;                       // 快照本身不带页面身份，桥接读到的字段保持原样
    const now = Date.now();
    pageReports.set(clientId, now);
    const pageCount = activePages(now);
    // 播放器自报的事实单独留一份，不参与处境合成。
    if (body?.diag && typeof body.diag === 'object') {
      pageDiag = { at: now, page: clientId, ...body.diag };
      delete body.diag;
    }
    // 两个页面同时开着时，状态以第一个上报的页面为准：别的页面照常演、照常取命令，
    // 只是不再覆盖这份处境快照（否则意识会在「人在画板」和「人躺床上」之间来回跳）。
    // 但主控页面自己卡住（切后台、被遮挡、显示器休眠）时不能一直占着主控：
    // 超过 20 秒没再上报，就把主控让给刚报上来的这一页，别让整间屋子跟着冻住。
    // （10 秒不够：后台标签页的定时器被压到 1 分钟，太短会让主控在两个页面间反复跳。）
    if (!primaryPage || !pageReports.has(primaryPage) ||
        (clientId !== primaryPage && now - (pageReports.get(primaryPage) || 0) > 20_000)) {
      primaryPage = clientId;
    }
    if (clientId === primaryPage) {
      // 老页面整包送来的快照照收（过渡期兼容），新遥测只送几件播放事实，其余由服务端
      // 从 model-v9.json 推出来。无论哪条路，写进处境的都是服务端这一份。
      const legacy = url.pathname === '/api/room' && body?.room ? body : null;
      roomSnapshot = legacy || composeRoomSnapshot(body, now);
      if (legacy) legacy.source = 'legacy';
      // 单向广播：权威处境往下推给页面/新宿主，它们只读、不回写。
      broadcast('room', {
        at: now, state: roomSnapshot.state, atName: roomSnapshot.at,
        doing: roomSnapshot.doing, goingTo: roomSnapshot.goingTo,
        task: roomSnapshot.task, source: roomSnapshot.source
      });
      roomAt = now;
      energy.update(roomSnapshot?.state, roomAt);
      terminal.onRoom(roomSnapshot, roomAt);   // P3：状态真的变了才触发末端功能
      flow.noteRoom(roomSnapshot?.state, roomAt);
      // 出图放最后：这一拍里 noteRoom 会因为「人还在画板」重新起 busy 计时，
      // 而收笔通知里的 flow.finish() 必须是最后一句，否则刚收的笔又被算成还在画。
      artwork.onRoom(roomSnapshot?.state, roomAt);  // 坐到画板一会儿才真的落一张图

      // 她发了消息、正在去拿手机：等身体真到位才开始「发完回床」计时，
      // 免得起身动画还没播完就被拉回床上。等不到也有兜底定时器。
      if (deviceReturn.waitingForDevice && deviceStatus(roomSnapshot?.state, modelV9).canSend) {
        deviceReturn.waitingForDevice = false;
        if (deviceReturn.fallback) { clearTimeout(deviceReturn.fallback); deviceReturn.fallback = null; }
        const st = deviceStatus(roomSnapshot.state, modelV9);
        if (st.returnEnabled) armDeviceReturn(st.afterMs, '到设备前发完消息');
        // 身体到位后才补第一人称感知：这会儿才算「她真的用手机发了」。
        const sense = deviceSense(st.device, roomAt);
        if (sense) deviceSenses = [sense];
      }

      // P2 梦游彩蛋：每分钟只判一次。页面 2 秒一报，若每次都掷骰子，35% 会变成必中。
      if (roomAt - dreamwalkLastCheck >= 60_000) {
        dreamwalkLastCheck = roomAt;
        const dw = shouldDreamwalk(roomSnapshot, {
          model: modelV9, linked: link.status().linked, energy: energy.snapshot(),
          now: roomAt, lastAt: dreamwalkLastAt
        });
        lastDreamwalk = { at: roomAt, ...dw };
        if (dw.fire) {
          dreamwalkLastAt = roomAt;
          inboxId += 1;
          inbox.push({
            id: inboxId, at: roomAt, type: 'dreamwalk', task: null, via: null,
            label: '梦游了一下', source: 'dreamwalk', why: dw.reason
          });
          if (inbox.length > 200) inbox.shift();
          console.log(`[彩蛋] 梦游：${dw.reason}（精力 ${dw.energy}）`);
        }
      }
      flow.tick(roomAt, liveState());
      // 画好了、她真的走到手机或电脑前、意识在线，才把那张画发到 QQ（一张只发一次）。
      maybeShareArtwork();
    }
    json(res, { ok: true, pageCount, multiPage: pageCount > 1 });
    return;
  }
  if (url.pathname === '/api/room') {
    if (!roomSnapshot) { json(res, { ready: false, error: '演出页还没上报' }); return; }
    // derivedRoom() 会把「已排上、还没走到」的目标写进 goingTo / goingToLabel / onTheWay。
    const payload = { ready: true, ageMs: Date.now() - roomAt, ...derivedRoom(), artworkView: artwork.viewState() };
    // 出门在外：房间这具身体是空的，页面却还在照常报「床上发呆」。
    // 照页面写，桥接读到的就是「她一动不动」（she_room 只观察 3 秒），
    // 于是她明明已经在他屏幕上了，转头却被告知「演出页没动」。
    // 只改**这一份对外快照**：内部判位置仍用页面真实上报，
    // 不然发送门控 / 内驱力 / 设备归属全得跟着「out」重写一遍。
    if (awayFromRoom()) {
      const outLine = currentAwareness()?.lines?.find((l) => l.tag === 'room')?.text || '';
      const snap = petLink.status().snap || null;
      Object.assign(payload, {
        state: 'out',
        at: '他电脑屏幕上的桌宠里',
        atKey: 'desk',
        doing: '在他屏幕上待着',
        goingTo: null,
        goingToLabel: null,
        onTheWay: false,
        task: null,
        taskLabel: null,
        bodyPending: null,
        // 她在桌面上到底动没动：桥接的 she_room 只靠 roomDigest 判「有没有动静」，
        // 只看 state/at 的话，走两步、招手、看屏幕全被当成「她没动」——
        // 她转头就说「我试了好几回都没成」。tick 每做成一个动作就加一。
        pet: {
          tick: petTick,
          mode: snap?.mode ?? null,
          right: snap?.right ?? null,
          bottom: snap?.bottom ?? null,
          animation: snap?.animation ?? null,
          visible: snap?.visible ?? null,
          // 「她现在在屏幕哪一角」的地面真值：位置是她自己报的（0.3~0.97 的中心点比例），
          // 方位是算出来的（右上角 / 左边 / 下边…）。没有它她只能猜 —— 2026-11-20 她跟人
          // 说「我在右下角」，其实在右上角。
          where: petLink.status().where || null,
          pos: petLink.status().pos || null,
          walking: petWalkView(),
          last: lastPetAct ? lastPetAct.kind + ':' + lastPetAct.detail : null
        },
        awareness: outLine || '你已经从房间里出去了，现在在他电脑屏幕上那只小小的鲸鱼娘（桌宠）身体里。'
      });
    }
    const aware = currentAwareness();
    if (aware) payload.v2 = aware.v2;
    json(res, payload);
    return;
  }

  // 刷新页面时「她从哪儿接着演」—— 只给播放器自己用，不进处境。
  //
  // 2026-11-19 用户报的两个现象同一个根：页面一刷新就从床上重开，
  // 而服务端还记着她刚才在书桌/画板（并且照那份继续派指令）——
  // 于是「跟不上脚步」，接着又「突然闪现」回正确位置。
  // 这里只回四件事实：她在哪具身体里（carrier）、最后一个已知状态、
  // 那份状态新不新鲜、以及回屋该落成发呆还是睡觉。
  if (url.pathname === '/api/room/resume') {
    const now = Date.now();
    const ageMs = roomAt ? now - roomAt : null;
    json(res, {
      ok: true,
      at: carrier.at,
      carrier: carrierView(),
      state: roomSnapshot?.state || null,
      atName: roomSnapshot?.at || null,
      doing: roomSnapshot?.doing || null,
      task: roomSnapshot?.task || null,
      goingTo: roomSnapshot?.goingTo || null,
      sinceMs: roomSnapshot?.sinceMs ?? null,
      ageMs,
      // 两分钟：刷新那一下最多几秒；隔了很久才打开的页面不该照搬一份陈年位置。
      fresh: Boolean(roomAt && now - roomAt < 120_000),
      pages: activePages(now)
    });
    return;
  }

  // ── 她的画：页面读最新一张 / 取图 / 拨发画开关 ─────────────────────────
  // 只放行 artwork 自己画夹里的 basename，别的路径一律 404；图片是 PNG/JPEG，
  // sendFile 按扩展名给 Content-Type，和 /clips/ 共用同一套 Range 处理。
  if (url.pathname === '/api/artwork/latest') {
    json(res, {
      ...artwork.latest(), snapshot: artwork.snapshot(), lastShare: lastArtworkShare,
      // 她「看见」的那份：颜色/疏密/留白，和上一张有多像。调试和他问「你觉得画得怎么样」时用。
      look: artwork.last?.look || null
    });
    return;
  }
  if (url.pathname === '/api/artwork/file') {
    const file = artwork.filePath(url.searchParams.get('name'));
    if (!file) { json(res, { error: '没有这张画' }, 404); return; }
    sendFile(req, res, file);
    return;
  }
  // 2026-11-21：她低头看纸的那只眼睛。
  // 返回图本身（base64）+ 一句第一人称真话，桥接的 she_room 把它塞进她的视觉上下文。
  // 这是**输入**：以前她只有标签（机器替她认的），没有图，所以只能回「我什么都不看见」。
  // 看一眼不算「发出去」，也不动任何闸门 —— 看不看、看哪张、看完发不发，都是她的事。
  if (url.pathname === '/api/artwork/look') {
    const r = artwork.looking(url.searchParams.get('name') || '');
    if (!r.ok) { json(res, r, 404); return; }
    json(res, r);
    return;
  }
  if (url.pathname === '/api/artwork/setting' && req.method === 'POST') {
    const body = await readJson(req);
    if (typeof body.enabled === 'boolean') artwork.setShareEnabled(body.enabled);
    json(res, { ok: true, shareEnabled: artwork.shareEnabled });
    return;
  }
  if (url.pathname === '/api/artwork/share' && req.method === 'POST') {
    // 以前这里 fire-and-forget 地催一下，回 `{ok:true}` —— 那是个「收下了」不是「发出去了」，
    // 但看到 ok:true 的人（她、控制台、任何一个调用方）都会读成后者。2026-11-21 起当场等结果。
    const sent = await publishArtworkNow({ speakingAtDevice: true });
    json(res, { ...sent, pending: artwork.pendingShare, shareEnabled: artwork.shareEnabled });
    return;
  }

  // 书桌任务：插件来拉队列，或者配了 PLUGIN_URL 由这里转发。
  if (url.pathname === '/api/task' && req.method === 'POST') {
    const body = await readJson(req);
    taskId += 1;
    const item = { id: taskId, at: Date.now(), ...body };
    taskLog.push(item);
    if (taskLog.length > 200) taskLog.shift();
    console.log(`[任务] #${taskId} ${body.type || ''} ${body.name || ''}`);
    if (PLUGIN_URL) {
      fetch(PLUGIN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(item),
        signal: AbortSignal.timeout(3000)
      }).catch(error => console.log(`[任务] 转发失败：${error?.message || error}`));
    }
    json(res, { ok: true, id: taskId });
    return;
  }
  if (url.pathname === '/api/tasks') {
    const since = Number(url.searchParams.get('since') || 0);
    json(res, { items: taskLog.filter(i => i.id > since) });
    return;
  }

  const pathname = url.pathname === '/' ? '/player.html' : decodeURIComponent(url.pathname);
  const file = path.resolve(ROOT, `.${pathname}`);
  if (!file.startsWith(`${ROOT}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    json(res, { error: 'not found' }, 404);
    return;
  }
  sendFile(req, res, file);
}

const server = http.createServer(handler);

// ── 不许再「默默消失」────────────────────────────────────────────────
// 2026-11-14 17:40：8790 上这个进程没了，页面还开着、桥接也活着，她只能一路回
// 「我这边喊不动了，页面好像被你关了」—— 而他一句「我没关」。
// 一处没 catch 的异步异常就能让整个房间下线，代价是整间屋子失联。这里兜住：
// 记一笔到 room-error.log，进程继续跑；真到了没法继续的地步，退出码交给
// 启动器（_launch-room.bat）在 3 秒后拉起来，页面自己会重连。
const ERROR_LOG = path.join(ROOT, 'room-error.log');
function logCrash(where, error) {
  const line = `[${new Date().toISOString()}] ${where}: ${error?.stack || error?.message || error}\n`;
  appendLine(ERROR_LOG, line, { maxBytes: 256 * 1024, keep: 2 });
  console.error('[房间] ' + line);
}
process.on('uncaughtException', (error) => logCrash('uncaughtException', error));
process.on('unhandledRejection', (error) => logCrash('unhandledRejection', error));

// 退出时把桌面桥一起带走。
// 不这么做的话，每次重启服务都会留一个 PowerShell 在后台 —— 它还在等 stdin，
// 却再也没人跟它说话。实测重启五次就攒了五个，每个约 60MB。
// （桥自己也有一道「父进程没了就退出」的兜底，写死在 desk-bridge.ps1 里。）
const closeDeskBridge = () => { try { deskOps.shutdown(); } catch { /* 已经死了 */ } };
process.on('exit', closeDeskBridge);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try { process.on(sig, () => { closeDeskBridge(); process.exit(0); }); } catch { /* 该平台没这个信号 */ }
}
// 页面断线是常态（他切窗口、笔记本休眠），别让它变成一个没人处理的 error 事件。
server.on('clientError', (error, socket) => {
  try { socket.destroy(); } catch {}
});

// 端口被占就顺延，不再让「起不来」表现成一个莫名其妙的 502。
function listenWithFallback(srv, startPort, label) {
  let tries = 0;
  const attempt = (p) => {
    srv.once('error', (error) => {
      if (error.code === 'EADDRINUSE' && tries < PORT_TRIES) {
        tries += 1;
        console.log(`[${label}] ${p} 被占，换 ${p + 1}`);
        attempt(p + 1);
        return;
      }
      console.error(`[${label}] 监听失败：${error.message}`);
    });
    srv.listen(p, '127.0.0.1', () => {
      console.log(`[${label}] http://127.0.0.1:${p}/player-v9.html`);
    });
  };
  attempt(startPort);
}

// 只读镜像：桥接配置里写死的 8780。抢不到就算了（第一版正在跑），
// 主服务照常工作，改 socialV2.sheRoom.url 指到主口即可。
if (MIRROR_PORT && MIRROR_PORT !== PORT) {
  const mirror = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    // /api/device 也是只读：以后桥接要在发送前问「她手边有没有设备」可直接走这个口。
    if (req.method !== 'GET' || !['/api/room', '/api/health', '/api/device'].includes(u.pathname)) {
      json(res, { error: 'mirror is read-only' }, 404);
      return;
    }
    handler(req, res);
  });
  mirror.once('error', (error) => {
    console.log(`[镜像] 8780 起不来（${error.code}）：桥接请改指主端口，或先关掉第一版`);
  });
  mirror.listen(MIRROR_PORT, '127.0.0.1', () => {
    console.log(`[镜像] qq-bridge 只读口 http://127.0.0.1:${MIRROR_PORT}/api/room（配置无需改）`);
  });
}

// 命令一入队就推给在线页面：不等它 300ms 轮询下一次，更不等它被后台节流后那一分钟。
// 只扫一遍新 id，任何入队路径（意图 / 设备 / 彩蛋 / 直接命令）都自动覆盖。
setInterval(() => {
  const fresh = inbox.filter((i) => i.id > broadcastId);
  if (!fresh.length) return;
  broadcastId = fresh[fresh.length - 1].id;
  if (streamOnline()) broadcast('commands', { items: fresh });
}, 150);

// 心跳只用来防「进程在但卡死」：每 5s 打一次，LinkMonitor 按 probeMs 节流真实探测。
// manual 模式下探测结果只用于显示三段状态，不改 linked —— 演示时不会被没开的桥接带跑。
link.sample(true).catch(() => {});
setInterval(() => { link.sample().catch(() => {}); },
  Math.max(1000, Number(linkConf.heartbeatMs || 5000)));

// 回响层：她自己想看窗（调 window_look / 说「我去窗边看看」）才让身体动。
// 用户问天气不直接驱动动作 —— 只有她自己说出来的愿望才进 IntentResolver。
if (echoConf.enabled !== false) {
  const echo = new BridgeEcho({
    bridgeDir: BRIDGE_DIR,
    pollMs: Number(echoConf.pollMs) || 1500,
    ...(echoConf.toolLog ? { toolLog: echoConf.toolLog } : {}),
    ...(echoConf.chatLog ? { chatLog: echoConf.chatLog } : {}),
    onIntent: (text, source) => {
      if (!link.status().linked) return;          // 意识断开就睡觉，身体不动
      // 2026-11-19：她自己说的话也排队。以前这里直接 landTextAsync ——
      // 她一回神连着说三四件事，四条同一拍落进演出，用户看到的就是「一口气列一堆」。
      // 排队之后每条都会完整做完再下一条；排上了就先记一笔，做完的结论在 pumpCommands 里。
      // 她自己的话不阻塞回响循环：排上了就记一笔，做完了再补一次（队首那条会等）。
      void enqueueCommand({ text, source }).then((ack) => {
        lastEcho = {
          at: Date.now(), source, text: String(text).slice(0, 80),
          landed: ack.landed === true && ack.ahead === 0,
          queued: Boolean(ack.queued),
          action: ack.flow === 'pet' ? 'pet' : null,
          reason: ack.reason || (ack.ahead ? `排在 ${ack.ahead} 件之后` : null),
          say: ack.say || null,
          settled: ack.settled || null
        };
        console.log(`[回响] ${source} → ${ack.queued ? (ack.ahead ? `排上队（前面 ${ack.ahead} 件）` : '排上了') : (ack.reason || '没排上')}`
          + `：「${String(text).slice(0, 40)}」` + (ack.say ? ` → ${String(ack.say).slice(0, 60)}` : ''));
      }).catch((e) => console.log('[回响] 排队异常：' + String(e?.message || e)));
    },
    onDevice: (hit) => {
      if (!link.status().linked) return;      // 意识断开就睡觉，身体不动
      // 出门在外：她就在他屏幕上，说句话不用跑去拿房间里的手机，
      // 更不该排「发完等几秒回床」—— 床是空的，那套收尾没有对象。
      if (awayFromRoom()) {
        lastDevice = {
          at: Date.now(), source: hit.source, state: 'desk', canSend: true, device: 'desk', out: true,
          text: null
        };
        lastEcho = { at: Date.now(), source: hit.source, text: '(发了一条消息)', landed: true, action: null, reason: '人在桌面，就地发' };
        console.log(`[回响] ${hit.source} → 人在桌面上，就地发，房间不动`);
        return;
      }
      const r = handleDeviceEvent(hit, hit.source);
      lastEcho = {
        at: Date.now(), source: hit.source, text: '(发了一条消息)',
        landed: r.landed === true, action: r.canSend ? null : (r.queued ? null : 'message'),
        reason: r.reason || null
      };
      console.log(`[回响] ${hit.source} → ${r.queued ? '在画画，先攒着' : r.canSend ? '已在设备前，就地回完继续' : '先去拿手机'}`);
    },
    // 用户发来消息（只认「有消息到了」这个事实，不解析内容）：床上发呆时
    // 先让身体去拿手机，她随后想做的事由活动流排到回完消息之后。
    onIncoming: (hit) => {
      if (!link.status().linked) return;      // 意识断开就睡觉，身体不动
      lastIncomingAt = Date.now();            // 对话热着：发完这条先别急着回床
      // 他说「画个精灵」「能不能画一张猫」：记进她心里，下一张她自己决定画不画。
      // 只是记着，不替她答应 —— 她回不回应、什么时候画，仍然是她的事。
      if (artwork.setWish(hit.text, Date.now(), 'him')) {
        console.log(`[出画] 他说想看她画${artwork.wish?.title}，记下了`);
      }
      // 他明说要看她画的画 —— 2026-11-21：这里**不再替她调 requestShare()**。
      // 以前他一句「画呢」，系统就把「想拿给他看」记成了她的意愿，等于替他按了发送；
      // 她本人可能还坐在画板前调颜色。现在只把「他在要画」写进她的处境，
      // 要不要给、什么时候给、给哪张，都是她读完这句话之后自己的决定。
      if (artworkWanted(hit.text)) {
        artwork.noteHisWant(hit.text);
        shareLog(`他在问画（手里 ${artwork.pendingCount()} 张没发）；只告诉她，发不发她自己定`);
      }
      // 出门在外：她挨着他就站在屏幕上，没有「先回床拿手机」这件事。
      // 原来这里照样按房间的 idle 派「拿手机」，于是她一边在他桌面上回话，
      // 一边有个空房间里的她在黑屏上走去摸床头柜（用户 2026-11-19 指出的第二处）。
      // 传一个「她就在设备前」的位置进去：连发计数、欠一条待回的记号照记，
      // 只是不动身体 —— 回来时 flow 的状态仍然是干净的。
      if (awayFromRoom()) {
        const r = flow.submitIncoming(hit, 'desk');
        lastEcho = {
          at: Date.now(), source: hit.source, text: String(hit.text).slice(0, 80),
          landed: false, action: null, reason: '人出门了，就在他屏幕上，不用去拿手机'
        };
        console.log(`[回响] ${hit.source} → ${r.result}（人在桌面上，房间不动）`);
        return;
      }
      const r = flow.submitIncoming(hit, liveState());
      lastEcho = {
        at: Date.now(), source: hit.source, text: String(hit.text).slice(0, 80),
        landed: r.result === 'travel', action: r.result === 'travel' ? 'phone' : null,
        reason: r.why
      };
      console.log(`[回响] ${hit.source} → ${r.result}：${r.why}`);
    },
    onFinish: (hit) => {
      if (!link.status().linked) return;
      const ok = flow.finish('她说画完了，自己放笔回床上');
      // she_room 的 say 会先被 /api/command 就地收尾，回响层随后又读到同一条工具日志。
      // 这时不是「没在画画」，别往 lastEcho 里写一句误导的失败原因。
      const justFinished = !ok && flow.lastFinish && Date.now() - flow.lastFinish.at < 5000;
      const reason = ok ? null : (justFinished ? '刚收过笔，不重复' : '这会儿没在画画');
      lastEcho = {
        at: Date.now(), source: hit.source, text: String(hit.text).slice(0, 80),
        landed: ok || justFinished, action: ok ? 'idle' : null, reason
      };
      console.log(`[回响] ${hit.source} → ${ok ? '放笔回床' : justFinished ? '刚收过笔，不重复' : '没在画画，不收尾'}：「${String(hit.text).slice(0, 40)}」`);
    },
    log: (msg) => console.log('[回响] ' + msg)
  });
  echo.start();
  console.log('回响层：用户来消息（床上先拿手机）/ window_look / 她自己说要去窗边 / 她调了发送工具 / 她说画完了 → 身体（启动时对齐游标，不重放历史）');
}

// 活动流：500ms 推一拍。压住的画画到期、回完消息放行下一件事、画画兜底都在这里；
// /api/room 上报也会立刻推一拍，所以身体一回到床上，排队的动作马上接上。
// ── 气泡：她回给他的那句，直接显示在她头顶那个碎碎念的框里 ──────────────
// 2026-11-19 用户定案：房间页要干净，不在页面上加框；聊天内容贴到桌宠气泡上。
// 而且**只显示她回的那句**（`assistant`）—— 他自己发出去的不进气泡。
// 气泡就是她的嘴：她说什么就显示什么，不再加「她：」这种前缀。
// 碎碎念仍然保留（同一个框，插件那套人设），但排程交给我们，别打断对话。
//
// 料只有一条：桥接一直在写 state/chat-digest.jsonl（`{at, role, text}`），
// 增量读、去重，不改桥接、不碰 QQ 侧。
const chatFeed = createChatFeed({
  chatLog: echoConf.chatLog || path.join(BRIDGE_DIR, 'state', 'chat-digest.jsonl'),
  log: (msg) => console.log('[气泡] ' + msg),
  // 页面不再画框了；这个事件只为诊断（/api/chat 也还在）。
  onChange: (snap) => {
    broadcast('chat', { rev: snap.rev, count: snap.items.length });
    for (const item of snap.added || []) {
      // 他刚夸我 / 刚骂我 / 刚说要送我东西 —— 这些是自主动作的由头，进事件流。
      // 认不出的句子不猜（classifyHim 返回 null 就只当「有人跟我说话了」）。
      if (item.who === 'him') petAutonomy.noteMessage(item.text, 'him', Number(item.at) || Date.now());
      queueBubble(item);
    }
  }
});
chatFeed.seed(20);
setInterval(() => {
  try { chatFeed.poll(); } catch (error) { console.log('[气泡] 读消息异常：' + String(error?.message || error)); }
}, 1500);

// 气泡队列：一次只显示一句（气泡是覆盖式的），连发几条要排队。
// 只收 `her` —— 她回的那句。他发的（`him`）不进气泡。
const bubbleQueue = [];
let bubbleBusy = false;
// 从开机算起：一天没人聊也要有碎碎念，不能等一条消息才开始计时。
let lastBubbleAt = Date.now();
let bubbleSilentFor = '';
let bubbleLogAt = 0;
const bubbleSleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

async function drainBubble() {
  if (bubbleBusy) return;
  bubbleBusy = true;
  try {
    while (bubbleQueue.length) {
      const item = bubbleQueue.shift();
      const conf = petLink.conf.bubble || {};
      const text = String(item.text || '');
      // 长句给久一点，但两头都夹住：短句别一闪就没，长句别糊住半屏半分钟。
      const duration = Math.max(conf.minMs ?? 6000, Math.min(conf.maxMs ?? 16000, text.length * (conf.perCharMs ?? 260)));
      const r = await petLink.bubble(text, { duration });
      if (!r.ok) {
        // 桌面那只不在（他关掉了）、或者插件换了版本 —— 同一类错误一分钟只记一次。
        if (r.error !== bubbleSilentFor && Date.now() - bubbleLogAt > 60_000) {
          bubbleSilentFor = r.error;
          bubbleLogAt = Date.now();
          console.log(`[气泡] 没显示出来：${r.error}${r.detail ? ' · ' + r.detail : ''}`);
        }
        continue;
      }
      bubbleSilentFor = '';
      lastBubbleAt = Date.now();
      // 排队时不必等它整段消失：给下一句留出「看清这句」的最短时间就够。
      await bubbleSleep(Math.min(duration, 4500));
    }
  } finally { bubbleBusy = false; }
}

function queueBubble(item) {
  if (!item || !item.text || item.who !== 'her') return;
  if (!petLink.conf.bubble?.enabled) return;
  const key = item.key || `${item.at}|${item.text.slice(0, 40)}`;
  // 同一句重复入队（日志重写 / 重连补读）就跳过，别让她连念两遍。
  if (bubbleQueue.some((x) => x.key === key)) return;
  bubbleQueue.push({ ...item, key });
  if (bubbleQueue.length > 8) bubbleQueue.splice(0, bubbleQueue.length - 8);   // 堆太多丢老的，别追不上
  drainBubble();
}

// 碎碎念：插件自己的定时排程已关（它会盖掉刚显示的对话），改成「安静够久才叫一声」。
// 计时从最后一条气泡算起 —— 刚聊完就问「在干嘛」很出戏。
const whisperQuietMs = Math.max(30_000, Number(modelV9?.petLink?.bubble?.whisperQuietMs) || 240_000);
setInterval(() => {
  if (!petLink.conf.bubble?.enabled) return;
  if (bubbleBusy || bubbleQueue.length) return;      // 正在说 / 还有话没说完
  if (Date.now() - lastBubbleAt < whisperQuietMs) return;
  petLink.whisper().then((r) => {
    // 不管成功与否都重新计时：不然生不出来就每 30 秒戳一次模型。
    lastBubbleAt = Date.now();
    if (r.ok && r.text) console.log(`[碎碎念] ${r.text}`);
  }).catch(() => { lastBubbleAt = Date.now(); });
}, 30_000);

// ── 待机静止：一直拿住桌宠的占用锁 ─────────────────────────────────────
// 锁在 = 随机动作链停 + 当前帧 pause（屏幕上那只真的一动不动）；
// 我们的点播带着 lock=<id> 照样能播，所以「有人驱动才动」是成立的。
// 他直接用鼠标点一下桌宠，客户端会 force 放锁（那是「换我来玩」），20 秒内再拿回来。
const keepPetLock = async (why) => {
  if (!petLink.conf.lock?.enabled) return;
  // 待机口径是 weights（2026-11-19 默认）时不拿锁：锁住就是「一动不动」，
  // 而他这轮要的是「自然待机」。随机链已经被插件自己的权重压成只剩 idle 了。
  if (petLink.conf.idle?.mode !== 'lock') return;
  const r = await petLink.ensureLock();
  if (r.ok) {
    if (why) console.log(`[桌宠] 待机锁已${r.reacquired ? '重新' : r.renewed ? '' : ''}拿到（${r.lockId}）`);
  } else if (r.error && r.error !== 'disabled' && r.error !== 'not-supported' && r.error !== 'pet-not-found') {
    console.log(`[桌宠] 待机锁没拿到：${r.error}${r.detail ? ' · ' + r.detail : ''}`);
  }
};

// 自然待机的自愈：设置页一保存就整份重建 main-config.jsonc，animationWeights 会被丢掉，
// 于是她又开始每十秒换一个动作。启动对一次、之后每 10 分钟对一次（一次 GET，很便宜）。
const idleWatcher = { at: 0, busy: false };
const checkPetIdle = async (why) => {
  const conf = petLink.conf.idle || {};
  if (conf.mode !== 'weights' || conf.ensureWeights === false) return;
  if (idleWatcher.busy) return;
  idleWatcher.busy = true;
  try {
    const r = await petLink.ensureIdle();
    idleWatcher.at = Date.now();
    if (r.ok && r.changed) {
      console.log(`[桌宠] 待机权重被改回去了（${JSON.stringify(r.before)} → ${JSON.stringify(r.weights)}），已让桌宠重载`);
    } else if (!r.ok && r.error !== 'not-supported' && r.error !== 'pet-not-found') {
      console.log(`[桌宠] 待机权重没对上：${r.error}${r.detail ? ' · ' + r.detail : ''}${why ? '（' + why + '）' : ''}`);
    }
  } finally { idleWatcher.busy = false; }
};

setTimeout(() => {
  // 从 v0.43 升上来的进程里可能还留着旧口径拿的锁：不主动放掉，她会一直被按在那一帧，
  // 看起来就是「还是不动」。放锁是幂等的，没有锁时直接返回。
  if (petLink.conf.idle?.mode !== 'lock') petLink.releaseLock({ force: true }).catch(() => {});
  keepPetLock(true).catch(() => {});
  checkPetIdle('开机').catch(() => {});
}, 2500);
setInterval(() => {
  const st = petLink.status();
  if (!st.enabled) return;
  const idleMode = st.idle?.mode || 'weights';
  if (idleMode !== 'lock') {
    // 不拿锁的口径下，这里只做一件低频的事：确认权重没被人（设置页）覆盖掉。
    const every = Math.max(60_000, Number(petLink.conf.idle?.checkMs) || 600_000);
    if (Date.now() - idleWatcher.at > every) checkPetIdle('定时').catch(() => {});
    return;
  }
  const lock = st.lock || {};
  if (!lock.held) { keepPetLock(false).catch(() => {}); return; }
  // 还剩不到 10 分钟就续一次（TTL 1 小时，正常几十分钟才真发一次请求）。
  if (!lock.expiresAt || lock.expiresAt - Date.now() < 10 * 60_000) keepPetLock(false).catch(() => {});
}, 3000);

// 出门在外：每几秒对一次**她自己报的位置**。
// 2026-11-20：插件里的宠物会自己漫游，他也可能上手拖 —— 位置只有问她才知道。
// 不对的话，处境与 /api/room 说的「你在屏幕的右上角」就会停在出门那一刻，
// 她又开始凭旧印象说自己在哪（上一轮就是这么说出「右下角」的）。
let petPosBusy = false;
setInterval(() => {
  if (!awayFromRoom() || petPosBusy) return;
  petPosBusy = true;
  petLink.state().catch(() => {}).finally(() => { petPosBusy = false; });
}, 3000);

// 出画也在这里推：页面切后台 / 被别的窗口遮住时，浏览器会把它的定时器压到几十秒一次，
// 不能把「画完 12 秒就收笔」寄托在页面上报上，否则她会一直停在「在画画」。
setInterval(() => {
  const now = Date.now();
  try { artwork.tick(now); }
  catch (error) { console.log('[出画] tick 异常：' + String(error?.message || error)); }
  // 画完闲置久了就把画板服务的显存要回来：8G 卡上常驻 7G 模型，抖音和游戏会掉帧。
  try { artwork.releaseIdleComfy(now); }
  catch (error) { console.log('[出画] 显存回收异常：' + String(error?.message || error)); }
  try { flow.tick(now, liveState()); }
  catch (error) { console.log('[活动] tick 异常：' + String(error?.message || error)); }
  // 内驱力：她自己想做什么。小事自己去了，费神的事叫醒她拍板（drive.mjs）。
  try { driveTick(now); }
  catch (error) { console.log('[内驱] tick 异常：' + String(error?.message || error)); }
  // 她在桌面上时，那具身体由这套规则管（房间那具归内驱力，两边不同时开）。
  petActTick(now).catch((error) => console.log('[自主] tick 异常：' + String(error?.message || error)));
  // 她自己睡下的那一觉：睡够了就自己醒（断链的睡不归这里管）。
  try { sleepTick(now); }
  catch (error) { console.log('[睡眠] tick 异常：' + String(error?.message || error)); }
  // 她自己做了点什么，过一会儿叫醒她 —— 说不说、说什么由她。
  try { reportTick(now); }
  catch (error) { console.log('[汇报] tick 异常：' + String(error?.message || error)); }
  // 他没让她去成：过一会儿也给她一次机会，把「我这会儿不想动」说出来。
  try { refusalTick(now); }
  catch (error) { console.log('[意愿] tick 异常：' + String(error?.message || error)); }
  // 她要拿画给人看、身体已经在往手机去了：这一刻就算到位了，不必等页面把整段
  // 拿手机动画播完才敢发（页面卡住时等它点头，图就永远发不出去）。
  try { maybeShareArtwork(); }
  catch (error) { shareLog('心跳异常：' + String(error?.message || error)); }
  // 她想动、身体却没跟上（切后台 / 视频被掐停）：隔 10 秒再叫一次**她想去的地方**。
  // 以前这里写死 idle，去画板被吞掉时也会一直叫她回床，越叫越远。
  // 出门在外不叫：房间那具身体停在她出门那一刻的位置，回来的第一件事是 come_back，
  // 这里再补一条「去窗边」只会跟那段片子抢身体。
  try {
    if (!awayFromRoom() && flow.checkStuck(now)) {
      const st = flow.stuckNow();
      if (!st.resentAt || now - st.resentAt > 10_000) {
        st.resentAt = now;
        pushStructured(st.to || 'idle', { source: 'stuck', why: '身体还没跟上，再叫一次' });
        console.log(`[活动] 想去 ${st.to}、身体还在 ${st.from}，再叫一次`);
      }
    }
  } catch (error) { console.log('[活动] 卡住兜底异常：' + String(error?.message || error)); }
}, 500);

// P2 自省：30 秒看一次钟就够了（间隔本身是 45–60 分钟）。
// 到点只叫醒意识，房间不生成任何意图；失败静默，下一轮再试。
reflection.schedule();
setInterval(() => { reflection.tick(); }, 30_000);

// P3 末端功能：5 秒看一次钟，各能力内部再按 90 秒 / 10 分钟 / 15 秒各自节流。
// tick 里所有网络都是异步且失败静默，绝不拖住播放或 HTTP 响应。
setInterval(() => {
  try { terminal.tick(); } catch (error) { console.log('[末端] tick 异常：' + String(error?.message || error)); }
}, 5_000);

listenWithFallback(server, PORT, '主服务');
console.log(`意识来源：${BRIDGE}/api/presence`);
console.log(`v9 素材：${CLIPS_ROOT}（已登记 ${clipAllow.size} 段，/clips/ 只读）`);
console.log(`链路判定：${link.status().mode} · ${link.status().reason}`);
console.log(`P2：意图落地 ${Object.keys(modelV9.capabilities?.aliases || {}).length} 项 · 自省 ${reflection.enabled ? '开' : '关'}（45–60min）· 梦游彩蛋 ${modelV9.dreamwalk?.enabled === false ? '关' : '开'}`);
console.log(`P3 末端：${Object.entries(terminal.status().enabled).map(([k, v]) => k + (v ? '开' : '关')).join(' · ')}（默认只写本地日志，不回写 QQ 记忆）`);
console.log(`活动流：占用 ${flow.conf.busyStates.join('/')} · 就地回消息 ${flow.conf.replyInPlace.join('/')} · 同回合缓冲 ${flow.conf.settleMs}ms · 画画兜底 ${flow.conf.maxBusyMs}ms`);
console.log(`出画：${artwork.enabled ? '开' : '关'} · ${artwork.conf.size}px · ComfyUI ${artwork.conf.comfy.enabled ? '在线才用' : '关'} · 本地简笔兜底 · 画夹 ${artwork.root} · 发画开关 ${artwork.shareEnabled ? '开' : '关'}`);
console.log('接口：GET|POST /api/link · /api/awareness · /api/intent · /api/reflection · /api/terminal · POST /api/message · GET /api/device · /api/activity · GET /api/room · /api/tasks · /api/artwork/latest|file|setting|share');
