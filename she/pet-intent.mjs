// 「我往左边挪两步」—— 她在桌面上说的这句话，到底要那只小身体做什么。
//
// 为什么需要单独一层：房间那套 intent.mjs 认的是「去哪儿」（书桌 / 书架 / 窗边 / 画板），
// 而她在桌宠身上能做的事是另一套：走两步、招个手、坐下、比心。
// 2026-11-19 用户的原话是「让她向左移动两步也没有完成」「招手那种小动作我试了好几回都没成」——
// 根子不在桌宠接口（接口是通的），而在 landText：她一出门，所有话都被当成
// 「房间那具身体的事」丢掉了，根本没有一层把「走两步」翻译成桌宠动作。
//
// 这一层只做翻译，不做执行：认得出来就给出 {kind, direction, steps, mode}，
// 执行（走 / 做动作 / 看屏幕）由 serve.mjs 调 petLink 完成，成败也由那边如实回。
//
// 2026-11-21 补的一层（kind:'clip'）：这张词表以前只有 60 来个口语词，覆盖的是
// 「有 mode 的那 26 条素材」，剩下 80 条（哈欠连天、骑木马、涮火锅、堆雪人…）能演、
// 但她说不出口。她的原话是「说『打个哈欠』它只回一句在桌宠上待着，没动作」。
// 现在有 mode 的先走 mode（actMap 校准过），没有的按素材名 / 口语别名直接播那条素材。
// 索引来自 pet-clips.mjs，首次用到时才读文件，测试可以注入一份假的。
//
// 纯函数，唯一的 IO 是第一次读 pet-actions.json（之后缓存）。

import { loadClipIndex, matchClip } from './pet-clips.mjs';

let CLIP_INDEX_CACHE = null;
function clipIndex(opts) {
  if (opts && opts.clips) return opts.clips;
  if (CLIP_INDEX_CACHE) return CLIP_INDEX_CACHE;
  try {
    CLIP_INDEX_CACHE = loadClipIndex();
  } catch {
    // 语义表读不出来就退回旧行为：认识的还是那几个 mode，别把整条口令链弄挂。
    CLIP_INDEX_CACHE = { entries: [], byClip: new Map(), spoken: [], groups: new Map() };
  }
  return CLIP_INDEX_CACHE;
}

const norm = (s) => String(s ?? '')
  .toLowerCase()
  .replace(/[\s，。！？、,.!?~～"'“”‘’()（）:：;；/\\|\n\r]+/g, '')
  .trim();

const CN_NUM = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/** 「两步 / 3 步 / 一下 / 一点」→ 步数；没说就算 2 步（两步是句人话，不是参数）。 */
function parseSteps(flat) {
  const m = /(\d{1,2})\s*步/.exec(flat);
  if (m) return Math.max(1, Number(m[1]));
  const cn = /([一两二三四五六七八九十])\s*步/.exec(flat);
  if (cn) return CN_NUM[cn[1]] || 2;
  if (/一下|一点|一小步|几步/.test(flat)) return /几步/.test(flat) ? 2 : 1;
  return 2;
}

/** 走路动词：走 / 挪 / 移 / 迈 / 退 / 蹭 / 贴。缺了它，「左边」只是在说方位。 */
const MOVE_VERB = /(走|挪|移|迈|退|蹭|靠|贴)/;

/**
 * 动作词表：她真能点名的那几个（都必须已经在 pet.json 的 gameplay.modes 里）。
 * 只收「说出来就是动作」的词，不收「想 / 看 / 玩」这种要靠上下文才成立的。
 */
const ACTIONS = [
  ['招手', 'wave'], ['招个手', 'wave'], ['挥个手', 'wave'], ['挥手', 'wave'], ['打招呼', 'wave'],
  // 2026-11-20：桌宠那段动画的画面是「凭空生花」，不是比心 —— 口令跟着画面走，
  // 她说的每个词都得是真做出来的事（插件里没有比心，就别让她说比心）。
  ['撒个花', 'heart'], ['撒花', 'heart'], ['撒一点花', 'heart'],
  ['贴贴', 'love'], ['抱抱', 'love'],
  ['蹦', 'jump'], ['跳', 'jump'],
  ['蹦一蹦', 'cheer'], ['蹦蹦', 'cheer'], ['加油', 'cheer'], ['开心', 'cheer'],
  ['转圈', 'spin'], ['转个圈', 'spin'], ['转一圈', 'spin'], ['转一转', 'spin'],
  // 2026-11-21：「坐下」在词表里，可她说的是「坐会儿」「坐一会儿」「坐一下」——
  // 全认不出来，于是整句落进房间引擎，桌上那具身体一步没动，回她一句「在桌面上待着」。
  // 口语里的「坐」有十几种说法，这里一次收齐（画面都是 sit 那一条：抱膝眯一会儿）。
  ['坐下', 'sit'], ['坐着', 'sit'], ['坐一会', 'sit'], ['坐会儿', 'sit'], ['坐一会儿', 'sit'],
  ['坐一下', 'sit'], ['坐坐', 'sit'], ['歇会儿', 'sit'], ['歇一下', 'sit'], ['歇一歇', 'sit'],
  ['伸懒腰', 'stretch'], ['懒腰', 'stretch'], ['伸个懒腰', 'stretch'],
  ['鞠躬', 'bow'],
  // 摇头/点头在插件里没有对应画面（摇头会放「东张西望」，点头和鞠躬是同一条），
  // 换成画面真在做的「东张西望」；否定和同意交给她用嘴说。
  ['看看四周', 'shake'], ['东张西望', 'shake'], ['四处看看', 'shake'],
  ['眨眨眼', 'blink'], ['眨眼', 'blink'], ['眨一下', 'blink'],
  ['挥挥手', 'wave'], ['摆摆手', 'wave'],
  ['吃冰淇淋', 'boba'], ['冰淇淋', 'boba'], ['冰激凌', 'boba'], ['吃雪糕', 'boba'],
  ['吃东西', 'eat'], ['吃点', 'eat'], ['吃饭', 'eat'],
  ['害羞', 'shy'], ['生气', 'angry'],
  // 哭 → 那段动画其实是「打瞌睡被惊醒」：是困，不是难过。
  ['打瞌睡', 'cry'], ['犯困', 'cry'], ['困了', 'cry'], ['困得不行', 'cry'],
  ['惊讶', 'surprise'], ['吃惊', 'surprise'],
  ['嘟嘴', 'pout'],
  // 「摇扇纳凉」这只动画的画面是扇扇子，不是打伞 —— 旧的「撑伞」留着兼容，
  // 但 2026-11-20 起给她的口令是「摇扇」（catalog 里就是这个词，说不出口就等于没这能力）。
  ['摇扇', 'umbrella'], ['扇风', 'umbrella'], ['纳凉', 'umbrella'], ['撑伞', 'umbrella'],
  ['摸头', 'pat'], ['摸摸', 'pat'],
  ['想事情', 'think'], ['发呆', 'sit'],
  // 2026-11-21：插件的 106 条素材里有一条「碎碎念-擦桌碎碎念」，画面就是拿袖子擦。
  // 以前没人用，她连「擦」这个字都说不出来 —— 现在给她一条真能做的。
  ['擦屏幕', 'wipe'], ['擦擦屏幕', 'wipe'], ['擦玻璃', 'wipe'], ['擦一擦', 'wipe'], ['擦桌子', 'wipe'],
  // 2026-11-20：「跳舞」原来指向 play，而 play 的画面是「原地专心玩魔方」——
  // 他说「跳个舞吧」，屏幕上她蹲着拧魔方。现在 dance 单独一条（优雅女仆舞）。
  ['跳舞', 'dance'], ['跳个舞', 'dance'], ['跳支舞', 'dance'], ['跳一支舞', 'dance'],
  ['玩一会', 'play'], ['玩一下', 'play']
];

/** 否定：她说「别招手」「不用比心」时不该真做。 */
const NEGATED = /(别|不要|不用|不想|甭)/;

/**
 * @param {string|object} text 她说的话（或 {want} 结构化意图）
 * @param {{clips?:object}} [opts] 注入动作索引（测试用）；不传就用真实那份
 * @returns {null|{kind:'walk'|'act'|'clip'|'look'|'list'|'stop', direction?:'left'|'right', steps?:number, mode?:string, clip?:string, matched:string, why:string}}
 */
export function petIntent(text, opts = {}) {
  const raw = typeof text === 'object' && text !== null
    ? (text.want ?? text.action ?? text.type ?? '')
    : text;
  const flat = norm(raw);
  if (!flat) return null;

  // 0) 停下来：「别动了 / 站住 / 停下」。
  if (/(别动|站住|停下|停一停|先别走|不要动)/.test(flat)) {
    return { kind: 'stop', matched: flat.match(/(别动|站住|停下|停一停|先别走|不要动)/)[0], why: '她说停下来' };
  }

  // 0.5) 「你会哪些动作 / 都有什么本事」—— 2026-11-21 她的原话是
  //      「动作多了不少，可我这边看不见清单，只能一个个试」。
  //      这条必须排在看屏幕、走两步前面：「你会搬图标吗」不该被当成动作。
  //      命中后由 serve 把清单（分组摘要 / 某一类的明细）念给她。
  if (
    /动作(清单|列表|大全|都有哪些)/.test(flat)
    || /动作都有(哪些|什么|啥)/.test(flat)
    || /都有(哪些|什么|啥)(动作|本事|玩法)/.test(flat)
    // 「吃的都有哪些」「玩的有啥」—— 分类细问。要求「有」后面跟 哪些/什么/啥，
    // 并且中间隔着「的 / 都」；「他今天吃了什么」这种聊天不命中。
    || /(吃|喝|玩|节令|节日|过节|干活|工作|困|睡|撒娇|跳舞|唱歌)(的|这一类|这类)?(都)?有(哪些|什么|啥)/.test(flat)
    || /(有|会)(哪些|什么|啥).{0,4}(吃|玩)/.test(flat)
    || /(你|自己)(都|还|平时|到底)?(会|能)(做|干)?(些什么|什么|哪些|啥|嘛)/.test(flat)
    || /(你|自己)(都|还|平时)?(会|能)(做|干)?(些什么|什么|哪些|啥|嘛)?(动作|本事|技能|招数|玩法|花样)/.test(flat)
  ) {
    const topics = [
      ['吃', /(吃|喝|馋|饿)/],
      ['玩', /(玩|耍)/],
      ['节令', /(节令|节日|过节|季节|下雪|雪|烟花|月饼)/],
      ['干活', /(干活|工作|上班|忙)/],
      ['困', /(困|睡|累)/],
      ['撒娇', /(撒娇|害羞|生气|委屈|闹)/]
    ];
    const hit = topics.find(([, re]) => re.test(flat));
    return {
      kind: 'list',
      topic: hit ? hit[0] : null,
      matched: '动作清单',
      why: hit ? `她想看看「${hit[0]}」这一类都有什么` : '她想知道自己会哪些动作'
    };
  }

  // 1) 看屏幕：她自己在桌面上「抬头看一眼他屏幕」。
  if (/(看|瞄|瞅).{0,6}(屏幕|电脑)|看你在干嘛|看看你在干什么/.test(flat)) {
    return { kind: 'look', matched: '看屏幕', why: '她想看一眼他的屏幕' };
  }

  // 1.5) 碰他桌面上的东西（2026-11-21，B 档 / C 档）：窗口、图标。
  //      这两条必须**点出对象**（「窗口」「图标」）。不点就不能认 ——
  //      「我藏起来」和「把窗口藏起来」在同一句里长得几乎一样，
  //      分不清的那天，她会把「我想躲一下」执行成「把你的软件全收掉」。
  const ICON_WORD = /(图标|快捷方式)/;
  const WIN_WORD = /(窗口|视窗|程序|软件|应用)/;

  if (ICON_WORD.test(flat)) {
    if (/(放回|还回|摆回|归位|挪回|弄回|恢复)/.test(flat)) {
      return { kind: 'icon', op: 'restore', matched: '图标放回去', why: '她要把搬走的图标放回原位' };
    }
    // 2026-11-21：补「动」—— 用户问的是「你能动我的图标吗」，她真去动的时候
    // 嘴里说的也是「我去动你那个图标」。不加这个字，她说得出口却落不了地。
    // 「别动我的图标」不会走到这儿：stop 那一段在最前面已经把它认走了。
    const verb = /(搬|偷|拿|挪|拖|丢|扔|抢|藏|吃|动)/.exec(flat);
    if (verb) {
      return { kind: 'icon', op: 'move', matched: verb[1] + '图标', why: '她要搬他桌面上的一个图标' };
    }
  }

  // 「放出来 / 放回来」不要求句子里出现「窗口」二字：「把QQ放回来吧」是句人话，
  // 而且她没有别的东西需要「放回来」（图标那条在上面已经先认掉了）。
  if (/(放出来|放回来|还回来|弹回来|弄回来|放开)/.test(flat)) {
    return { kind: 'desk', op: 'restore', matched: '把窗口放出来', why: '她要把收起来的窗口放出来' };
  }

  if (WIN_WORD.test(flat)) {
    // 顺序有意义：「偷看」不该被推窗口截走，「都收」也不该被「收起来」先吃掉。
    if (/(偷看|凑到|凑近|趴在|站.{0,4}(旁边|边上)|看.{0,3}窗口)/.test(flat)) {
      return { kind: 'desk', op: 'peek', matched: '凑到窗口边偷看', why: '她想凑到他窗口边上看' };
    }
    if (/(推|晃|摇|挤|撞)/.test(flat)) {
      return { kind: 'desk', op: 'nudge', matched: '推窗口一把', why: '她想推他窗口一把' };
    }
    if (/(都收|全收|全部|统统|一起|收光)/.test(flat) && /(收|最小化|关)/.test(flat)) {
      return { kind: 'desk', op: 'minimize-all', matched: '全都收起来', why: '她要把开着的窗口都收起来' };
    }
    if (/(收起来|收掉|收一下|最小化|关掉|合上|盖住|藏起来|藏掉)/.test(flat)) {
      // 「关掉」也走收起来：真关是关进程，她做不到也不该做（不可撤销）。
      // 回执里会说清楚「是收起来了，不是关掉」。
      return { kind: 'desk', op: 'minimize', matched: '把窗口收起来', why: '她要把一个窗口收起来' };
    }
  }

  // 2) 先认两件「走位 + 坐下」的行为 —— 藏起来、赖着不动。
  //    它们也是走位，只是多一个落点：**行为**，不是动作（坐下是原地 10 秒的小憩，
  //    这两个要先走到那块地方再坐）。放在 walk 前面，是因为「躲到边上」这种话里
  //    「躲」才是她的本意，「到边上」只是落点。
  const HIDE_WORDS = /(藏起来|躲起来|躲一下|藏一下|藏好了|躲好了|不让你看见|你找不到我|藏到边上|躲到边上|藏角落|躲角落)/;
  // 「别躲了 / 不用藏」是她让**停止**，不是让她躲得更好。归到 stop，由 serve 按 why 回话。
  if (/(别|不要|不用)(藏|躲)/.test(flat)) {
    return { kind: 'stop', matched: '别躲', why: '她说别躲了' };
  }
  if (HIDE_WORDS.test(flat)) {
    return { kind: 'hide', matched: flat.match(HIDE_WORDS)[0], why: '她想躲起来' };
  }
  // 「赖在你图标上 / 坐你图标上」：她要走到桌面图标那一片坐下，占着那块地方。
  // 注意这不是「坐下」那个动作 —— 坐下是原地 10 秒的小憩，这个要先走到落点再坐。
  const PERCH_WORDS = /(赖在|赖着不走|坐你|骑你|趴你|占着|占地方|蹲你桌面|搁我这儿|守着这块)/;
  if (/(别|不要|不用)(赖|占|坐你)/.test(flat)) {
    return { kind: 'stop', matched: '别赖着', why: '她说别赖在那儿' };
  }
  if (PERCH_WORDS.test(flat)) {
    return { kind: 'perch', matched: flat.match(PERCH_WORDS)[0], why: '她想赖在桌面上占块地方' };
  }

  // 3) 走两步：必须同时有方向 + 走路动词。
  const dirHit = /(左边?|左面|向左|往左|朝左)|(右边?|右面|向右|往右|朝右)/.exec(flat);
  if (dirHit && MOVE_VERB.test(flat)) {
    const direction = /左/.test(dirHit[0]) ? 'left' : 'right';
    // 「走到最左边 / 一直往左 / 走到头」不是两步，是**走到底**。
    // 2026-11-20 用户原话：「它往左走，走到一些时候会卡住，不能一直往左边走。」
    // 她说的是「走到最左边」，解析成「两步（160 像素）」就走两下站住 —— 看起来就是卡住。
    // 这一位交给 serve 的连续走：一段接一段走到贴边为止。
    const untilEdge = /(最左|最右|走到边|走到头|走到底|一直|贴边|屏幕边|屏幕左|屏幕右|尽头|边上去|最边上)/.test(flat);
    return {
      kind: 'walk',
      direction,
      steps: untilEdge ? 0 : parseSteps(flat),
      untilEdge,
      matched: dirHit[0],
      why: untilEdge
        ? (direction === 'left' ? '她要一直往左走到边' : '她要一直往右走到边')
        : (direction === 'left' ? '她要往左走' : '她要往右走')
    };
  }

  // 4) 动作：词表里最长匹配优先（「比个心」先于「比心」，「跳个舞」先于「跳」）。
  const sorted = [...ACTIONS].sort((a, b) => b[0].length - a[0].length);
  for (const [word, mode] of sorted) {
    const at = flat.indexOf(word);
    if (at < 0) continue;
    // 否定的那一下：看它前面 4 个字里有没有「别 / 不要 / 不想」。
    const lead = flat.slice(Math.max(0, at - 4), at);
    if (NEGATED.test(lead)) return null;
    const entry = clipIndex(opts).byClip?.get?.(word);
    return { kind: 'act', mode, matched: word, why: '她要' + word, ...(entry ? { clip: entry.clip } : {}) };
  }

  // 5) 没有 mode 的那 80 条素材（哈欠连天、骑木马、涮火锅、堆雪人…）：
  //    按「素材名 / 去前缀后的短名 / 口语别名」认。他点名要看的东西不受自主闸门限制 ——
  //    说「打个哈欠」就是现在打，不用先等到「她又困又没人说话」。
  const hit = matchClip(clipIndex(opts), flat);
  if (hit) {
    const at = flat.indexOf(hit.matched);
    const lead = flat.slice(Math.max(0, at - 4), at);
    if (NEGATED.test(lead)) return null;
    if (hit.entry?.mode) {
      return { kind: 'act', mode: hit.entry.mode, clip: hit.clip, matched: hit.matched, why: '她要' + hit.matched };
    }
    return { kind: 'clip', clip: hit.clip, matched: hit.matched, why: '她要' + hit.matched };
  }

  return null;
}
