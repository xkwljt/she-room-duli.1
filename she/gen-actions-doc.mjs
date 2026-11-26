// 动作语义与触发规则：**从 pet-actions.json 生成**，不手抄。
//
// 为什么要生成：106 条动作 × 六个字段（情绪 / 表达什么 / 适用 / 不适用 / 自主条件 / 想让他感觉到）
// 手写一遍必然跟配置漂移 —— 以后改了 JSON 忘了改文档，那份文档就会开始骗人。
// 这里只做渲染，一条都不发明：JSON 里没有的，表里就没有。
//
//   node gen-actions-doc.mjs            重新生成 动作语义与自主触发规则.md
//   node gen-actions-doc.mjs --check    只核对有没有漂移（过期退出码 1，可挂进全套回归）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, EMOTIONS, NEEDS, POOLS } from './pet-actions.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const catalog = loadCatalog();
const rules = catalog.rules || {};

// ── 词表：把机器词翻成人话（翻不出来就原样显示，绝不编一个意思） ────────────
const ENERGY_CN = { low: '低（省力）', mid: '中', high: '高（费劲）' };
const SOCIAL_CN = { solo: '自己待着', him: '要他在看', both: '都行' };
const PROPS_CN = {
  none: '凭空', world: '要外面真有（季节/天气/节日）', imagine: '想出来的（他看得出是想象）',
  prop: '要用到东西'
};

const NEED_CN = {
  bore: '一个人待久了闷得慌',
  rest: '累了，想歇口气',
  hunger: '嘴馋 / 到饭点了',
  seek: '有一阵没跟他说话了',
  brag: '他刚夸过我，想显摆',
  work: '他在忙，我跟着忙'
};

const GATE_CN = {
  always: '任何时候',
  never: '永远不由自己演',
  quiet: '他没在说话时',
  work: '他正在忙时',
  night: '深夜',
  morning: '早晨',
  wakeup: '刚睡醒那一会儿',
  longIdle: '他很久没理我',
  tired: '我累的时候',
  exhausted: '我快撑不住的时候',
  hungry: '我饿了',
  hot: '天热 / 夏天',
  cold: '天冷 / 冬天',
  snow: '下雪天',
  clearWeather: '天晴（不在冬天）',
  greet: '他刚跟我打招呼',
  gift: '他刚送我东西',
  birthday: '他生日',
  seek: '我很想他的时候',
  selfmock: '自嘲的时候',
  tokenTalk: '聊到 token / 用量的时候'
};

const SEASON_CN = { spring: '春天', summer: '夏天', autumn: '秋天', winter: '冬天' };
const FESTIVAL_CN = {
  元旦: '元旦', 春节: '春节', 情人节: '情人节', 元宵: '元宵', 清明: '清明',
  端午: '端午', 七夕: '七夕', 中元: '中元', 中秋: '中秋', 重阳: '重阳',
  万圣节: '万圣节', 圣诞: '圣诞节', 腊八: '腊八'
};

/** gate 表达式 → 中文。`|` 是「或」，`&` 是「且」，跟 pet-actions.mjs 里同一套语义。 */
function gateCn(gate) {
  const raw = String(gate || '').trim();
  if (!raw) return '（没写条件 —— 等于不许自己演）';
  const one = (atom) => {
    const a = atom.trim();
    if (!a) return '';
    if (GATE_CN[a]) return GATE_CN[a];
    const i = a.indexOf(':');
    const key = i >= 0 ? a.slice(0, i) : a;
    const arg = i >= 0 ? a.slice(i + 1) : '';
    if (key === 'season') return SEASON_CN[arg] || arg;
    if (key === 'meal') return arg + '饭点';
    if (key === 'festival') return FESTIVAL_CN[arg] || arg;
    if (key === 'weather') return ({ clear: '天晴', rain: '下雨', snow: '下雪', cloudy: '阴天' })[arg] || arg;
    if (key === 'mood') return '我心情' + (/^>=?/.test(arg) ? '不低于 ' + arg.replace(/[>=]/g, '') : '不高于 ' + arg.replace(/[<=]/g, ''));
    // 剩下的都是事件名（他刚说过什么 / 刚发生了什么）：原样留英文，别硬翻成一句假话。
    return '事件「' + a + '」';
  };
  return raw.split('|').map((or) => {
    const parts = or.split('&').map(one).filter(Boolean);
    return parts.length > 1 ? parts.join(' + ') : (parts[0] || '');
  }).filter(Boolean).join('，或 ');
}

/** 一条动作「自己什么时候会演」的完整说法：需求 + 精力 + 闸门 + 要不要他在看。 */
function autoCn(a) {
  return [
    NEED_CN[a.need] || a.need,
    '精力' + (ENERGY_CN[a.energy] || a.energy),
    gateCn(a.gate),
    SOCIAL_CN[a.social] || a.social
  ].join('；');
}

const cell = (s) => String(s == null ? '' : s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const md = [];
const push = (...xs) => md.push(...xs);

const autoList = catalog.actions.filter((a) => a.auto);
const manual = catalog.actions.filter((a) => !a.auto);
const countBy = (fn) => catalog.actions.reduce((m, a) => { const k = fn(a); m[k] = (m[k] || 0) + 1; return m; }, {});

// ── 抬头 ────────────────────────────────────────────────────────────
push('# 动作语义与自主触发规则', '');
push('> **这份文档由 `pet-actions.json` 生成，别手改。** 改完配置跑 `node gen-actions-doc.mjs`；');
push('> `node gen-actions-doc.mjs --check` 只核对有没有漂移（过期退出码 1，挂在全套回归里）。', '');
push(`素材：桌宠插件 dsh-pet 0.3.8 的 \`assets/config.jsonc\`，共 **${catalog.actions.length} 条** ——`);
push(`**${autoList.length} 条她自己能演**，**${manual.length} 条只能被动触发**（他动手、插件事件、待机底噪）。`, '');
push('以前的问题是「随机抽」：插件按权重从八十条小动作里等概率抽一条，抽到什么全看运气。');
push('于是冬天会抽到堆雪人、刚被夸完会抽到闹脾气、他在专心干活她会突然蹦一段宅舞 ——');
push('**动作没有「因为」**。下面这套规则要解决的就是这件事：先有理由，再选动作；说不出理由，就不演。', '');
// 2026-11-21：她能演的和她说得出的，以前不是同一张名单（106 条素材只有 26 条有 mode）。
// 「打个哈欠」就是最典型的一例：动作在、口令不在，她只能一个个试。
push('> 口令：**每条素材的名字本身也是一句口令**（说「哈欠连天」就演那一段），常见说法另有别名');
push('> （「打个哈欠」→ 哈欠连天、「骑木马」→ 骑木马）；没有 mode 的那 80 条同样能被他点名演，不受自主闸门限制。');
push('> 她想知道自己会哪些动作，说一句「你会哪些动作」就能拿到按用途分好的清单。', '');

// 2026-11-22 用户的原话：「她现在分不清方便面的动作，还有桌宠的动作，混了」。
// 截图里她在屋里抽了五条桌面小动作一条条试，一条都没动。
push('## 〇、先分清：两具身体，两套动作', '');
push(`这 ${catalog.actions.length} 条**全是屏幕里那具身体**的（carrier=desk）。屋里那具只会「去哪儿、做什么」——`);
push('去书架拿书、去书桌刷抖音、走去画板、去窗边、拿手机、回床上发呆，一共七条能力');
push('（见 `model-v9.json` 的 `capabilities.items`）。两具身体不会同时存在：出门 = 屋里空掉。', '');
push('所以「你会哪些动作」在哪儿问，答案不一样：');
push('- **在屋里**：只答那七条去处，并说清这些是去处、一次只能待一个地方，那些小动作在桌面上、要先出门；');
push('- **在桌面上**：才报这 106 条按用途分好的清单。');
push('屋里点名一条小动作（「东张西望」「超大伸懒腰」），会如实说「屋里这具身体做不了」并给一句「出门」，');
push('不再静默交给房间引擎 —— 那里一条小动作都不认识，以前的结果就是「一条都没动」。', '');

// ── 一、怎么判断「现在可以自己动」 ──────────────────────────────────
push('## 一、她凭什么自己动（四道硬闸 + 一次有理由的选择）', '');
push('每一次自主动作都要过完这四道，任何一道不过就**不演**（宁可不演，不演错）：', '');
push('| 闸 | 问什么 | 不过就怎样 |');
push('|---|---|---|');
const gates = rules.gates || {};
const gateRows = [
  ['R0 在不在', gates.R0_在不在],
  ['R1 打扰预算', gates.R1_打扰预算],
  ['R2 穿帮线', gates.R2_穿帮线],
  ['R3 情绪一致', gates.R3_情绪一致],
  ['R4 精力', gates.R4_精力],
  ['R5 不重复', gates.R5_不重复]
];
// 闸门那句话是写给写代码的人看的（里面有 maxPerHour 这种变量名）。渲染时把变量名
// 换成它此刻的真值 —— 不然文档读起来像半截代码，还得回头翻配置才知道是几次。
const b = rules.budget || {};
const n = rules.night || {};
const vars = {
  maxPerHour: b.maxPerHour, minGapSec: b.minGapSec, minIdleSec: b.minIdleSec,
  repeatWindow: b.repeatWindow, samePoolMax: b.samePoolMax
};
const withValues = (s) => String(s || '').replace(/\b(maxPerHour|minGapSec|minIdleSec|repeatWindow|samePoolMax)\b/g,
  (m) => (vars[m] === undefined ? m : String(vars[m])));
for (const [k, v] of gateRows) if (v) push(`| ${k} | ${cell(withValues(v))} | 这一条跳过 |`);
push('');
push('**节奏**（`rules.budget` / `rules.night`）：', '');
push(`- 白天：每小时最多 **${b.maxPerHour}** 次，两次之间至少 **${b.minGapSec}** 秒，`);
push(`  且他至少 **${b.minIdleSec}** 秒没跟她说话（刚聊完就跑去玩，是最容易被看穿的假陪伴）。`);
const nightNeeds = (n.allowNeeds || []).map((x) => '「' + (NEED_CN[x] || x) + '」');
push(`- 深夜（${Math.floor(n.startMin / 60)}:${String(n.startMin % 60).padStart(2, '0')}–`
  + `${Math.floor(n.endMin / 60)}:${String(n.endMin % 60).padStart(2, '0')}）：压到每小时 **${n.maxPerHour}** 次、`);
push(`  间隔 **${n.minGapSec}** 秒，只许 ${nightNeeds.join(' 和 ')} 这两类、只许省力的动作。`);
push(`  不是「白天那套放慢」，是另一套节奏 —— 她困了。`);
push(`- 不重复：最近 ${b.repeatWindow} 条不重播；同一个池子连着不超过 ${b.samePoolMax} 次。`, '');

push('**六个需求**（`rules.needs`）——「理由」只有这六种，别的都不算理由：', '');
push('| 需求 | 人话 | 怎么涨 |');
push('|---|---|---|');
for (const k of NEEDS) {
  const r = rules.needs?.[k] || {};
  const how = r.growsPerMin ? `每分钟 +${r.growsPerMin}`
    : r.from ? `跟着 ${r.from === 'energy' ? '精力' : r.from === 'mood' ? '心情' : r.from === 'workStatus' ? '他的工作状态' : r.from} 走`
      : r.mealWindow ? `只在饭点涨（${Object.keys(r.mealWindow).join(' / ')}）`
        : '（没写来源）';
  push(`| ${k} | ${NEED_CN[k] || k} | ${how}${r.needsEvent ? '，且要 ' + r.needsEvent.join(' / ') : ''} |`);
}
push('');
push('**每次都要说得出「因为……所以……」**（`rules.whyTemplates`）：', '');
push('| 需求 | 她的理由 |');
push('|---|---|');
for (const k of NEEDS) push(`| ${k} | ${cell((rules.whyTemplates || {})[k] || '（缺模板）')} |`);
push('');

// ── 二、需求 → 池子 ────────────────────────────────────────────────
push('## 二、需求 → 动作池', '');
push('| 需求 | 她自个儿能演几条 | 分布在哪些池子里 |');
push('|---|---|---|');
for (const k of NEEDS) {
  const list = autoList.filter((a) => a.need === k);
  const pools = [...new Set(list.map((a) => a.pool))];
  push(`| ${NEED_CN[k] || k} | ${list.length} | ${pools.map((p) => '`' + p + '`').join('、') || '—'} |`);
}
push('');

// 情绪分布：她要能表达的情绪只有这几档。哪一档一条动作都没有 = 那个情绪她演不出来。
push('### 情绪覆盖', '');
push('| 情绪 | 自己能演 | 只能被动 | 举例（自己能演的） |');
push('|---|---|---|---|');
const emoCnt = countBy((a) => a.emotion);
for (const e of EMOTIONS) {
  const list = autoList.filter((a) => a.emotion === e);
  const passive = manual.filter((a) => a.emotion === e);
  push(`| ${e} | ${list.length} | ${passive.length} | ${list.slice(0, 4).map((a) => a.clip).join('、') || (passive.length ? '（只有被动的：' + passive.slice(0, 2).map((a) => a.clip).join('、') + '）' : '—')} |`);
}
const unknownEmo = Object.keys(emoCnt).filter((e) => !EMOTIONS.includes(e));
if (unknownEmo.length) push(`| （不在词表里）${unknownEmo.join('/')} | — | 语义表里有错字，先改 JSON |`);
push('');

// ── 三、逐条清单 ───────────────────────────────────────────────────
push('## 三、逐条清单（她能自己演的）', '');
push('列的含义：**情绪**是覆盖的情绪档；**表达的**是这一段在说什么、她想让他感觉到什么；');
push('**适用 / 不适用**是人的场景；**自己什么时候会演**是机器的话（需求 + 精力 + 闸门 + 要不要他在看）。', '');
const poolOrder = [...new Set(catalog.actions.map((a) => a.pool))];
for (const pool of poolOrder) {
  const list = autoList.filter((a) => a.pool === pool);
  if (!list.length) continue;
  push(`### ${pool}（${list.length} 条）`, '');
  if (POOLS[pool]) push(`> ${POOLS[pool]}`, '');
  push('| 动作 | 情绪 | 表达的（她想让他感觉到） | 适用情境 | 不适用场景 | 自己什么时候会演 |');
  push('|---|---|---|---|---|---|');
  for (const a of list) {
    const express = `${a.means}｜她说：「${a.tell}」`;
    push(`| **${cell(a.clip)}** | ${cell(a.emotion)} | ${cell(express)} | ${cell(a.when)} | ${cell(a.notWhen)} | ${cell(autoCn(a))} |`);
  }
  push('');
}

// ── 四、被动动作 ───────────────────────────────────────────────────
push('## 四、只能被动触发的（她自己一次都不许演）', '');
push('这些动作也有明确含义 —— 只是**由头必须来自外部**：他动手、插件的余额/工作循环、或者待机本身。', '');
const MANUAL_WHY = {
  idle: '待机是底噪，不是「她选择做点什么」。她自己找事做时不该用「什么也没干」来交差。',
  clicks: '只有他戳她的时候才演。她不能自己戳自己一下——那是穿帮。',
  drag: '只有她被他拎起来拖走时才演。',
  balance: '这组归插件的余额/用量事件管，数字得是真的才演。',
  workStatus: '这组归插件的「他在干活」循环管，得真有那一步才演。',
  文字: '要他说的话正好问到那一句才演（「是啊，吃什么」）。',
  小动作: '需要具体由头（被吓一跳 / 他刚行礼），不能凭空来。',
  吃什么: '要有点名的那件事（自嘲 / 聊 token）才演。',
  whisper: '碎碎念由插件定时器排程，我们只负责闭嘴别打断对话。'
};
push('| 动作 | 池子 | 什么时候才会演 | 为什么不许自己演 |');
push('|---|---|---|---|');
for (const a of manual) {
  const when = a.gate === 'never' ? '（不演）' : gateCn(a.gate);
  push(`| **${cell(a.clip)}** | \`${a.pool}\` | ${cell(when)} | ${cell(MANUAL_WHY[a.pool] || '由外部事件触发')} |`);
}
push('');

// ── 五、参数与排障 ─────────────────────────────────────────────────
push('## 五、参数在哪、怎么看她在想什么', '');
push('| 想改的东西 | 改哪 |');
push('|---|---|');
push('| 某条动作的情绪/含义/适用场景/闸门/能不能自己演 | `pet-actions.json` 里那一条（改完跑测试 + 重新生成本文档） |');
push('| 每小时几次、间隔多久、深夜几次 | `pet-actions.json` 的 `rules.budget` / `rules.night` |');
push('| 事件有效期、心情回落速度、处境里挂多久 | `model-v9.json` 的 `petLink.autonomy`（不写就用默认值） |');
push('| 演多久 | `model-v9.json` 的 `petLink.act.holdMs`（和手动动作同一口径） |');
push('');
push('排障：`GET /api/pet/act` 看此刻的上下文和上次判定；`POST /api/pet/act` 立刻问一次');
push('（**仍要过全部闸门**，这是「催一下」不是「无视规则硬演」）。控制台每次真演都会打一行');
push('`[自主] 动作名（需求｜情绪）因为……`，说不出来就不演 —— 那一行就是「含义不明」的对照表。', '');
push(`情绪档（\`EMOTIONS\`）：${EMOTIONS.join(' / ')}。`);

const output = md.join('\n');
const target = path.join(ROOT, '动作语义与自主触发规则.md');
if (process.argv.includes('--check')) {
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').trimEnd() : '';
  if (current !== output.trimEnd()) {
    console.error('动作语义文档已过期：请跑 node gen-actions-doc.mjs 重新生成');
    process.exit(1);
  }
  console.log(`动作语义文档已同步：${catalog.actions.length} 条动作 / ${autoList.length} 条可自主 / ${manual.length} 条被动`);
  process.exit(0);
}
fs.writeFileSync(target, output, 'utf8');
console.log(`已生成 动作语义与自主触发规则.md：${catalog.actions.length} 条动作 / ${autoList.length} 条可自主 / ${manual.length} 条被动`);
