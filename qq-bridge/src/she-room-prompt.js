// 「你的房间」注入行：演出页（she/，127.0.0.1:8780）此刻她在哪儿、在做什么、灯、待了多久。
//
// 硬边界：
//   · 本模块全部同步、零网络。房间快照由 she-room.js 的消费者在既有轮询里顺带取回
//     （每 tick 一次 GET /api/room），这里只读那份缓存 —— 提示词路径一旦发请求，
//     整个回合都会被一个关着的窗口拖住。
//   · 取不到 / 过期 / 字段不全 → 整段不注入，一行都不编：她不该读到一只编出来的房间，
//     也不该读到「房间数据获取失败」这种运维话术。
//   · 只注入位置、在做什么、灯（亮在哪/暗在哪）、待了多久；有任务时点一句。
//     不注入 /api/room 里的 memory（那四条旧记忆另有去处），不写房间规矩。

export const SHE_ROOM_PROMPT_DEFAULTS = {
  enabled: true,
  includeInPrompt: true,
  // 快照超过这个岁数就当没有：演出页每 2 秒上报一次，15 秒没动静说明它已经不在看了。
  maxAgeMs: 15000,
  // v2 = 第二版处境快照（能力清单 / 精力 / 窗外）是否注入。
  // 默认关：关着时本模块行为与 v8 逐字一致。房间侧 /api/awareness 的总闸关掉后，
  // /api/room 不再带 v2 字段，这里也会自动退回老行为 —— 两道人工开关。
  v2: false
};

// 第二版处境分段。tag 白名单：房间侧 awareness.mjs 生成措辞，这里只拼装、不重写，
// 也不接受任意 tag —— 万一 /api/room 被别的程序顶了，不会把来路不明的文本注入人格提示词。
// 目前只认这三个 tag。recent 故意不开：房间侧的旁白是第三人称（「她躺回床上」），
// 一旦放进她的处境就会读成「另一个她」。P2 做第一人称经历回流时再单独加。
const V2_TAG_LABELS = Object.freeze({
  feeling: '身上的感觉',
  outside: '窗外',
  cando: '你现在能做的事',
  // P3 末端功能：她亲眼看见 / 亲手做过的事，第一人称、带时限，不是事后日报。
  recent: '刚才'
});
const V2_MAX_LINE_CHARS = 500;
const V2_MAX_LINES = 8;

let snapshotSource = null;

/** 桥接启动时把「哪里能取到房间快照」交给本模块（she-room.js 消费者的 roomSnapshot()）。 */
export function setSheRoomSnapshotSource(source) {
  snapshotSource = typeof source === 'function' ? source : null;
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 4343267 → 「1 小时 12 分钟」。只给够用的粗细：秒、分钟、小时、天。 */
export function formatRoomDuration(ms) {
  const total = Math.floor(Number(ms) / 1000);
  if (!Number.isFinite(total) || total < 0) return '';
  if (total < 60) return total + ' 秒';
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return minutes + ' 分钟';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes - hours * 60;
    return rest ? hours + ' 小时 ' + rest + ' 分钟' : hours + ' 小时';
  }
  const days = Math.floor(hours / 24);
  const restHours = hours - days * 24;
  return restHours ? days + ' 天 ' + restHours + ' 小时' : days + ' 天';
}

/**
 * GET /api/room 的一句话描述。任何一个字段缺了都返回 ''：
 * 宁可不注入，也不描述半个房间。
 */
export function formatRoomLine(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.ready !== true) return '';
  const at = asText(data.at);
  const doing = asText(data.doing);
  if (!at || !doing) return '';
  const sinceMs = Number(data.sinceMs);
  if (!Number.isFinite(sinceMs) || sinceMs < 0) return '';
  if (!Array.isArray(data.lit) || !Array.isArray(data.dark)) return '';
  const spots = data.spots && typeof data.spots === 'object' ? data.spots : {};
  const label = (key) => asText(spots[key]) || asText(key);
  const goingTo = asText(data.goingToLabel) || asText(data.goingTo);

  let line = '你现在在' + at + '（' + doing + '）';
  if (data.onTheWay === true && goingTo) line += '，正往' + goingTo + '去';
  line += '，在这儿已经待了 ' + formatRoomDuration(sinceMs) + '。';

  const lit = data.lit.map(label).filter(Boolean);
  const dark = data.dark.map(label).filter(Boolean);
  if (lit.length || dark.length) {
    const pieces = [];
    if (lit.length) {
      const lamp = asText(data.light);
      pieces.push('灯亮在' + lit.join('、') + (lamp ? '（' + lamp + '）' : ''));
    }
    // 与房间侧 awareness.mjs 的处境逐字一致：夜里只是没开那几盏灯，家具都在、看得见轮廓。
    // 早先那句只说「暗着」，她转述成「全黑着，是不是没修好」—— 同一件事要说法一致。
    // 2026-11-21：「只是看不太清」也删了 —— 演出页加了环境光，轮廓真的看得见，
    // 再说看不清她就会瞎猜那边是空的。哪儿有什么由房间侧的 room.layout 接着讲。
    if (dark.length) pieces.push(dark.join('、') + '那边没开灯，家具都在');
    line += pieces.join('，') + '。';
  }
  const task = asText(data.taskLabel);
  if (task) line += '手头在' + task + '。';
  line += paperLine(data);
  return line;
}

/**
 * 画板上那张纸「我还没低头看过」——这是她自己的记账（artwork.mjs 的 seenAt），
 * 不是别人替她记的提醒。2026-11-21：她画完 13:01，13:29 才被问到「能看见图吗」，
 * 中间没有任何一处告诉过她「画板上还摊着一张我没看过的纸」，她就照着标签回
 * 「只塞给我一句文字描述」。没看过就一直在（不再受 10 分钟时限）；
 * 真看过一次就不念了 —— 看过就是看过了。
 *
 * 单独成函数是因为 v2 那条路会拿房间侧给的 room 行**替代**老 base：
 * 只在 base 里加，等于白加（v2 开着时根本走不到）。
 */
export function paperLine(data) {
  const view = data && typeof data === 'object' ? data.artworkView : null;
  if (!view || view.has !== true || view.lookedAt) return '';
  const title = asText(view.title);
  return title
    ? '画板上还摊着我画的那张《' + title + '》，我一直没低头看过。'
    : '画板上还摊着我画的那张，我一直没低头看过。';
}

/**
 * 第二版：在老的那行【你的房间】后面追加房间侧生成的处境分段。
 * 硬边界和老函数一样 —— 老字段不全就整段不注入，半个房间也不描述。
 * v2 缺失 / 版本不对 / lines 不是数组 → 逐字退回 v8 的那一行。
 */
export function formatRoomV2(data) {
  // 老字段必须先验过：哪怕房间侧给了 room 行，半个房间也不描述。
  const base = formatRoomLine(data);
  if (!base) return '';
  const v2 = data?.v2;
  if (!v2 || v2.version !== 2 || !Array.isArray(v2.lines)) return '【你的房间】' + base;

  const parts = [];
  let used = 0;
  for (const line of v2.lines) {
    if (used >= V2_MAX_LINES) break;
    if (!line) continue;
    // room 行也走房间侧那份措辞：这样页面「她此刻读到的处境」和真正注入的
    // 逐字相同，不会出现两处各写一版、以后漂移。
    const label = line.tag === 'room' ? '你的房间' : V2_TAG_LABELS[line.tag];
    if (!label) continue;
    const text = asText(line.text);
    if (!text || text.length > V2_MAX_LINE_CHARS) continue;
    // recent 是 P3 末端功能的「我亲眼看见 / 我亲手做过」。只收第一人称，
    // 第三人称旁白（「她躺回床上」）一律丢 —— 否则又会读成「另一个她」。
    if (line.tag === 'recent' && !text.startsWith('我')) continue;
    parts.push('【' + label + '】' + text);
    used += 1;
  }
  // 房间侧没给 room 行（或被脏数据挡掉）时补老的那一行，别让她少读一段房间。
  if (!parts.length || !parts[0].startsWith('【你的房间】')) parts.unshift('【你的房间】' + base);
  // 画板上那张没看过的纸：v2 的 room 行会替代老 base，所以得在这里补一次。
  // 但 v2 那条路自己也会念「这张我还没亲眼看过」（artwork.senses，带 10 分钟时效）——
  // 已经说了就不重复；过了时效它不念了，这句接上，纸就一直在她眼前，直到她真看过。
  const paper = paperLine(data);
  if (paper && !parts.join('\n').includes(paper) && !parts.join('\n').includes('没亲眼看过')) {
    parts[0] += paper;
  }
  return parts.join('\n');
}

/**
 * 第二版：房间此刻在不在线、她是不是真站在窗边、v2 是否接管。
 * 同步、零网络，只读 she-room.js 缓存的快照。给 withSlangContext 判定
 * 「天气还该不该由 QQ 侧每轮注入」用 —— 房间在线且 v2 开着时，
 * 天气只有一个来源：她自己走到窗边亲眼看见（房间 P3 末端功能）。
 * 房间没开/快照过期时 live=false，调用方保留第一版行为，不擅自改旧链路。
 */
export function sheRoomState(cfg = {}, options = {}) {
  const empty = { live: false, v2: false, atWindow: false, state: '' };
  try {
    const settings = { ...SHE_ROOM_PROMPT_DEFAULTS, ...(cfg?.socialV2?.sheRoom ?? {}) };
    const v2 = settings.v2 === true && settings.enabled !== false && settings.includeInPrompt !== false;
    const snapshot = snapshotSource ? snapshotSource() : null;
    const data = snapshot?.data;
    const atMs = Number(snapshot?.atMs);
    const rawNow = Number(options.now);
    const now = Number.isFinite(rawNow) ? rawNow : Date.now();
    const wanted = Number(settings.maxAgeMs);
    const maxAgeMs = Number.isFinite(wanted) && wanted > 0 ? wanted : SHE_ROOM_PROMPT_DEFAULTS.maxAgeMs;
    const live = Boolean(data && data.ready === true && Number.isFinite(atMs) && atMs > 0 &&
      now - atMs <= maxAgeMs);
    return {
      live,
      v2,
      atWindow: live && (data.state === 'window' || data.atKey === 'window' || data.at === '窗边'),
      state: live ? asText(data.state) : ''
    };
  } catch {
    return empty;
  }
}

/**
 * 提示词里那一段。返回 '' = 整段不注入。
 * 同步、零网络：只读 she-room.js 缓存下来的快照。
 */
export function sheRoomLine(cfg = {}, options = {}) {
  try {
    const settings = { ...SHE_ROOM_PROMPT_DEFAULTS, ...(cfg?.socialV2?.sheRoom ?? {}) };
    if (settings.enabled === false || settings.includeInPrompt === false) return '';
    const snapshot = snapshotSource ? snapshotSource() : null;
    const data = snapshot?.data;
    if (!data) return '';
    const atMs = Number(snapshot?.atMs);
    if (!Number.isFinite(atMs) || atMs <= 0) return '';
    const wanted = Number(settings.maxAgeMs);
    const maxAgeMs = Number.isFinite(wanted) && wanted > 0 ? wanted : SHE_ROOM_PROMPT_DEFAULTS.maxAgeMs;
    const rawNow = Number(options.now);
    const now = Number.isFinite(rawNow) ? rawNow : Date.now();
    if (now - atMs > maxAgeMs) return '';
    if (settings.v2 === true) return formatRoomV2(data);
    const line = formatRoomLine(data);
    if (!line) return '';
    return '【你的房间】' + line;
  } catch {
    return '';
  }
}
