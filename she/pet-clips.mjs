// 「打个哈欠」为什么没动 —— 因为动作在，口令不在。
//
// 2026-11-21 她在桌面上试出来的四个问题，第一个就是这个：
//   「转圈、伸懒腰、挥手都能演；说『打个哈欠』『坐下』它只回一句在桌宠上待着，没动作。」
// 根子不在桌宠接口（`petLink.act` 拿素材名就能播），而在 `pet-intent.mjs` 的口令词表：
// 那张表只有 60 来个口语词，覆盖的是「有 mode 的那 26 条」，剩下 80 条素材
// （哈欠连天、骑木马、涮火锅、堆雪人…）**在插件里能演，在她嘴上说不出来**。
// 她说不出名字，就只能一个个试 —— 她的原话是「我这边看不见清单，只能一个个试」。
//
// 这一层做两件事，都是纯函数：
//   1. 把 106 条素材名摊成「她能说出口的词」：素材名本身 + 去前缀 + 手写口语别名；
//   2. 把清单按用处分组，给一句能在 500 字以内说完的摘要（桥接单行硬限 500 字）。
//
// 边界：只做「词 → 素材名」的翻译，不判能不能演。能不能演由 pet-actions.mjs 的闸门管；
// 但**他点名要看的**不受自主闸门限制（他要看骑木马，不必先等到「想显摆」）。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from './pet-actions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLIPS_PATH = path.join(HERE, 'pet-actions.json');

/** 素材名前缀：这些字是她对外说法里不该出现的（「点击回应-」不像人话）。 */
const PREFIXES = ['点击回应-', '工作状态-', '碎碎念-', '余额-'];

/** 池子 → 人话组名 + 排列顺序（清单按这个顺序分段）。 */
export const POOL_GROUPS = [
  ['idle', '待着'],
  ['turn', '张望'],
  ['moves', '走动'],
  ['小动作', '随手的小动作'],
  ['玩耍', '玩'],
  ['吃什么', '吃'],
  ['时节', '节令'],
  ['workStatus', '干活的样子'],
  ['whisper', '嘴上碎碎念'],
  ['balance', '钱袋'],
  ['clicks', '他碰我的时候'],
  ['drag', '被拎起来'],
  ['moves', '走动']
];

/**
 * 手写口语别名：素材名之外，人真正会说的那些说法。
 *
 * 只收「说出来不会指到别的东西」的词。像「螃蟹」这种两边都沾的（螃蟹走路 / 吃大闸蟹）
 * 一律不收，改用全称「大闸蟹」—— 宁可她说全称，也别让她横着走去吃蟹。
 */
export const SPOKEN_ALIASES = {
  // 困 / 醒
  '打哈欠': '哈欠连天', '打个哈欠': '哈欠连天', '哈欠': '哈欠连天', '连着打哈欠': '哈欠连天',
  '刷牙': '晨间刷牙', '洗脸刷牙': '晨间刷牙',
  // 小动作
  '照镜子': '照镜子', '看看自己': '照镜子',
  '写代码': '写代码', '敲代码': '写代码', '打字': '写代码',
  '记笔记': '轻快记录', '记一下': '轻快记录', '掏本子': '轻快记录',
  '敲桌子': '原地敲击桌面互动', '敲桌面': '原地敲击桌面互动', '敲两下': '原地敲击桌面互动',
  '蹲一下': '原地重力下蹲压缩', '蹲下去': '原地重力下蹲压缩', '被压扁': '原地重力下蹲压缩',
  '吐泡泡': '鲸鱼吐泡泡特效', '泡泡': '鲸鱼吐泡泡特效',
  '拍尾巴': '用鲸鱼尾巴拍打地面', '尾巴拍地': '用鲸鱼尾巴拍打地面',
  '蓝鲸': '蓝鲸现世', '巨鲸': '蓝鲸现世',
  '换衣服': '整体换装试色', '试色': '整体换装试色', '换装': '整体换装试色',
  '哼歌': '悠闲哼歌', '唱歌': '悠闲哼歌', '哼两句': '悠闲哼歌',
  // 玩
  '魔方': '原地专心玩魔方', '玩魔方': '原地专心玩魔方',
  '玩具车': '原地蹲下玩玩具汽车', '小车': '原地蹲下玩玩具汽车',
  '水枪': '玩水枪', '滋水': '玩水枪',
  '气球': '吹气球', '吹气球': '吹气球',
  '风筝': '放风筝', '放风筝': '放风筝',
  '拆礼物': '拆礼物', '拆盒子': '拆礼物',
  '鸽子': '变鸽子', '变鸽子': '变鸽子', '变魔术': '扑克魔术',
  '扑克': '扑克魔术', '翻牌': '扑克魔术',
  '陀螺': '抽陀螺', '抽陀螺': '抽陀螺',
  '笛子': '吹笛子', '吹笛': '吹笛子',
  '小提琴': '小提琴演奏', '拉琴': '小提琴演奏', '拉一段': '小提琴演奏',
  '撸猫': '撸猫', '摸猫': '撸猫', '抱猫': '撸猫',
  '骑木马': '骑木马', '木马': '骑木马',
  '抛球': '三球抛接', '杂耍': '三球抛接', '抛接': '三球抛接',
  '踢毽子': '踢毽子', '毽子': '踢毽子',
  '下棋': '下五子棋', '五子棋': '下五子棋',
  '荡秋千': '荡秋千', '秋千': '荡秋千',
  '摔东西': '玩游戏气急败坏', '气急败坏': '玩游戏气急败坏', '跺脚': '玩游戏气急败坏',
  '偷吃': '偷吃零食被抓住', '偷吃零食': '偷吃零食被抓住',
  '跳舞机': '可爱宅舞', '宅舞': '可爱宅舞', '摇摆舞': '轻快摇摆舞', '蹦迪': '轻快摇摆舞',
  // 吃
  '白饭': '吃白饭', '扒饭': '吃白饭',
  '吃token': '吃Token', 'token': '吃Token',
  '早餐': '吃早餐', '早饭': '吃早餐',
  '午餐': '吃午餐', '午饭': '吃午餐',
  '晚餐': '吃晚餐', '晚饭': '吃晚餐',
  '大闸蟹': '吃大闸蟹', '蟹': '吃大闸蟹',
  '糖葫芦': '吃糖葫芦', '冰糖葫芦': '吃糖葫芦',
  '长寿面': '吃长寿面', '吃面': '吃长寿面', '面条': '吃长寿面',
  '西瓜': '吃西瓜', '吃西瓜': '吃西瓜',
  '火锅': '涮火锅', '涮火锅': '涮火锅',
  '月饼': '中秋赏月吃月饼', '赏月': '中秋赏月吃月饼',
  '粽子': '吃粽子', '年糕': '吃年糕', '青团': '吃青团',
  '腊八粥': '吃腊八粥', '喝粥': '吃腊八粥',
  '重阳糕': '吃重阳糕', '花糕': '吃重阳糕',
  '汤圆': '吃汤圆', '饺子': '吃饺子',
  // 节令
  '堆雪人': '堆雪人', '雪人': '堆雪人',
  '烟花': '放烟花', '放烟花': '放烟花',
  '落叶': '被落叶淹没', '被叶子埋住': '被落叶淹没',
  '红包': '收红包', '收红包': '收红包',
  '写福字': '写福字', '福字': '写福字', '写春联': '写福字',
  '穿针': '穿针乞巧', '乞巧': '穿针乞巧',
  '舞狮': '舞狮头', '狮头': '舞狮头',
  '南瓜灯': '讨糖南瓜灯', '讨糖': '讨糖南瓜灯',
  '茱萸': '插茱萸赏菊', '赏菊': '插茱萸赏菊',
  '河灯': '放河灯', '孔明灯': '放孔明灯', '天灯': '放孔明灯',
  '幽灵': '萌化小幽灵', '小幽灵': '萌化小幽灵', '装鬼': '萌化小幽灵',
  '圣诞树': '装点圣诞树', '挂彩球': '装点圣诞树',
  // 干活的样子
  '思考': '工作状态-思考冒泡', '想事情冒泡': '工作状态-思考冒泡',
  '忙起来': '工作状态-忙碌点按', '点按': '工作状态-忙碌点按',
  '整理东西': '工作状态-清点归档', '归档': '工作状态-清点归档',
  '踱步': '工作状态-原地踱步张望',
  '庆祝': '工作状态-雀跃庆祝', '雀跃': '工作状态-雀跃庆祝',
  '叹气': '工作状态-垂头叹气冒汗', '冒汗': '工作状态-垂头叹气冒汗',
  // 钱袋
  '数钱': '余额-数金皱眉', '钱袋': '余额-金袋叮当', '金币响': '余额-金袋叮当',
  '没钱': '余额-袋空如洗', '花光了': '余额-分文不剩', '钱袋满了': '余额-钱袋满溢',
  // 文字 / 碎碎念
  '吃什么': '是啊，吃什么', '不知道吃什么': '是啊，吃什么',
  '发呆碎碎念': '碎碎念-发呆碎碎念', '对屏碎碎念': '碎碎念-对屏碎碎念',
  '深度思考': '深度思考碎碎念'
};

const stripPrefix = (name) => {
  for (const p of PREFIXES) if (name.startsWith(p)) return name.slice(p.length);
  return name;
};

/**
 * 建索引。
 *
 * @param {object} [catalog] pet-actions.json（不传就读文件）
 * @returns {{
 *   entries: object[],
 *   byClip: Map<string, object>,
 *   spoken: {word:string, clip:string, entry:object}[],
 *   groups: Map<string, object[]>
 * }}
 */
export function loadClipIndex(catalog = null) {
  const cat = catalog || loadCatalog(CLIPS_PATH);
  const entries = Array.isArray(cat?.actions) ? cat.actions : [];
  const byClip = new Map();
  const spoken = [];
  const seen = new Set();

  for (const a of entries) {
    if (typeof a?.clip !== 'string' || !a.clip) continue;
    byClip.set(a.clip, a);
  }

  const add = (word, clip) => {
    const w = String(word || '').trim();
    if (!w || w.length < 2) return;
    if (!byClip.has(clip)) return;
    const key = w.toLowerCase();
    if (seen.has(key + '>' + clip)) return;
    seen.add(key + '>' + clip);
    spoken.push({ word: w, clip, entry: byClip.get(clip) });
  };

  for (const a of entries) {
    const clip = a?.clip;
    if (!clip) continue;
    add(clip, clip);                    // 全名（「哈欠连天」）
    const short = stripPrefix(clip);    // 去前缀（「快乐跃动」）
    if (short !== clip) add(short, clip);
    // 「原地小憩沉眠」这种定语过长的不硬拆，靠手写别名兜。
    if (/^原地/.test(short) && short.length >= 4) add(short.slice(2), clip);
    if (/^被/.test(short) && short.length >= 4) add(short.slice(1), clip);
  }
  for (const [word, clip] of Object.entries(SPOKEN_ALIASES)) add(word, clip);

  // 长词优先：不然「螃蟹走路」会被某个短词先咬走。
  spoken.sort((a, b) => b.word.length - a.word.length || a.word.localeCompare(b.word));

  const groups = new Map();
  for (const a of entries) {
    const key = a?.pool || '其他';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }

  return { entries, byClip, spoken, groups };
}

/**
 * 从一句话里认出素材名。返回 null = 一个都没认出来（交给上层如实说没听懂）。
 *
 * @param {ReturnType<typeof loadClipIndex>} index
 * @param {string} flat 已归一化（去空白标点）的一句话
 */
export function matchClip(index, flat) {
  const s = String(flat || '');
  if (!s || !index) return null;
  for (const item of index.spoken) {
    if (s.includes(item.word)) return { clip: item.clip, entry: item.entry, matched: item.word };
  }
  return null;
}

/**
 * 按关键词找动作（「吃的都有哪些」「跟雪有关的」）。
 *
 * 关键词可以给多个，命中任意一个就算（每个词至少 1 个字）。
 * @returns {object[]}
 */
export function searchClips(index, query, { limit = 40 } = {}) {
  const words = String(query || '').split(/[\s,，、/|]+/).map((w) => w.trim()).filter(Boolean);
  if (!words.length || !index) return [];
  const out = [];
  for (const a of index.entries) {
    const hay = [a.clip, a.does, a.means, a.emotion, a.pool].filter(Boolean).join(' ').toLowerCase();
    if (words.some((w) => hay.includes(w.toLowerCase()))) out.push(a);
    if (out.length >= limit) break;
  }
  return out;
}

const GROUP_LABEL = new Map(POOL_GROUPS.map(([k, v]) => [k, v]));
export const groupLabel = (pool) => GROUP_LABEL.get(pool) || pool || '其他';

/**
 * 挑「最像样的那几条」：有 mode 的（她能直接点播）、能自主演的优先，名字短的更好念。
 * 不然「吃」那一类第一屏会是「吃白饭、吃Token」这种最不像话的。
 */
function rankClips(list) {
  const fit = (x) => (x.mode ? 2 : 0) + (x.auto === true ? 1 : 0) - String(x.clip).length * 0.05;
  return [...list].sort((a, b) => fit(b) - fit(a));
}

/**
 * 「你会哪些动作」的答案。
 *
 * 严格控制在 480 字以内 —— 桥接的 V2 单行硬限是 500 字，超一个字整行被丢，
 * 她就又变回「看不见清单」了。所以这里列**每组三四个代表 + 数量**，不列全。
 *
 * @param {ReturnType<typeof loadClipIndex>} index
 * @param {{maxChars?:number}} [opts]
 */
export function catalogText(index, { maxChars = 480 } = {}) {
  if (!index) return '我这边一条动作都读不出来（语义表没加载上）。';
  const head = `我这边一共 ${index.entries.length} 条动作（插件素材全在我手上），按用处分：`;
  const order = [];
  for (const [pool] of POOL_GROUPS) if (index.groups.has(pool) && !order.includes(pool)) order.push(pool);

  const lines = [];
  for (const pool of order) {
    const list = index.groups.get(pool) || [];
    const names = rankClips(list).map((a) => stripPrefix(a.clip));
    // 每类给 3 个代表，够她透个底；想细看再说「X 都有哪些」。
    const brief = names.slice(0, 3).join('、');
    lines.push(`· ${groupLabel(pool)}（${list.length}）：${brief}${list.length > 3 ? '…' : ''}`);
  }
  const tail = '想知道某一类都有什么，说「吃的都有哪些」这种就行；想让我演哪条，直接说名字。';

  let text = head + '\n' + lines.join('\n') + '\n' + tail;
  if (text.length <= maxChars) return text;
  // 超了就先砍代表（每组只留两个），再砍组名尾巴，最后硬截。
  const lean = [head];
  for (const pool of order) {
    const list = index.groups.get(pool) || [];
    lean.push(`· ${groupLabel(pool)}（${list.length}）：${rankClips(list).slice(0, 2).map((a) => stripPrefix(a.clip)).join('、')}`);
  }
  text = lean.join('\n') + '\n' + tail;
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1) + '…';
}

/**
 * 「你会哪些动作」——**人在屋里**的那一版。
 *
 * 2026-11-22 用户的原话：「她现在分不清方便面的动作，还有桌宠的动作，混了」。
 * 截图里她抽了五条桌面上的小动作（东张西望、超大伸懒腰、吃冰淇淋融化…）在屋里一条条试，
 * 一条都没动 —— 因为那 106 条是**桌面上那具身体**的素材，屋里的身体只做「去哪儿、做什么」。
 * 以前不管人在哪都念那 106 条，等于告诉她「屋里能做」，她就照着点名，房间引擎一条都不认识。
 *
 * 所以屋里只报屋里真做得到的（capabilityLines 那几条），并把两套身体的分界说明白；
 * 她想演那些小动作，得先出门 —— 一句「出门」她就过去。
 *
 * @param {{caps?:string[], total?:number, topic?:string}} opts
 *   caps 屋里能做的事（每条已经是「名字（说明）」的形状）
 *   total 桌宠上的小动作总数
 */
export function roomCatalogText({ caps = [], total = 0, topic = '' } = {}) {
  // 只报**名字**：屋里这 7 条各自的说明能拼出三百多字，一条就顶掉桥接半行预算。
  // 她本来就在这间屋里，这些去处干什么用，处境里那几条能力写着。
  const can = (Array.isArray(caps) ? caps : [])
    .map((c) => {
      const t = String(c || '').trim();
      const cut = t.indexOf('（');
      const head = cut > 0 ? t.slice(0, cut) : t;
      return head.length > 24 ? head.slice(0, 24) + '…' : head;
    })
    .filter(Boolean);
  const list = can.length ? can.join('；') : '（这会儿一条都读不出来，可能是语义表没接上）';
  const onDesk = total > 0
    ? `那 ${total} 条小动作都在桌宠上 —— 那具身体在你屏幕里，不在这屋里`
    : '那些小动作都在桌宠上，得先出门到桌面上';
  if (topic) {
    return `「${topic}」那种是桌宠上的小动作，屋里这具身体演不了。`
      + `屋里我现在只能：${list}。\n`
      + `${onDesk}。想演就说一声「出门」，我过去演给你看。`;
  }
  return `我人在屋里，这具身体只做「去哪儿、做什么」这几件事：${list}。\n`
    + `这些是去处，一次只能待在一个地方 —— 想都走一遍就一条一条说，我按顺序走。\n`
    + `${onDesk}。想演它们就说「出门」，我到桌面上再演给你看。`;
}

/**
 * 某一类 / 某个关键词的详细清单（她要细问时用）。
 * 每条给「素材名 — 画面在做什么」，同样要短。
 */
export function listText(items, { maxChars = 480, title = '' } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return '这一类我一条都想不起来。';
  const head = title ? `${title}（${list.length} 条）：` : `这 ${list.length} 条是：`;
  const parts = list.map((a) => {
    const name = stripPrefix(a.clip);
    // 名字已经说清楚画面时不多嘴（「吃西瓜」不必再解释）。
    const extra = a.does && !name.includes(a.does.slice(0, 2)) && a.does.length <= 14 ? `（${a.does}）` : '';
    return name + extra;
  });
  let text = head + parts.join('、') + '。';
  if (text.length <= maxChars) return text;
  text = head + parts.slice(0, 12).join('、') + '…等 ' + list.length + ' 条。';
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1) + '…';
}
