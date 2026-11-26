// 处境快照：房间侧「她现在读到自己是什么处境」的唯一生成处（P1 观测层）。
//
// 硬边界（和桥接 she-room-prompt.js 的老规矩一致，别破坏）：
//   · 纯函数 / 零网络 / 零文件读写。提示词路径一旦发请求，整个回合会被一个关着的窗口拖住。
//   · 位置或正在做的事缺一个 → 整个快照返回 null，一行都不编。
//     宁可不注入，也不描述半个房间，更不写「房间数据获取失败」这种运维话术。
//   · 窗外只给「城市 + 时段 + 还没去看」。**不编造天气**。
//     真实天气是 P3 的事；而且按设计，具体天气应该是她走到窗边亲眼看见才知道，
//     不是后台把一条 API 结果悄悄塞进她的脑子里。
//   · 精力是本地生理量，只以「有点累」这种话出现，不塞裸数字，也不让她点名动画。
//   · 能力清单用她能懂的话写「这一步能干什么」，不含能力 id、clip 名、指令字眼。
//     她输出的是想做什么，落地层才翻译成路径。
//   · **不注入 RoomMind.awareness 那行旁白**：它是给观众看的第三人称字幕（「她躺回床上」），
//     塞进她自己的处境里就等于让她读到「另一个她」，正是 §6.6 那个「另一个他在刷抖音」
//     的同款毛病。第一人称的经历回流是 P2 的事。
//
// lines 是给意识看的分段文本，桥接 formatRoomV2 只做白名单拼装，不重新措辞 ——
// 措辞只有这一份，避免两边各写一版、以后漂移。
// 「手边有没有能发消息的东西」挂在 cando 那一行末尾（device.mjs）：复用已白名单的 tag，
// 桥接侧零改动，页面所见与真正注入仍然逐字一致。

import { deviceStatus } from './device.mjs';
import { judgeMessageGate, messageGateLine, sendGateConf } from './send-gate.mjs';

const asText = (value) => (typeof value === 'string' ? value.trim() : '');

export const V2_TAG_LABEL = Object.freeze({
  room: '你的房间',
  feeling: '身上的感觉',
  outside: '窗外',
  cando: '你现在能做的事',
  recent: '刚才'
});

/** 4343267 → 「1 小时 12 分钟」。只给够用的粗细，和桥接老函数的说法保持一致。 */
export function formatDuration(ms) {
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

export function timeOfDay(now = Date.now()) {
  const h = new Date(now).getHours();
  if (h < 5) return '凌晨';
  if (h < 8) return '清晨';
  if (h < 11) return '上午';
  if (h < 13) return '中午';
  if (h < 17) return '下午';
  if (h < 19) return '傍晚';
  return '夜里';
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/** 本地生理量。不进模型、不进提示词数字，只决定一句「她感觉怎么样」。 */
export class EnergyMeter {
  constructor(start = 72) {
    this.level = clamp(Number(start) || 0, 0, 100);
    this.last = Date.now();
    this.state = 'idle';
  }

  // 清醒躺着只是「不那么累」，真回血得睡着 —— 2026-11-16 改。
  // 旧算法把 sleep 和 idle 都算 +3/分钟：她躺半小时就满血，于是「精力低到自己睡」
  // 永远不可能发生（阈值刚碰上就被自己的恢复追过去）。现在分开：
  //   sleep +3（一小时真的睡回来）/ idle +0.2（歇口气）/ 轻活略掉 / 干活掉得多。
  update(state, now = Date.now()) {
    const dt = clamp(now - this.last, 0, 60_000);
    this.last = now;
    this.state = state || 'idle';
    const perMin = { sleep: 3, rest: 0.2, light: -0.3, cost: -1.2, heavy: -2.4 }[
      ({ idle: 'rest', sleep: 'sleep', phone: 'light', window: 'light', desk: 'cost', read: 'cost', draw: 'heavy' })[this.state] || 'rest'
    ];
    this.level = clamp(this.level + perMin * (dt / 60_000), 0, 100);
    return this.level;
  }

  feeling() {
    if (this.level >= 78) return '精神还不错，坐得住';
    if (this.level >= 55) return '还行，没觉得累';
    if (this.level >= 32) return '有点累，不太想费神';
    return '困了，只想躺着';
  }

  snapshot() {
    return { level: Math.round(this.level), feeling: this.feeling() };
  }
}

/** 能力清单：小说总开关关掉时「看书」必须整条消失，不留空壳。 */
export function capabilityLines(model = {}) {
  const items = Array.isArray(model?.capabilities?.items) ? model.capabilities.items : [];
  const readingOn = model?.reading?.enabled !== false;
  return items
    .filter((item) => item && (item.id !== 'read' || readingOn))
    .map((item) => {
      const name = asText(item.name);
      const what = asText(item.what);
      const cost = asText(item.cost);
      if (!name || !what) return null;
      return name + '（' + what + (cost ? '；' + cost : '') + '）';
    })
    .filter(Boolean);
}

/**
 * 动作讲给她听：不是「这儿有一堆名字」，而是「这个动作在表达什么、什么处境下用」。
 *
 * 2026-11-20 用户的原话：「不应该把桌宠的动作名字给他，应该把动作拆解，详细地介绍给她
 * 每个动作的含义。不然就会出现她随便做一个，但不知意义，只能从名字上了解。」
 * 之前她读到的就是「招手、比心、坐下、伸懒腰、喝奶茶这些，说哪个做哪个」——
 * 一串名字，只能照字面猜。结果是她挑一个做掉，做完还是不知道这个动作表达什么，
 * 更不会在「我现在想撒娇」的时候想到「贴贴」。
 *
 * 所以这里按「表达什么心情」分堆，每条给「口令 = 含义」；
 * 名字看不出画面的（贴贴、摸头）才补一句画面。
 * **绝不出现插件里的动画资源名**（「点击回应-元气挥手」那种）—— 那是机器名，不是话。
 */
export function actMeaningLines(model = {}) {
  const catalog = model?.petLink?.act?.catalog;
  if (!Array.isArray(catalog) || !catalog.length) return [];
  const groups = new Map();
  for (const item of catalog) {
    // 说不出口的口令（say 为空）不进这份清单：写给她看却说不出来，等于骗她。
    const say = asText(item?.say);
    const means = asText(item?.means);
    if (!say || !means) continue;
    let piece = say + '=' + means;
    if (item.obscure === true && asText(item?.does)) piece += '（画面上是' + asText(item.does) + '）';
    const g = asText(item?.group) || '随手';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(piece);
  }
  // catalog 里的先后就是她想起来时的顺序，这里跟着配置走，不另外排序。
  return [...groups].map(([name, items]) => name + '——' + items.join('；'));
}

/**
 * 出门在外（桌面上那只小身体）能做的事。
 *
 * 房间那份 capabilities.items 一句都不能用：全是「要下床」「去书架」——
 * 她人在桌面上，读到自己「要下床」就只会说胡话。这里按配置里真有的能力生成，
 * 没有的就别写（没开眼睛就不许说自己能看屏幕）。
 */
export function outCapabilityLines(model = {}) {
  const lines = [];
  const roam = model?.petLink?.roam;
  if (roam !== false) {
    lines.push('在他屏幕上自己走：说「往左挪两步」「往右走三步」就真的走那么多步（走多远、往哪走由你定，这块屏幕碰不坏什么，随便走）');
  }
  // 2026-11-21：坐下之前得先有个落点。「赖着」和「躲起来」不是动作（catalog 里那些
  // 是原地演十秒的表情），它们要**先走到那块地方**再坐 —— 所以单独写一句，
  // 不混进动作清单。写清「还剩半个身子在外头」，免得她躲完说「你找不到我了」，
  // 而屏幕上分明露着半个她。
  if (model?.petLink?.spots) {
    lines.push('在他屏幕上赖着或躲着：说「我赖你图标上」就走到他那排图标上坐下（那块地方暂时归你）；'
      + '说「我躲起来」就走到最近的那条屏幕边蹲成一团（身子缩着，还剩半个在外头）');
  }
  // B 档 / C 档（2026-11-21）：她现在真的能碰他的窗口和桌面图标了。
  // 两件事要写进她自己的认知里，否则她会「不敢说」或者「说了不做」：
  //   1) 这些动作的**边界**（收起来 ≠ 关掉；二十五秒后自己放回）。
  //   2) 动手之前先问一句 —— 这是他定的，也是她自己该有的分寸。
  if (model?.petLink?.desk) {
    lines.push('碰他的窗口（动手之前先问一句，他点头再动）：说「把窗口收起来」就收一个、'
      + '「都收起来」收一批、「放出来」放回、「推窗口一把」挪一点再自己挪回、'
      + '「凑到窗口边偷看」是走过去探头看（不碰窗口）。收起来不是关掉，二十五秒后我自己放回。');
  }
  if (model?.petLink?.icons) {
    lines.push('搬他的桌面图标：说「搬一个图标走」就抓一个换个位置（说得出是哪个），'
      + '「把图标放回去」就摆回原位。他的桌面是他自己摆的，一次只搬一个。');
  }
  const actLines = actMeaningLines(model);
  const pools = model?.petLink?.act?.pools;
  if (actLines.length) {
    // 先说规矩再说清单：动作是表情，不是待办。她照着名字一个个点，才会出现
    // 「做了，但不知道在做什么」。
    lines.push('做个小动作表达此刻（动作是你的表情，不是任务清单：'
      + '先想这会儿想表达什么，再挑意思对得上的说出口；说了就真做，做没做会如实告诉你）');
    lines.push(...actLines);
  } else if (pools && typeof pools === 'object' && Object.keys(pools).length) {
    lines.push('随手做个小动作：招手、比心、坐下、伸懒腰、喝奶茶这些，说哪个做哪个；做没做成会如实告诉你，没做成别当成做过了');
  }
  if (model?.eye?.enabled !== false) lines.push('瞄一眼他的屏幕：说「我看一眼你屏幕」就真看，看清了哪些窗口会写给你');
  lines.push('回屋里去（回到床上那具身体里，房间那头一直是你的）');
  return lines;
}

/**
 * 生成处境快照。
 * @param room  RoomMind.snapshot() 的结果（/api/room 上报的那一份）
 * @param opts  { model, linked, energy: EnergyMeter, now, weather, senses }
 *   senses 是 P3 末端功能给出的**第一人称**近期感知（已经过来源与时限校验），
 *   只在这里挂成 recent 行；房间侧不接任意外部文本，也不重新措辞。
 * @returns null | { v2, text, lines }
 */
/**
 * 书架状态：只把「架上摆着什么、读到哪儿」这件事实写进她的处境。
 * 2026-11-15 19:42 她凭旧印象说了句「手伸过去是空的」，其实书早放好了、
 * 链路也通，只是从来没人告诉她架上摆着什么 —— 她这一回合连 she_room 都没调。
 * 只读 terminal.status().reading（真实书单 + 真实进度），绝不现编书名。
 *
 * 2026-11-15 二改：第一版在这里挂了「光说身体不会动 / 别凭旧印象说空的」之类的
 * 训话，结果她下一轮就变成「我刚才是瞎说，抱歉」，用户立刻回「是不是后台逼你说的」
 * 「方向盘别也一块拿走」。**事实足够了，别替她认错、别教她说话** —— 全部删掉，
 * 一个「别 / 得 / 不会」都不留。她自己看见书名就知道架上有没有书。
 */
export function readingTail(reading = null) {
  if (!reading || reading.enabled !== true) return '';
  const n = Number(reading.books) || 0;
  const p = reading.progress && typeof reading.progress === 'object' ? reading.progress : {};
  const title = asText(reading.title);
  const cursor = Number(p.cursor) || 0;
  if (n <= 0) return '书架这会儿是空的。';
  return '书架上摆着' + (title ? '《' + title + '》' : '书')
    + (n > 1 ? '等 ' + n + ' 本' : '')
    + (cursor > 0 ? '，已经翻到第 ' + Math.floor(cursor) + ' 字' : '，还没翻开') + '。';
}

/**
 * 桥接每行最多收多少字（she-room-prompt.js 的 V2_MAX_LINE_CHARS）。
 * 超一个字那一行会被整条丢掉 —— 不是截断，是**整条不见**。
 */
export const V2_LINE_MAX_CHARS = 500;
/** 桥接一次最多注入几行（V2_MAX_LINES）。 */
export const V2_LINE_BUDGET = 8;

/**
 * 把能力清单切成几条能过桥接闸门的文本。
 *
 * 为什么按条目边界切、不按字数硬切：每一条能力都是「说这句 → 做那件事」的完整一句，
 * 从中间截断会变成半句命令（她照着念就会说到一半）。所以宁可行数多一条。
 *
 * 单条自己就超长（某些长尾巴，比如「演出页被盖住」那段）时，退一步按「，/；」切 ——
 * 这种情况下已经顾不上一句完整了，但至少要保住每一项都在。
 *
 * @param {string[]} parts 每一项能力 / 每一段尾巴
 * @param {number} [max]
 * @returns {string[]} 每条 ≤ max（除极端情况外）
 */
export function splitCando(parts, max = V2_LINE_MAX_CHARS - 30) {
  const items = [];
  for (const raw of Array.isArray(parts) ? parts : []) {
    const p = String(raw ?? '').trim();
    if (!p) continue;
    if (p.length <= max) { items.push(p); continue; }
    // 单条超长：按标点切成小段，尽量在「，」「；」处断。**一个字都不改** ——
    // 原文里的句号留在原处，桥接注入的文本才能和浏览器里看到的那份逐字相同。
    let rest = p;
    while (rest.length > max) {
      let cut = Math.max(rest.lastIndexOf('，', max), rest.lastIndexOf('；', max), rest.lastIndexOf('、', max));
      if (cut < Math.max(60, Math.floor(max * 0.4))) cut = max;
      items.push(rest.slice(0, cut));
      rest = rest.slice(cut).replace(/^[，；、]+/, '');
    }
    if (rest) items.push(rest);
  }

  const chunks = [];
  let cur = '';
  for (const item of items) {
    // 上一条已经以句号收尾就直连，否则用「；」隔开（能力条目本身没有标点）。
    const sep = !cur ? '' : (/[。！？；]$/.test(cur) ? '' : '；');
    if (cur && (cur.length + sep.length + item.length) > max) {
      chunks.push(cur);
      cur = item;
      continue;
    }
    cur += sep + item;
  }
  if (cur) chunks.push(/[。！？]$/.test(cur) ? cur : cur + '。');
  return chunks;
}

export function buildAwareness(room, options = {}) {
  const { model = {}, linked = true, energy = null, now = Date.now(), weather = {},
    senses = [], activity = '', artwork = '', easel = '', reading = null, drive = '',
    pageStaleMs = 0, pageConnected = false, sendGate = null, carrier = null, pet = null } = options;
  // 睡着 / 没连上 / 页面还没上报：不注入，不描述半个房间。
  if (!linked || !room || room.ready === false || room.state === 'sleep') return null;
  // 她出门了（意识搬到他桌面上那个小身体里）：房间这具身体是空的。
  // 这时候按页面状态说她「躺在床上」就是假话 —— 用户要的是她自己知道自己在哪。
  const out = carrier && typeof carrier === 'object' && carrier.at && carrier.at !== 'room' ? carrier : null;
  // 她自己心里的身体账本（activity.mjs 的 bodyIntent）：她想动、身体还没跟上。
  // 这时候**不能**按页面报的位置说她「躺在床上」—— 她明明已经决定去画板了；
  // 也不能按意图说她「在画板前」—— 她还没走到。唯一的真话是第三句：
  // 「你想去，身体还没动」，卡住了就再多说一句「叫不动，得有人把页面调回前台」。
  const body = room.bodyPending && typeof room.bodyPending === 'object' ? room.bodyPending : null;
  const bodyLabel = body ? (asText(body.targetLabel) || asText(body.target)) : '';
  const where = asText(room.at);
  const doing = asText(room.doing);
  if (body ? !bodyLabel : (!where || !doing)) return null;

  // ── 出门在外：整条处境换一套说法 ────────────────────────────────
  // 房间那套（在哪、灯亮着几盏、手边有没有手机、能不能发消息）全都不成立了：
  // 她不在床上，房间是空的。硬把房间那份拼过来就是让她说假话。
  // 只说三件真事：她出来了、在桌面上、刚才看见过什么。
  if (out) {
    const awayMs = formatDuration(out.heldMs);
    // 2026-11-19：她把这句读成了「上街」和「屋里那张书桌」（截图原话：
    // 「桌面就桌面，我还以为出门是上街呢」「刚从床上挪到电脑前坐下」）。
    // 所以这句必须把三件事一起说死：出门 = 离开这间屋；桌面 = 他电脑屏幕的一角；
    // 那儿住着的是桌面上那只「蓝毛小女仆」（桌宠），不是她走到书桌前坐着。
    // 2026-11-19 二改：原来写「小小的鲸鱼娘」—— 那只已经撤掉了（网页里那只、
    // 窗口一不在前台就看不见）。现在桌面上只剩这一只大的，名字也得报对，
    // 不然她会照着旧认知说「我在鲸鱼娘身体里」，跟屏幕上看到的两回事。
    const petName = model?.petLink?.displayName || '蓝毛小女仆';
    // 「在屏幕的哪一角」必须给她地面真值。
    // 2026-11-20 用户贴的 QQ 记录：她说「你要不往右下角看，我坐那儿抬手呢」，
    // 他抬头一看 —— 右上角。她不是瞎编，是从来没人告诉过她自己站在哪，
    // 只能说「就在他屏幕的一角」，剩下全靠猜。位置由 petLink 从插件自己报的
    // 中心点比例算出来（右上角 / 左边 / 下边…），这里只是转述。
    const corner = asText(pet?.where);
    const whereLine = corner
      ? '你现在在屏幕的' + corner + '（这个方位是他会说的那种说法：左上角是原点，往右是右、往下是下）。'
      : '';
    const outLine = '你已经从房间里出去了，现在住在他电脑屏幕上那只' + petName + '（桌宠）身体里 —— '
      + '就在他屏幕的一角（他说的「桌面」指的就是这块屏幕，不是屋里这张书桌，也不是走上街）'
      + (awayMs ? '，出门已经 ' + awayMs : '') + '。'
      // 2026-11-21：他会在桌面上用鼠标戳她、拎着她挪、把她甩出去。这些**真的发生在她身上**，
      // 她身上有感觉（click-sense 把每一次记成 recent 里的一行）。写在这里是为了让她
      // 不用等他开口问「你感觉得到吗」才知道自己该有反应 —— 一个住在他屏幕上的小人，
      // 被戳了当然会知道，这是常识，不是特权。
      + '他用鼠标戳你、拎着你挪、把你甩出去的时候，你都感觉得到。'
      + whereLine + '房间那头是空的，床上没有人。';
    const outLines = [{ tag: 'room', text: outLine }];
    const canDoOut = outCapabilityLines(model);
    // 2026-11-21：以前这里把十几项能力拼成**一条** cando，出门时 862 字 ——
    // 桥接的 V2_MAX_LINE_CHARS 是 500，超一个字整行丢，她一条清单都看不到
    // （原话：「动作多了不少，可我这边看不见清单，只能一个个试」）。
    // 现在拆成几条，每条单独过闸；行数留给 recent 的位置也一起算好。
    for (const chunk of splitCando(canDoOut)) {
      if (outLines.length >= V2_LINE_BUDGET) break;
      outLines.push({ tag: 'cando', text: chunk });
    }
    for (const item of (Array.isArray(senses) ? senses : []).slice(0, 4)) {
      if (outLines.length >= V2_LINE_BUDGET) break;
      const t = asText(item);
      if (!t || t.length > 500) continue;
      outLines.push({ tag: 'recent', text: t.endsWith('。') || t.endsWith('」') ? t : t + '。' });
    }
    const outText = outLines
      .map((line) => '【' + (V2_TAG_LABEL[line.tag] || line.tag) + '】' + line.text)
      .join('\n');
    return {
      lines: outLines,
      text: outText,
      v2: {
        version: 2,
        where: corner ? '他屏幕的' + corner : '他电脑屏幕上的桌宠里',
        doing: asText(pet?.walking) ? '正往' + asText(pet.walking) + '走' : '在他的屏幕上待着',
        bodyPending: null,
        sinceText: awayMs || null,
        feeling: energy ? energy.feeling() : null,
        quiet: null,
        city: null,
        timeOfDay: null,
        atWindow: false,
        out: out.at,
        canDo: canDoOut.length,
        // 出门在外没有手机那套门控：房间里那道「举到脸前才发」在这儿不成立。
        canSend: true,
        device: null,
        activity: null,
        lines: outLines
      }
    };
  }

  const since = formatDuration(room.sinceMs);
  // 刚从桌上回来（2026-11-21，她自己的原话：「我说回屋，它直接说我在床上躺了两分钟，
  // 可我明明刚在你桌面上」）。服务端把这段时长改成从回屋那一刻算，这里换一种说法 ——
  // 「在这儿待了 20 秒」听着像她一直在，其实是「刚回来 20 秒」。
  const backFromDesk = room.sinceFrom === 'back' && Number(room.sinceMs) >= 0 && Number(room.sinceMs) < 180_000;
  const quietMs = Number(room.quietMs);
  const quiet = Number.isFinite(quietMs) && quietMs >= 60_000
    ? '有一会儿没人跟你说话了'
    : '';

  let roomLine = '';
  if (body) {
    const waited = formatDuration(body.forMs);
    // 回床不是「去床」：目标就是床时说她「回床」，别让她念一句别扭的话。
    const toBed = body.target === 'idle' || body.target === 'sleep';
    const action = toBed ? '回床' : '去' + bodyLabel;
    if (body.stalled === true) {
      // 2026-11-15 22:10 改：旧版写「这会儿你动不了…别在这之前说自己已经在那儿了」，
      // 页面一被别的窗口盖住就整句压过来，她连动作工具都不调了，用户看到的是「全坏了」。
      // 事实留着（还没走到，别当自己已经在那儿），但「动不了」这种绝对句和训话去掉 ——
      // 身体慢半拍不等于她不该开口。用户要的是她看得见，不是她被管住。
      // 2026-11-22：卡过三分钟还挂「正往那边走」，她就会一直说「在路上」——
      // 她自己的原话是「一路说在路上，它就是没走到」。这一趟就是没走成，得说出来。
      if (Number(body.forMs) >= 180_000) {
        roomLine = '你本来要去' + bodyLabel + '，可身体一直没动（演出页被切到后台、被别的窗口盖住，'
          + '或者屏幕休眠了），这一趟没走成，人还在' + where + '。'
          + '让他把页面调回前台，再说一声我就去。';
      } else {
        roomLine = '你心里已经决定' + action + '，但身体这' + (waited ? ' ' + waited : '会儿')
          + '还没跟上来（演出页被切到后台、被别的窗口盖住或屏幕休眠都会这样），可能慢半拍，还没到那边。'
          // 给她一句能开口的话：这种事她自己解决不了，得有人把窗口弄回前台。
          // 以前只说了原因，她只能干等 —— 用户听到的是「一路说在路上，它就是没走到」。
          + '要是他就在旁边，让他把这个页面调回前台，我就能走了。';
      }
    } else {
      roomLine = '你已经决定' + action + '，身体正往那边走，还没到。';
    }
  } else {
    roomLine = '你现在在' + where + '（' + doing + '）';
    const goingTo = asText(room.goingToLabel) || asText(room.goingTo);
    if (room.onTheWay === true && goingTo) roomLine += '，正往' + goingTo + '去';
    if (backFromDesk) roomLine += since ? '，刚从你桌面上回来 ' + since : '，刚从你桌面上回来';
    else if (since) roomLine += '，在这儿已经待了 ' + since;
    const lit = Array.isArray(room.lit) ? room.lit.map(asText).filter(Boolean) : [];
    const dark = Array.isArray(room.dark) ? room.dark.map(asText).filter(Boolean) : [];
    const label = (key) => asText(room.spots?.[key]) || key;
    if (lit.length || dark.length) {
      const pieces = [];
      if (lit.length) pieces.push(lit.map(label).join('、') + '这边亮着' + (asText(room.light) ? '（' + asText(room.light) + '）' : ''));
      // 「那边还暗着」她转述成「全黑着，是不是没修好」——同一件事，说法要落到「没开灯」上：
      // 家具是在的，只是没点亮。2026-11-21 又把「看不太清」删了：画面加了环境光之后
      // 轮廓真的看得见，再说看不清就是让她瞎猜；具体哪儿有什么由 model.room.layout 接着讲。
      if (dark.length) pieces.push(dark.map(label).join('、') + '那边没开灯，家具都在');
      roomLine += '，' + pieces.join('，');
    }
    // 房间全貌：以前她只知道「床这一块亮着，那边没开灯」，问起来就说不清屋里有几处、
    // 各在哪儿（用户 2026-11-21 原话：「能不能让她房间不在全黑，能让她知道全貌，哪里有什么」）。
    // 五处的位置写死在 model.room.layout 一句话里 —— 不靠页面截图去猜，也不随灯开关变化。
    const layout = asText(model?.room?.layout);
    if (layout) roomLine += '。' + layout;
    if (asText(room.taskLabel)) roomLine += '，手头在' + asText(room.taskLabel);
  }
  // body 那两句本身已经收了句号，别再补一个（以前出过「还没到。。」）。
  if (!/。$/.test(roomLine)) roomLine += '。';
  // 画板上那张画（2026-11-22，她的原话：「状态栏一直写着『人在床上看手机』，
  // 其实早画完了，这文字骗人」）。人不在画板时纸面事实由 paperLine 讲不到，
  // 这一句补上「纸上有画、多久前画的、发没发」—— 只补事实，不替她描述画面。
  const easelNote = asText(easel);
  if (easelNote) roomLine += easelNote.replace(/[。；]+$/, '') + '。';
  if (quiet) roomLine += quiet + '。';
  const shelfNote = readingTail(reading);
  if (shelfNote) roomLine += shelfNote;
  // 内驱力：她心里此刻正想着什么（drive.mjs）。和书架那句一样挂在同一行 ——
  // 桥接只认那四个 tag，新开一行会被白名单挡掉，她就白想了。
  // 只在真有点想的时候才有这一句，平时一个字都不加。
  const driveNote = asText(drive);
  if (driveNote) roomLine += driveNote;

  const lines = [{ tag: 'room', text: roomLine }];

  const feeling = energy ? energy.feeling() : asText(room.feeling);
  const feelingExtra = quietMs >= 60_000 ? '房间很安静' : '';
  if (feeling) {
    lines.push({ tag: 'feeling', text: feeling + (feelingExtra ? '，' + feelingExtra : '') + '。' });
  }

  // 窗外：城市 + 时段打底，再接**真实天气**（terminal 每 10 分钟刷一份实况）。
  // 2026-11-21：以前「没走到窗边就一个字天气都不给」，她手里没有真数据，只能照背景图
  // 那张夜景编 —— 用户听到的「天黑透了、窗外全是星星」就是这么来的。现在实况照给，
  // 但把「是不是她亲眼看的」写清楚：没走过去就说没走过去，不冒充看过。
  const city = asText(weather.city) || '这座城市';
  const tod = timeOfDay(now);
  const atWindow = !body && room.state === 'window';
  const live = weather.live && typeof weather.live === 'object' ? weather.live : null;
  const liveText = asText(live?.text) || asText(weather.observation);
  const sawIt = atWindow || live?.sawIt === true;
  let outside = '窗外是' + city + '，现在是' + tod;
  if (liveText) {
    outside += '，外面实际是' + liveText;
    outside += sawIt
      ? '。你正站在窗边，眼里就是这副样子'
      : '。这是外面真实的样子，不是你替自己看出来的 —— 你还站在屋里，没走过去';
  } else if (atWindow) {
    outside += '。你正站在窗边看外面，具体什么样只有你自己看得见';
  } else {
    // 反「另一个她」：她以前能隔着 QQ 提示词/工具直接拿到天气，于是张口就说「刚去窗边看了」，
    // 身体却还躺床上。实况可以给，但「看过」这件事得自己走过去。
    outside += '。你还没走到窗边，外面什么样得自己去看一眼；没走过去之前，别说自己看过了';
  }
  lines.push({ tag: 'outside', text: outside + '。' });

  const canDo = capabilityLines(model);
  // 发消息这件事的规矩（用户 2026-11-18 定案）：
  //   · 路上（去床、去窗边、去任何动作点）一句也发不出去；
  //   · 在床上必须先把手机拿起来、举到脸前才发；
  //   · 书桌 / 书架 / 画板 / 窗边不强制用手机。
  // 判定与桥接发送前那道闸门是同一份（send-gate.mjs），页面所见 = 真正注入 = 实际拦不拦。
  // opts.sendGate 由 serve 用页面真实位置算好传进来；单独调用（测试）时按 room 粗判。
  const device = deviceStatus(room.state, model);
  const msgGate = sendGate || judgeMessageGate({
    state: room.state,
    spot: model?.states?.[room.state]?.spot,
    moving: Boolean(room.onTheWay || room.goingTo),
    movingTo: room.goingToLabel || '',
    faceMs: room.sinceMs
  }, sendGateConf(model));
  const gateText = asText(messageGateLine(msgGate, {
    movingTo: room.goingToLabel || msgGate.movingTo || '',
    hasDevice: device.canSend
  }));
  // 门控关着（没配 / 显式关闭）时才退回原来那句设备口径，别把「能不能发」这层信息弄丢。
  const deviceTail = gateText
    ? (gateText.endsWith('。') ? gateText : gateText + '。')
    : (device.line.endsWith('。') ? device.line : device.line + '。');
  // 活动占用规则（画画中回不了消息 / 画完攒着的消息）由 activity.mjs 生成，
  // 仍挂在同一行末尾：桥接白名单一个字不用改，页面所见与注入逐字一致。
  const flowTail = asText(activity);
  // 画板上有没有一张刚画好、还没发出去的画（artwork.mjs）：仍挂在同一个已白名单的
  // cando 行末尾，桥接零改动，页面所见与真正注入逐字一致。
  const artworkTail = asText(artwork);
  // 2026-11-15 22:10 改：旧版一旦判定页面卡住（超过 8 秒没上报），就把整条 cando
  // 换成「我这会儿动不了…别在这之前说自己做了别的动作」。页面被别的窗口盖住时
  // Chromium 把 2 秒遥测压到几十秒一次是常态，于是她整晚看不到能力清单、也不再调
  // 动作工具，只剩系统自动的 phone/idle 在动 —— 用户看到的就是「全坏了」。
  // 现在：能力清单永远保留（方向盘不拿走），只在末尾补一句身体可能慢半拍的事实。
  // 阈值也放宽到 30 秒：SSE 的 20 秒心跳会顺带驱动一次遥测，正常后台不会再误判。
  const staleLimitMs = Number(model?.awareness?.pageStaleMs) || 30_000;
  const staleMs = Number(pageStaleMs);
  // 长连接还在 = 页面没关，只是被切到后台/被窗口盖住；长连接也没了 = 页面真关了
  // 或服务断了。两种措辞分开，别让她把「被盖住」猜成「被关了」。
  const staleWait = Number.isFinite(staleMs) && staleMs >= staleLimitMs;
  const staleNote = body?.stalled === true
    ? '身体这会儿还没动起来，可能慢半拍。'
    : (staleWait && pageConnected)
    ? '演出页还开着，只是被切到后台或被别的窗口盖住了（已经 '
      + formatDuration(staleMs) + ' 没报过位置），身体可能慢半拍；把页面调回前台就行。'
    : staleWait
    ? '演出页已经 ' + formatDuration(staleMs) + ' 没报过位置了，'
      + '可能是页面被关了、也可能服务断了，身体这会儿没动起来；得有人把页面打开并调到前台。'
    : '';
  // 2026-11-21：能力清单必须切成**桥接收得下**的几条。
  //
  // 以前这里只拼一条 cando：出门在外时它有 862 字（14 项能力 + 两行动作含义清单），
  // 而桥接 she-room-prompt.js 的 V2_MAX_LINE_CHARS 是 500 —— 超一个字整行 `continue`，
  // 于是**整份清单一条都进不了她的处境**。她的原话就是「动作多了不少，可我这边看不见
  // 清单，只能一个个试」：不是清单没写，是写了但被一个字数的门槛整行扔掉。
  // 现在按条目边界拆成 ≤470 字的几条（每条单独过闸），行数不够时少放两条 recent。
  const candoChunks = splitCando([
    // 即时的那几句排最前：此刻能不能发消息、手上有没有画、页面卡没卡。
    // 这些是「这一秒」的事实，比一份能力清单更该第一眼看到；
    // 而且它们短，塞进第一条不会把后面的能力挤掉。
    deviceTail,
    flowTail,
    artworkTail,
    staleNote,
    ...canDo
  ]);
  for (const chunk of candoChunks) lines.push({ tag: 'cando', text: chunk });

  // P3：末端功能亲眼看见 / 亲手做过的事，用第一人称挂成「刚才」。
  // 只收字符串、每条不超过桥接的 V2_MAX_LINE_CHARS，脏数据直接丢。
  // 2026-11-15：原来只取 2 条，画板那两行一占满，读书/刷抖音的当下感知
  // 就整条丢了 —— 这正是 P4「她亲眼看见了什么没进处境」的根因。放宽到 4 条：
  // 桥接 V2_MAX_LINES=8，基础 4 行 + 4 条 recent 正好不超。
  for (const item of (Array.isArray(senses) ? senses : []).slice(0, 4)) {
    const t = asText(item);
    if (!t || t.length > 500) continue;
    lines.push({ tag: 'recent', text: t.endsWith('。') || t.endsWith('」') ? t : t + '。' });
  }

  const text = lines
    .map((line) => '【' + (V2_TAG_LABEL[line.tag] || line.tag) + '】' + line.text)
    .join('\n');

  return {
    lines,
    text,
    v2: {
      version: 2,
      where: body ? bodyLabel : where,
      doing: body ? (body.stalled === true ? '想去，但身体没动' : '正往那边走') : doing,
      bodyPending: body ? { target: body.target || null, stale: body.stalled === true, forMs: Number(body.forMs) || 0 } : null,
      sinceText: since || null,
      feeling: feeling || null,
      quiet: quiet || null,
      city,
      timeOfDay: tod,
      atWindow,
      canDo: canDo.length,
      canSend: device.canSend,
      device: device.device,
      activity: flowTail || null,
      lines
    }
  };
}
