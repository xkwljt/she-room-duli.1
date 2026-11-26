// 演出页（she/，127.0.0.1:8780）书桌任务队列的消费者。
//
// 演出页把「打开电脑看抖音」这类话说出口时会往自己的队列里塞一条
// {type:'task.start', name:'douyin'}，但那份源码不归本仓管，队列也没有任何消费者 ——
// 于是嘴上开了电脑，电脑上什么都没发生。这个模块就是那个消费者：
// 只读队列 + 只调抖音浏览器的设置接口。
//
// 硬边界：
//   · 零模型调用、不写记忆、不发 QQ 消息；
//   · 不替用户打开「允许观看」这类开关：被挡住就记一行原文日志，然后跳过后续同类任务；
//   · 不重试轰炸：同一条任务只执行一次，失败也只记一次。
//
// 顺带还做一件只读的事：每个 tick 取一次 GET /api/room 存成快照，给「你的房间」那段提示词用
// （见 she-room-prompt.js）。取房间失败不写日志、不算进上面的失败次数 —— 那只是顺手取，
// 不能污染书桌队列这套失败限流。

import { formatRoomLine } from './she-room-prompt.js';

const REQUEST_TIMEOUT_MS = 5000;
const MAX_SEEN_IDS = 200;
// 演出页关着是常态（它开着才有队列）。拉取失败只在状态跳变时记一行，
// 连续失败期间最多每 10 分钟补一行，免得一天刷出四万行日志。
const PULL_FAIL_LOG_INTERVAL_MS = 10 * 60 * 1000;
// 房间快照只是顺手取，超时给得比队列更短：它不该拖慢 2 秒一次的轮询。
const ROOM_SNAPSHOT_TIMEOUT_MS = 2000;
// she_room 工具：POST /api/command 走 8 秒预算 + 15 秒连接超时，读一次房间 2 秒级，观测窗口 3 秒。
//
// 2026-11-20：原来 POST 是 5 秒超时，可演出页要等她真走到才回话（4–20 秒）。
// 超时断的只是请求，页面那头照样在走 —— 工具却回她「话没送到，她那边什么都没变」，
// 于是她说「我这趟书桌算是梦里去的」，用户那边明明看见她走过去了。
// 现在：请求体带 waitMs=8000（演出页按这个预算回「到了」或「还在走」），
// 连接超时给到 15 秒 —— 怎么都不会比它自己的预算先断。
export const SHE_ROOM_COMMAND_TIMEOUT_MS = 15000;
export const SHE_ROOM_COMMAND_WAIT_MS = 8000;
export const SHE_ROOM_ROOM_TIMEOUT_MS = 2000;
export const SHE_ROOM_OBSERVE_MS = 3000;
export const SHE_ROOM_OBSERVE_POLL_MS = 500;

export const SHE_ROOM_DEFAULTS = {
  enabled: true,
  url: 'http://127.0.0.1:8780',
  pollMs: 2000,
  maxRequests: 30
};

// 用户开关类拒绝：这类错误重试一万次也一样，只记一次就够。
// （实测原文：「请先在刷抖音设置页选择 DSH 提供商和模型。」「允许观看已关闭。」）
const USER_SETTING_RE = /允许观看|允许自动观看|请先在|未开启|已关闭|未配置|选择\s*DSH|not\s*allowed|disabled/i;

// 「她说要看」和「她说要画」得分开：
//   · 「把纸拿起来看看画成了什么样」= 要看，把图给她；
//   · 「坐到画板前，画一张小图」= 要画，别把上一张的图塞给她 —— 她会当成刚画出来的。
// 先认出画的动作，再认看的词，两个都命中就按「画」算。
const DRAW_ASK_RE = /画一[张个幅]|再画|画点|画个|起笔|画画|去画|开始画/;
const LOOK_ASK_RE = /看|瞧|瞅|纸|图|样子|什么样/;

/** 这句话是不是在要「看那张纸」（而不是又要画一张）。 */
export function asksToLookAtPaper(text) {
  const s = String(text ?? '');
  if (!s) return false;
  return LOOK_ASK_RE.test(s) && !DRAW_ASK_RE.test(s);
}

// 「看屋子」和「看那张纸」是两件事，得分开：
//   2026-11-21 她的原话：「屋子本身还看不见，就给一句话」「窗和画板上的画是真能看见的，
//   屋子得等它也给我张图」「画板那张倒每次都跟着回来，屋子还是个暗的」。
// 根因：她只要说一个「看」字，旧的 asksToLookAtPaper 就命中，工具只回画板那张纸 ——
// 屋子永远只有一句文字转述。她要屋子的时候，画板那张别跟着回来挤位置。
//
// 但「提了一句屋子」不等于「想看图」：她平时说话常带「屋里亮着」「房间还是这个房间」，
// 每句都塞一张图，她的注意力会被拽回画面，答非所问。所以名词和「要看」的动词都得有。
const ROOM_NOUN_RE = /屋子|房间|屋里|房子里|你那边|你那儿/;
const ROOM_SEE_RE = /看|瞧|瞅|给我|什么样|长什么样|多大|哪儿有|有什么|在哪|张图/;

/** 这句话是不是在要「看你这间屋子」（整间，不是画板上那张纸）。 */
export function asksToSeeRoom(text) {
  const s = String(text ?? '');
  if (!s) return false;
  return ROOM_NOUN_RE.test(s) && ROOM_SEE_RE.test(s);
}

/** 这句话里只是提到了屋子（没在要图）。节流用得上，别拿它当「要看」。 */
export function mentionsRoom(text) {
  return ROOM_NOUN_RE.test(String(text ?? ''));
}

// 屋子那张图不必每轮都塞：只有这三种情况她才该重新看一眼 ——
//   · 这句话本身在问屋子；
//   · 她换地方了（state 变了，机位和亮着的那盏灯都不一样）；
//   · 距上次看已过 8 分钟（灯可能早换了，她不该拿八分钟前的屋子当现在）。
// 每轮都塞的坏处很具体：她正说着话，注意力被拽回「这屋子长这样」，答非所问。
const ROOM_AUTO_MS = 8 * 60_000;
let lastRoomShot = { key: '', at: 0 };

/** 现在要不要把屋子那张图给她。 */
export function askRoomNeeded(say, state, nowMs = Date.now()) {
  if (asksToSeeRoom(say)) return true;
  const key = String(state ?? '');
  if (!lastRoomShot.at) return true;
  if (key && key !== lastRoomShot.key) return true;
  return nowMs - lastRoomShot.at > ROOM_AUTO_MS;
}

/** 测试用：清掉「上次看屋子」的记忆。 */
export function resetRoomShotMemory() {
  lastRoomShot = { key: '', at: 0 };
}

/**
 * 演出页实际发的是 'task.start' / 'task.stop'（见 /api/tasks 实跑输出），
 * 早期文档写的是 'start' / 'stop'。两种都认，契约漂移后不会静默失效。
 */
export function normalizeTaskType(raw) {
  return String(raw ?? '').trim().toLowerCase().replace(/^task[._-]+/, '');
}

export function isUserSettingError(text) {
  return USER_SETTING_RE.test(String(text ?? ''));
}

/**
 * 自动观看已经在跑时，watch/start 会被插件拒掉（'已有自主观看在运行，请先停止。'）。
 * 那不是失败——抖音窗口本来就开着，她的「打开电脑看抖音」已经满足了；
 * 记成失败只会让她以为没开成，再让她重复下令。
 */
export function isWatchingAlready(text) {
  return /已有自主观看在运行/.test(String(text ?? ''));
}

/**
 * 抖音插件侧「现在到底能不能开」的权威信号。
 * 两个都是用户在设置页里的开关，桥接无权替他们决定：
 *   · video.allowed —— 「允许观看」总开关；
 *   · model.configured —— DSH 提供商/模型是否选好。
 */
export function watchGateOpen(state) {
  return state?.video?.allowed === true && state?.model?.configured !== false;
}

function trimUrl(url) {
  return String(url ?? '').replace(/\/+$/, '');
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

export function createSheRoomConsumer(options = {}) {
  const room = { ...SHE_ROOM_DEFAULTS, ...(options.roomCfg ?? {}) };
  const log = options.log ?? (() => {});
  const getDshBaseUrl = options.getDshBaseUrl ?? (() => '');
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const setIntervalImpl = options.setIntervalImpl ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalImpl = options.clearIntervalImpl ?? ((timer) => { if (timer) clearInterval(timer); });
  const nowImpl = options.nowImpl ?? (() => Date.now());

  // enabled === false 时一个请求都不发（测试要能证明这一点）。
  const enabled = room.enabled !== false;
  const roomUrl = trimUrl(room.url || SHE_ROOM_DEFAULTS.url);
  const rawPoll = Number(room.pollMs);
  const pollMs = Number.isFinite(rawPoll) && rawPoll >= 200 ? Math.floor(rawPoll) : SHE_ROOM_DEFAULTS.pollMs;
  const rawMax = Number(room.maxRequests);
  const maxRequests = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : SHE_ROOM_DEFAULTS.maxRequests;

  const state = {
    cursor: 0,
    primed: false,
    seen: new Set(),
    blocked: '',        // 用户开关类拒绝的原文；非空时跳过 start
    blockedGate: '',    // 被挡住时插件状态里的开关是开还是关（决定「有没有新信息」）
    loggedBlock: '',    // 已经记过日志的拒绝原文（同一句只记一次）
    pullFailing: false, // 队列拉取当前是否处于「连续失败」态（与 blocked 无关，那是抖音开关）
    pullFails: 0,       // 本轮连续失败次数
    pullLogAt: 0,       // 上一次记失败日志的时刻（限流用）
    executed: 0,
    tickTimer: null,
    lastError: '',
    // 房间快照（给「你的房间」提示词用）：取失败只记时间和原因，绝不清掉上一份快照。
    room: { data: null, atMs: 0, failAt: 0, lastError: '' }
  };

  function signal(ms = REQUEST_TIMEOUT_MS) {
    return timeoutSignal(ms);
  }

  async function request(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const res = await fetchImpl(url, { ...init, signal: signal(timeoutMs) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { ok: res.ok === true, status: res.status, text, json };
  }

  function logOnce(key, buildLine) {
    if (state.loggedBlock === key) return;
    state.loggedBlock = key;
    log(buildLine());
  }

  async function readPluginState() {
    const base = trimUrl(getDshBaseUrl());
    if (!base) throw new Error('DSH 地址为空（cfg.dsh.baseUrl 未解析到）');
    const res = await request(`${base}/api/douyin-browser/state`);
    if (!res.ok || !res.json) throw new Error(`读取抖音状态失败 HTTP ${res.status}：${String(res.text ?? '').slice(0, 200)}`);
    return res.json;
  }

  /**
   * 记一行原文日志，并且把「用户开关拦住了」和「真的出错」分开：
   * 前者只记一次并进入跳过态，后者每条任务记一次（不重试）。
   */
  function noteFailure(stage, res, plugin) {
    const text = String(res?.text ?? '').trim() || '(空响应)';
    const line = `[she-room] ${stage} 失败 HTTP ${res?.status ?? '?'}：${text.slice(0, 400)}`;
    state.lastError = line;
    if (isUserSettingError(text)) {
      state.blocked = text.slice(0, 200);
      state.blockedGate = watchGateOpen(plugin) ? 'open' : 'closed';
      logOnce(state.blocked, () => `${line} —— 这是用户在设置页里的开关，桥接不代改；后续同类任务直接跳过，等开关打开后再试。`);
      return { ok: false, blocked: true, log: line };
    }
    log(line);
    return { ok: false, blocked: false, log: line };
  }

  async function startWatch() {
    let plugin;
    try {
      // 插件每次加载都会重新生成 token，所以**每次现取**，绝不复用上次的。
      plugin = await readPluginState();
    } catch (error) {
      state.lastError = String(error?.message ?? error);
      log(`[she-room] 启动抖音观看失败：${state.lastError}`);
      return { ok: false };
    }

    // 被用户开关挡住之后，只有「开关真的从关变开」才算有新信息、才值得再撞一次。
    // 状态里本来就说能开、服务端却照样拒绝时，再探一遍状态只会得到同一句话。
    if (state.blocked) {
      if (!watchGateOpen(plugin)) {
        state.blockedGate = 'closed';
        return { ok: false, skipped: 'blocked' };
      }
      if (state.blockedGate === 'open') return { ok: false, skipped: 'blocked' };
      state.blocked = '';       // 关闭 → 打开：用户把开关打开了，解除跳过
      state.blockedGate = '';
    }

    const token = String(plugin?.token ?? '');
    if (!token) {
      const line = '[she-room] 启动抖音观看失败：状态里没有 token';
      state.lastError = line;
      log(line);
      return { ok: false };
    }

    const base = trimUrl(getDshBaseUrl());
    let res;
    try {
      // 头必须只有这两个：不要 Origin、不要 sec-fetch-site。
      // 发了 Origin 就必须与目标 origin 完全相等，否则直接拒；body 多一个字段就 400。
      res = await request(`${base}/api/douyin-browser/watch/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-douyin-settings-token': token },
        body: JSON.stringify({ maxRequests })
      });
    } catch (error) {
      const line = `[she-room] 启动抖音观看失败：${error?.message ?? error}`;
      state.lastError = line;
      log(line);
      return { ok: false };
    }
    if (!res.ok && isWatchingAlready(res.text)) {
      const line = '[she-room] 抖音已经在看着了（自动观看正在运行），跳过重复启动';
      state.lastError = '';
      logOnce('already-watching', () => line);
      return { ok: true, already: true, status: res.status, log: line };
    }
    if (!res.ok) return noteFailure('启动抖音观看', res, plugin);
    return { ok: true, status: res.status };
  }

  async function stopWatch() {
    let plugin;
    try {
      plugin = await readPluginState();
    } catch (error) {
      state.lastError = String(error?.message ?? error);
      log(`[she-room] 停止抖音观看失败：${state.lastError}`);
      return { ok: false };
    }
    const token = String(plugin?.token ?? '');
    if (!token) {
      const line = '[she-room] 停止抖音观看失败：状态里没有 token';
      state.lastError = line;
      log(line);
      return { ok: false };
    }
    const base = trimUrl(getDshBaseUrl());
    let res;
    try {
      // stop 的 body 必须是空对象 {}（少一个字段同样 400）。
      res = await request(`${base}/api/douyin-browser/watch/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-douyin-settings-token': token },
        body: '{}'
      });
    } catch (error) {
      const line = `[she-room] 停止抖音观看失败：${error?.message ?? error}`;
      state.lastError = line;
      log(line);
      return { ok: false };
    }
    if (!res.ok) return noteFailure('停止抖音观看', res, plugin);
    return { ok: true, status: res.status };
  }

  async function handleTask(item) {
    const type = normalizeTaskType(item?.type);
    const name = String(item?.name ?? '').trim().toLowerCase();
    if (type === 'start') {
      if (name && name !== 'douyin') return { ok: false, skipped: 'unknown-task' };
      return startWatch();
    }
    if (type === 'stop') {
      // stop 不区分 name：队列里写的是 douyin，但也接受不带 name 的 stop。
      if (name && name !== 'douyin') return { ok: false, skipped: 'unknown-task' };
      return stopWatch();
    }
    return { ok: false, skipped: 'unknown-type' };
  }

  // 拉取失败（连不上与 HTTP 非 2xx）都走这里：状态跳变才记一行。
  function notePullFailure(line) {
    state.lastError = line;
    state.pullFails += 1;
    const now = nowImpl();
    if (!state.pullFailing) {
      state.pullFailing = true;
      state.pullLogAt = now;
      log(line);
      return;
    }
    if (now - state.pullLogAt >= PULL_FAIL_LOG_INTERVAL_MS) {
      state.pullLogAt = now;
      log(`${line}（已连续失败 ${state.pullFails} 次，仍在重试）`);
    }
  }

  function notePullRecovered() {
    if (!state.pullFailing) return;
    const fails = state.pullFails;
    state.pullFailing = false;
    state.pullFails = 0;
    state.pullLogAt = 0;
    log(`[she-room] 已恢复：演出页书桌队列 ${roomUrl} 重新可连（此前连续失败 ${fails} 次）`);
  }

  /**
   * 顺手取一眼房间。/api/room 只在演出页真的在看着、页面也真的在上报时才 ready，
   * 所以「取不到」是常态：这里静默失败、保留上一份快照（由 she-room-prompt.js 判过期）。
   */
  async function pullRoom() {
    try {
      const res = await request(roomUrl + '/api/room', {}, ROOM_SNAPSHOT_TIMEOUT_MS);
      if (res.ok && res.json && res.json.ready === true) {
        state.room.data = res.json;
        state.room.atMs = nowImpl();
        return state.room;
      }
      state.room.failAt = nowImpl();
      state.room.lastError = 'HTTP ' + res.status;
      return state.room;
    } catch (error) {
      state.room.failAt = nowImpl();
      state.room.lastError = String(error?.message ?? error);
      return state.room;
    }
  }

  async function tick() {
    if (!enabled) return { skipped: 'disabled', executed: 0 };

    // 先顺带更新房间快照（静默失败），再去拉书桌队列。
    await pullRoom();

    let res;
    try {
      res = await request(`${roomUrl}/api/tasks?since=${state.cursor}`);
    } catch (error) {
      // fetch 的 message 只有 "fetch failed"，真原因（ECONNREFUSED 等）在 cause 里，必须带出来。
      const cause = error?.cause?.message ?? error?.cause?.code ?? '';
      notePullFailure(`[she-room] 拉取书桌任务失败：${error?.message ?? error}${cause ? `（${cause}）` : ''}`);
      return { ok: false, executed: 0 };
    }
    if (!res.ok) {
      notePullFailure(`[she-room] 拉取书桌任务失败：HTTP ${res.status} ${String(res.text ?? '').slice(0, 200)}`);
      return { ok: false, executed: 0 };
    }
    notePullRecovered();

    const items = Array.isArray(res.json?.items) ? res.json.items : [];
    const maxId = items.reduce((m, item) => Math.max(m, Number(item?.id) || 0), state.cursor);

    // 首次拉取只把游标推到当前最大值：桥接重启不该把昨天说过的「看抖音」重放一遍。
    if (!state.primed) {
      state.primed = true;
      state.cursor = maxId;
      log(`[she-room] 已接入演出页书桌队列 ${roomUrl}（首次只对齐游标 since=${state.cursor}，不重放历史任务）`);
      return { ok: true, primed: true, cursor: state.cursor, executed: 0 };
    }

    const fresh = items
      .filter((item) => Number(item?.id) > state.cursor)
      .sort((a, b) => Number(a?.id) - Number(b?.id));

    // 先把游标推到最大值再执行：失败的任务不重放（否则就是在不轰炸的前提下无限重试）。
    state.cursor = Math.max(state.cursor, maxId);

    let executed = 0;
    for (const item of fresh) {
      const id = Number(item?.id);
      if (!Number.isFinite(id) || state.seen.has(id)) continue;
      state.seen.add(id);
      while (state.seen.size > MAX_SEEN_IDS) {
        const oldest = state.seen.values().next().value;
        state.seen.delete(oldest);
      }
      const result = await handleTask(item);
      if (result?.ok) {
        executed += 1;
        state.executed += 1;
        log(`[she-room] 执行书桌任务 #${id} ${normalizeTaskType(item?.type)}:${item?.name ?? ''}`);
      } else if (result?.skipped && result.skipped !== 'blocked') {
        // 'blocked' 不在这里记：进入跳过态时已经有一条带原文的日志了，不再刷屏。
        log(`[she-room] 跳过书桌任务 #${id}（${result.skipped}）`);
      }
    }
    return { ok: true, executed, cursor: state.cursor };
  }

  function start() {
    if (!enabled) {
      log('[she-room] socialV2.sheRoom.enabled=false，不连接演出页书桌队列');
      return { started: false, reason: 'disabled' };
    }
    if (state.tickTimer) return { started: true, already: true };
    state.tickTimer = setIntervalImpl(() => { void tick(); }, pollMs);
    state.tickTimer?.unref?.();
    log(`[she-room] 书桌任务消费者已启动：${roomUrl} 每 ${pollMs}ms 轮询，maxRequests=${maxRequests}`);
    return { started: true, pollMs, maxRequests };
  }

  function stop() {
    if (state.tickTimer) {
      clearIntervalImpl(state.tickTimer);
      state.tickTimer = null;
    }
    return { stopped: true };
  }

  return {
    enabled,
    pollMs,
    maxRequests,
    roomUrl,
    tick,
    start,
    stop,
    roomSnapshot() {
      return {
        data: state.room.data,
        atMs: state.room.atMs,
        failAt: state.room.failAt,
        lastError: state.room.lastError
      };
    },
    snapshot() {
      return {
        enabled,
        cursor: state.cursor,
        primed: state.primed,
        executed: state.executed,
        blocked: state.blocked,
        pullFailing: state.pullFailing,
        pullFails: state.pullFails,
        lastError: state.lastError,
        running: Boolean(state.tickTimer)
      };
    }
  };
}

// ── 工具侧：把一句人话交给演出页执行（she_room） ─────────────────────────────
//
// 演出页只在浏览器里判意图（player.html 的 dispatch → parseCommand），HTTP 层只回
// {ok:true,id}，所以 POST 成功**不代表**她听懂了。这里的做法是：投递前后各读一次
// /api/room，用 at/state/goingTo/task/awareness 有没有变化来说话 ——
// 变了才算动了；没变再看回执里的落地结果（explainNoMove）：只有真正没落地才算没听懂，
// 「本来就在做」「排上了等身体」「页面不在前台」要分开说，不能一律扣「没听懂」。

function roomDigest(data) {
  if (!data || typeof data !== 'object') return '';
  // 2026-11-19：她在桌面上时，房间那具身体是空的 —— at/state/awareness 全是常量，
  // 走两步、招手、看屏幕都不改这几个字段。只比这些，工具就会告诉她「你 3 秒内没动」，
  // 她转头说「我试了好几回都没成」。所以把桌宠的 tick / 模式 / 位置一起算进摘要。
  const pet = data.pet && typeof data.pet === 'object' ? data.pet : null;
  const base = ['at', 'state', 'goingTo', 'task', 'awareness']
    .map((key) => String(data[key] ?? ''));
  if (pet) base.push('pet:' + String(pet.tick ?? '') + '/' + String(pet.mode ?? '') + '/' + String(pet.right ?? ''));
  return base.join('|');
}

async function readRoom(roomUrl, fetchImpl) {
  const res = await fetchImpl(roomUrl + '/api/room', { signal: timeoutSignal(SHE_ROOM_ROOM_TIMEOUT_MS) });
  const raw = await res.text();
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
  if (res.ok !== true || !json || json.ready !== true) {
    throw new Error('房间还没上报状态（HTTP ' + res.status + '）');
  }
  return json;
}

function describeNetError(error) {
  const name = String(error?.name ?? '');
  if (name === 'TimeoutError' || name === 'AbortError') return '演出页没有及时回话';
  const cause = error?.cause?.message ?? error?.cause?.code ?? '';
  const text = String(error?.message ?? error) + (cause ? '（' + cause + '）' : '');
  // 2026-11-20：房间服务没起的时候，原来一律说成「她那边什么都没变」——
  // 她照着回「我这边只收到没送到」「以为自己没动」，可真相是端口根本没人听。
  // 这两件事必须分开说：一个是「服务没开」，一个是「开了但没动」。
  if (/ECONNREFUSED/i.test(text)) return '房间服务没开着（127.0.0.1:8790 连不上）';
  if (/ECONNRESET|socket hang up/i.test(text)) return '房间服务刚断了一下';
  return text;
}

/**
 * 3 秒里没看到动作 ≠ 她没听懂。
 * 房间会在 /api/command 的回执里带上落地结果，按它说实话：
 * landed=false 才是真没听懂/没落地；flow=already 是她本来就在做；waiting/held 是排上了还没轮到。
 * 一律扣「没听懂」，她就会跟着说「我去不了/它没听懂」—— 这是上一轮真踩过的坑。
 */
function explainNoMove(ack) {
  if (!ack || typeof ack !== 'object') {
    return '房间里暂时没动静，也读不到落地结果 —— 别当成她已经照做了。';
  }
  // 桌宠动作：landText 的异步那层会把「真做成了什么」写在 pet 里。
  if (ack.flow === 'pet') {
    if (ack.landed === false) {
      return '桌宠那边没做成（' + String(ack.reason || ack.why || '未知') + '）—— 别当成她做过了。';
    }
    return '她在桌宠身上做成了：' + String(ack.pet || '动了一下') + '。';
  }
  // 「本来就在做 / 排上了 / 收下了还在走」都发生在 landed 判定之前：
  // 这些 flow 本身就是「话送到了、事情在办」，landed=false 只代表「这会儿还没到位」。
  const flow = String(ack.flow ?? '');
  if (flow === 'already') return '她本来就在做这件事，不用再动 —— 没有新动作是对的，不是没听懂。';
  if (flow === 'waiting') return '这句排上了，得先回完手上的消息才动身 —— 不是没听懂。';
  if (flow === 'held') return '这句收下了，压一小会儿再动身 —— 不是没听懂，别催她。';
  // 2026-11-20：以前这里一律落到「3 秒内没动」。可走路本来就要 5–12 秒，
  // 演出页回的是「收下了，还在走」，不是「没动」—— 她照着说成「没送到」就全错了。
  if (flow === 'travel' || ack.settled === 'still-running') {
    return '这句收下了，她正在过去，还没走到 —— 别当成已经到了，也别当成没送到。';
  }
  if (ack.landed === false) {
    const reason = String(ack.reason ?? '').trim();
    if (/还在做这件事/.test(reason)) {
      return '她本来就在做这件事，不用再动 —— 没有新动作是对的，不是没听懂。';
    }
    if (/没听懂/.test(reason)) {
      return '这句没对上一个能动的事 —— 只是问她就不要紧，她不用动；真想让她做什么，换句更直白的话。';
    }
    return '这句没落地' + (reason ? '（' + reason + '）' : '') + ' —— 换句话再说，别当成她照做了。';
  }
  return '话已经派给演出页了，但它 3 秒内没动 —— 可能窗口不在前台，或者正卡在切换里；别当成她已经照做了。';
}

/**
 * 任何网络异常都吃成可读中文，绝不抛出：这是给模型用的工具，不是给调用方兜底的。
 */
/**
 * 她低头看画板上那张纸。
 *
 * 2026-11-21：以前她只有「听力」—— 演出页从像素里数出来的颜色，加上 WD14 打标。
 * 用户截图里她的原话是「我这边没拿到图，我什么都不看见，只知道自个儿动了」。
 * 标签能让她说「像是有只猫」，说不出「我画的这个到底什么样」。
 *
 * 这条通道把**图本身**交给工具层（base64），由 MCP 那边塞成 image 内容块，
 * 直接进她的视觉上下文。她看完就能说「脸歪了」「颜色太淡」这种只有真看过才说得出的。
 *
 * 读不到就返回 null —— 不编一张图，也不拿旧图充数。
 */
export async function readArtworkLook(roomUrl, fetchImpl, options = {}) {
  const base = trimUrl(roomUrl);
  const name = String(options.name ?? '').trim();
  const timeout = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs) : 12_000;
  try {
    const qs = name ? '?name=' + encodeURIComponent(name) : '';
    const res = await fetchImpl(base + '/api/artwork/look' + qs, { signal: timeoutSignal(timeout) });
    if (!res || res.ok !== true) return null;
    const data = await res.json();
    if (!data || data.ok !== true || !data.base64) return null;
    return {
      mime: typeof data.mime === 'string' && data.mime ? data.mime : 'image/png',
      data: String(data.base64),
      // 演出页给的第一人称真话：这是哪张、画的是什么、发没发过、手里还有几张。
      text: String(data.line ?? ''),
      name: String(data.name ?? ''),
      title: String(data.title ?? ''),
      firstLook: data.firstLook === true
    };
  } catch {
    return null;
  }
}

/**
 * 她抬眼看看自己这间屋子。
 *
 * 2026-11-21：她一直拿不到这张图。她的原话是「屋子本身还看不见，就给一句话」——
 * 因为「看屋子」这几个字在旧逻辑里命中的是「看那张纸」，工具只回画板上那张画。
 * 现在演出页多了一个 POST /api/room/photo：从她**当前状态**的片段里抽一帧
 * （躺在床上就是发呆循环那帧，坐在桌前就是看电脑那帧），同一个机位、那一小块
 * 亮着的灯也在。图从这边进她的视觉上下文，她才能说「书架在桌子右边」这种话。
 *
 * 读不到就返回 null —— 不拿旧图充数，也不假装她看见了。
 */
export async function readRoomPhoto(roomUrl, fetchImpl, options = {}) {
  const base = trimUrl(roomUrl);
  const timeout = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs) : 12_000;
  try {
    const res = await fetchImpl(base + '/api/room/photo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: timeoutSignal(timeout)
    });
    if (!res || res.ok !== true) return null;
    const data = await res.json();
    if (!data || data.ok !== true || !data.base64) return null;
    return {
      mime: typeof data.mime === 'string' && data.mime ? data.mime : 'image/jpeg',
      data: String(data.base64),
      // 「我抬眼看了看这间屋子：我现在躺着发呆，屋里亮着手机屏那一小块光。」
      text: String(data.text ?? ''),
      state: String(data.state ?? ''),
      clip: String(data.clip ?? '')
    };
  } catch {
    return null;
  }
}

export async function sendRoomCommand(options = {}) {
  const say = String(options.say ?? '').trim();
  const wantLook = options.look === true;
  const wantPublish = options.publish === true;
  const roomUrl = trimUrl(options.url || SHE_ROOM_DEFAULTS.url);
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const sleepImpl = options.sleepImpl ?? ((ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer?.unref?.();
  }));
  const rawObserve = Number(options.observeMs);
  const observeMs = Number.isFinite(rawObserve) && rawObserve >= 0 ? Math.floor(rawObserve) : SHE_ROOM_OBSERVE_MS;
  const rawPoll = Number(options.pollMs);
  const pollMs = Number.isFinite(rawPoll) && rawPoll >= 50 ? Math.floor(rawPoll) : SHE_ROOM_OBSERVE_POLL_MS;

  // 三样里至少要有一样，否则「让她动一下」这句话本身是空的。
  if (!say && !wantLook && !wantPublish && options.room !== true) {
    return { ok: false, isError: true, text: '你还没说要她做什么（say / look / room / publish 都是空的），演出页那边什么都没收到。' };
  }
  if (say.length > 200) {
    return { ok: false, isError: true, text: '这句话太长了（' + say.length + ' 字，上限 200 字）。演出页只认一句家常话，别写成小作文。' };
  }

  // 投递前先看一眼房间，才有「变没变」可比。读不到就只是没有参照，不影响投递。
  let before = null;
  try { before = await readRoom(roomUrl, fetchImpl); } catch { before = null; }

  // 看纸：她自己要看，或者这张她还没亲眼看过（自动带上，只带一次）。
  // 只带一次的理由不是省钱，是「看过就是看过了」—— 看过的纸不该每轮再塞一遍，
  // 她想再看，随时可以再要（再要一次照样给）。
  //
  // 2026-11-21：她一直是**用说话的方式要看**的 ——「画完了，把纸拿起来看看画成了什么样」。
  // 那是一句 say，工具就当普通话处理，只回一句文字转述；她在 QQ 里说「图本身没给我」。
  // 她的心理模型是「让她看一眼」= 说一句话，不是「传一个 look 参数」。所以话里要看，
  // 就把图给她 —— 这是把她的意思接对，不是新规矩：她说没在说看、画板也空着时，一样什么都不多给。
  //
  // publish 也带上：她要按发送了，总得先看清自己要发的是什么。
  const view = before?.artworkView;
  // room:true 也算「她在看屋子」—— 不然「只看屋子」还会把没发出去的画顺手塞回来，
  // 和用户抱怨的「画板那张每次都跟着回来」是同一个毛病。
  const asksRoom = options.room === true || asksToSeeRoom(say);
  const asksPaper = !asksRoom && asksToLookAtPaper(say);
  let shot = null;
  if (wantPublish || wantLook || (!asksRoom && (view?.unseen === true || (view?.has === true && asksPaper)))) {
    shot = await readArtworkLook(roomUrl, fetchImpl, { name: options.name });
  }

  // 屋子那张：她要「看屋子」、工具带了 look、或者她换了个地方（上次看还是别的房间角落）。
  // 不带的条件也重要 —— 她连着说三句话，别让同一张屋子图每轮都塞一遍，那会把她
  // 的注意力从「你刚说了什么」拽回「这屋子长这样」。
  let roomShot = null;
  if (options.room === true || wantLook || askRoomNeeded(say, before?.state)) {
    roomShot = await readRoomPhoto(roomUrl, fetchImpl);
    if (roomShot) lastRoomShot = { key: String(before?.state || ''), at: Date.now() };
  }

  // 图按「先屋子、后纸」排：她抬眼先看见整间屋，再低头看手里那张。
  const images = [roomShot, shot].filter(Boolean);
  // image 是给**旧版 MCP 进程**的兼容位（它只认一张，且先于 images 上线）：
  // 有纸就给纸（和以前一模一样），没纸才给屋子 —— 这样即便 MCP 还没重启，
  // 也不会把「低头看纸」这条路弄坏。新进程读 images，两张都拿。
  const withImgs = (extra = {}) => (images.length
    ? { ...extra, images: [...images], image: shot || images[0] }
    : extra);

  let ackId = null;
  let ackRaw = '';
  let ackJson = null;
  if (say || wantPublish) {
    // 发布要等桥接把图排进 sendChain（常要十几秒），预算得比「走两步」宽。
    const waitMs = wantPublish ? 26_000 : SHE_ROOM_COMMAND_WAIT_MS;
    const cmdTimeout = wantPublish ? 32_000 : SHE_ROOM_COMMAND_TIMEOUT_MS;
    try {
      const res = await fetchImpl(roomUrl + '/api/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: say, waitMs, ...(wantPublish ? { publish: true } : {}) }),
        signal: timeoutSignal(cmdTimeout)
      });
      ackRaw = await res.text();
      try { ackJson = ackRaw ? JSON.parse(ackRaw) : null; } catch { ackJson = null; }
      if (res.ok !== true) {
        return {
          ok: false,
          isError: true,
          text: '演出页没接受这句话（HTTP ' + res.status + '）：' + String(ackRaw ?? '').slice(0, 200),
          ...withImgs()
        };
      }
      ackId = Number(ackJson?.id);
    } catch (error) {
      const why = describeNetError(error);
      const noService = /房间服务没开着|刚断了一下/.test(why);
      return {
        ok: false,
        isError: true,
        // 服务没开 ≠ 她没动。前者她应该去把房间打开（或者干脆先别管），
        // 后者才是「这句话没落地」。混在一起她就会说「我这边只收到没送到」。
        text: noService
          ? '话没送到演出页（' + why + '）。不是她没动 —— 是这个服务现在没开着，她那边一帧都没收到。'
          : '话没送到演出页（' + why + '）。她那边什么都没变。',
        ...withImgs()
      };
    }
  }

  // 她自己按的发布：回执里那句话说得很清楚（发没发成、还剩几张），直接用，不必再靠房间变化猜。
  if (wantPublish) {
    const said = String(ackJson?.text ?? ackJson?.why ?? '').trim();
    const okPublish = ackJson?.landed === true && ackJson?.ok !== false;
    const head = okPublish ? '发出去了' : '没发成';
    return {
      ok: okPublish,
      isError: !okPublish,
      text: (said || head) + (shot ? '\n（发出去的那张，我眼睛看着是这样的 —— 见下面这张图。）' : ''),
      ...withImgs()
    };
  }

  // 只看图、没说话：把看见的东西交回去，别拿「房间里没动静」去评价它。
  // 2026-11-21：现在可能有两张（屋子 + 纸），各说各的那一句；只有屋子时别再说
  // 「画板上没有能看的画」—— 她要的是屋子，画板空着不是失败。
  if (!say) {
    const lines = [];
    if (roomShot?.text) lines.push(roomShot.text);
    if (shot?.text) lines.push(shot.text);
    if (!lines.length) lines.push('眼睛这一下什么都没拿到（屋子那张和画板那张都没取回来）。');
    return {
      ok: true,
      isError: false,
      text: lines.join('\n'),
      ...withImgs()
    };
  }

  const idText = Number.isFinite(ackId) ? '（编号 ' + ackId + '）' : '';
  if (!before) {
    return {
      ok: true,
      isError: false,
      text: '演出页收下了这句话' + idText + '，但它现在没在报房间状态，我看不出她动没动 —— 别当成她已经照做了。',
      ...withImgs()
    };
  }

  const beforeDigest = roomDigest(before);
  let after = before;
  let moved = false;
  const rounds = pollMs > 0 ? Math.ceil(observeMs / pollMs) : 0;
  for (let i = 0; i < rounds; i += 1) {
    await sleepImpl(pollMs);
    try { after = await readRoom(roomUrl, fetchImpl); } catch { continue; }
    if (roomDigest(after) !== beforeDigest) { moved = true; break; }
  }

  const nowText = formatRoomLine(after) || '（房间字段不全，读不出描述）';
  if (moved) {
    // 桌宠动作有明确的落地回执，比「她动身了」精确得多（走了几步、做了什么）。
    if (ackJson?.flow === 'pet' && ackJson.landed !== false) {
      return { ok: true, isError: false, text: '她在桌宠身上做成了：' + String(ackJson.pet || '动了一下') + '。', ...withImgs() };
    }
    return { ok: true, isError: false, text: '演出页收下了这句话' + idText + '，她动身了。现在：' + nowText, ...withImgs() };
  }
  return {
    ok: true,
    isError: false,
    text: '演出页收下了这句话' + idText + '，' + explainNoMove(ackJson) + ' 现在：' + nowText,
    ...withImgs()
  };
}
