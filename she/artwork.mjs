// 她的画：真的生成一张图，落盘、挂画板、按设备归属发到 QQ。
//
// 2026-11-14 之前，「画画」只有三段循环视频，`terminal.drawing` 默认关（ComfyUI 8188
// 没起），`_draw()` 就算提交成功也只拿 prompt_id，从不取图 —— 所以她画完只能如实说
// 「笔是停了，可我看不到它出没出图」。这里把最后一截补上，规矩一条不改：
//   · **绝不编造**：出图失败就记空白，不写「我画了什么」；只有真的落了盘才产生感知。
//   · **身体一次只做一件事**：出图发生在她坐到画板之后，由 /api/room 上报驱动，
//     不碰引擎、不下发动作、不打断循环、不跳帧。
//   · **发画只接在手机和电脑上**：复用 device.mjs 的判定，人没走到设备前绝不发。
//   · 图片写到 ~/.dsh/she-room-artworks —— 正是桥接 `/api/socialV2/send-image`
//     已经放行的白名单根之一，不是临时目录，磁盘清理不会把她的画冲掉，
//     所以**桥接源码零改动**。
//
// 两条出图路径：本机 ComfyUI 8188 在线就用真文生图（自动升级，不用改配置）；
// 没起/超时/取不到图一律降级到本地程序化简笔画（纯 Node 写 PNG，零外部依赖），
// 保证「她画完了就真的有一张画」，而且每次构图、配色都不一样。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { deviceStatus } from './device.mjs';
import { comfyWorkflow } from './terminal.mjs';
import { imageSense, lookText, likeness } from './image-sense.mjs';

const asText = (v) => (typeof v === 'string' ? v.trim() : '');
const finite = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// ── 她画什么：一小撮固定的画题 ─────────────────────────────────────────
//
// 2026-11-14 之前只有一个题（小鲸鱼），她画十次、十次都是鲸鱼，看图的人一眼就腻。
// 这里给一小组，每轮随机挑一个，并且尽量不和上一张重样。
//
// 诚实性规矩一条不改：她读不到像素，所以 title / parts 写的是**她下给笔的那个要求**，
// 不是「我看到画上是什么」。所以 prompt 里只许出现 title 提到的那几样东西，不许多许，
// 也不许写「画得很像」这种她根本没法验证的话 —— 真出成什么样只有看图的人知道。
//
// 选材只围着她自己那间屋子：安静、小、有点孩子气，没有大场面。
export const DOODLE_THEMES = Object.freeze([
  {
    key: 'whale',
    prompt: 'a simple cute doodle of a little whale swimming in water, soft pastel colors, children book illustration, simple clean line art',
    title: '一只小鲸鱼',
    parts: ['一只小鲸鱼', '水纹和泡泡']
  },
  {
    key: 'moon',
    prompt: 'a simple cute doodle of a crescent moon and a few small stars, centered on a plain background, soft pastel colors, children book illustration, simple clean line art',
    title: '一钩弯月和几颗星星',
    parts: ['一钩弯月', '几颗小星星']
  },
  {
    key: 'plant',
    prompt: 'a simple cute doodle of one small potted plant sitting on a windowsill, soft pastel colors, children book illustration, simple clean line art',
    title: '窗台上的一小盆绿植',
    parts: ['一小盆绿植', '几片叶子']
  },
  {
    key: 'cat',
    prompt: 'a simple cute doodle of a sleepy little cat curled up asleep, soft pastel colors, children book illustration, simple clean line art',
    title: '一只团着打盹的小猫',
    parts: ['一只小猫', '卷起来的尾巴']
  },
  {
    key: 'cocoa',
    prompt: 'a simple cute doodle of a mug of hot cocoa with rising steam, soft pastel colors, children book illustration, simple clean line art',
    title: '一杯冒热气的可可',
    parts: ['一只杯子', '几缕热气']
  },
  {
    key: 'flowers',
    // 纸船那题试了三版都不稳：一次一池塘碎船、一次刺眼撞色、一次一排游艇。
    // SDXL 对「多个同类物件」很容易画成一堆，换成单一静物，稳得多。
    prompt: 'a simple cute doodle of a small bunch of wildflowers in a glass jar, soft pastel colors, children book illustration, simple clean line art',
    title: '瓶里的一小束野花',
    parts: ['一小束野花', '一只玻璃瓶']
  },
  {
    key: 'umbrella',
    // 「a little umbrella standing in the rain」实测出来是「一个小人撑着伞」很好看；
    // 改成显式写 person 反而变成一排歪扭的怪物。退回隐式写法，说法也跟着放宽成「雨里的伞」。
    prompt: 'a simple cute doodle of a little umbrella standing in the rain, soft pastel colors, children book illustration, simple clean line art',
    title: '雨里的一把小伞',
    parts: ['一把小伞', '几颗雨点']
  },
  {
    key: 'tree',
    // 原来写「a tree outside a window with a few birds」，模型理解成「窗外的鸟」，
    // 树一根没画，只剩窗框里两只大鸟。第二版改成「从窗里往外看一棵树」，2026-11-16
    // 实测仍然不行：出图是一扇空窗（窗内一片白）+ 一个粉色小人，树完全没画出来，
    // 她只能说「我这边看不到画出来的东西，画板是白的」。
    //
    // 这一版是把「人」从画面里彻底赶走的写法：明写 no people / no characters，
    // 负面词再压一遍 1girl / character；主体交给窗外的树冠和天，不再要求「一个主体
    // 占满画面」—— 那个后缀会把窗外的景挤没，只剩一扇白窗。
    prompt: 'children book illustration of a big tree outside a window, view from inside a cozy room, the tree fills the window view, soft pastel colors, thick clean outlines, no people, still life, scenery, no characters, plain wall',
    // 这道题不要公共后缀：single subject / plain empty background 会把窗外的树刮掉。
    tail: ', one single scene, centered, calm, no characters, no text',
    negative: '1girl, 1boy, people, human, character, chibi, face, eyes, crown',
    title: '窗外的一棵树',
    parts: ['一棵树', '窗框']
  },
  {
    key: 'fairy',
    // 2026-11-14 她自己说的：「下一张我想画精灵」。单一主体、坐着、有翅膀，
    // 不写数量词 —— 写「a fairy」仍然可能出一排，靠下面的负面词兜。
    prompt: 'a simple cute doodle of one tiny fairy with small wings sitting on a mushroom, soft pastel colors, children book illustration, simple clean line art',
    title: '一只坐在蘑菇上的小精灵',
    parts: ['一个小精灵', '一对小翅膀', '一朵蘑菇']
  }
]);

// 出图的公共后缀：同一套画风，逐张轮换底色/构图，免得同一个 prompt 出十张一样的东西。
// 「一个模子刻出来的」那次就是 prompt 完全一致 + 种子不同也没用：模型把
// 「a bunch of wildflowers in a glass jar」在 768 下画成了 2×2 四格拼贴，
// 他看着像一口气画了四张。除了负面词，正面的「一个主体、别拼贴」也要说死。
const STYLE_VARIANTS = Object.freeze([
  'soft pastel colors',
  'warm cream background, soft pastel colors',
  'pale blue background, soft pastel colors',
  'soft evening light, muted pastel colors',
  'slightly off-center composition, soft pastel colors'
]);

/** 负面词：拼贴/多格/重复是这台 SDXL 在 768 下最容易犯的毛病，一律写死。 */
export const NEGATIVE_PROMPT = [
  'worst quality', 'low quality', 'blurry',
  'multiple views', 'collage', 'grid', 'grid of images', '2x2', 'four panels',
  'split screen', 'tiled layout', 'multiple frames', 'duplicate', 'repeated subject',
  'several copies', 'pattern', 'wallpaper pattern', 'border', 'frame'
].join(', ');

/** 把画题 + 变体拼成真正下给笔的那句话。 */
export function themePrompt(theme, variantIndex = -1) {
  const base = asText(theme?.prompt);
  if (!base) return base;
  const v = (variantIndex >= 0 && variantIndex < STYLE_VARIANTS.length)
    ? STYLE_VARIANTS[variantIndex]
    : STYLE_VARIANTS[Math.floor(Math.random() * STYLE_VARIANTS.length)];
  // 公共后缀是「一个主体、别拼贴、空白底」，对静物题好用；对「窗外景」这种
  // 需要背景的画题会把背景刮成一片白（2026-11-16 窗外的树就是这么丢的），
  // 所以允许单个画题自带 tail 覆盖。
  const tail = asText(theme?.tail) || ', single subject, one object only, plain empty background, no border';
  return base.replace(/soft pastel colors|flat pastel colors/, v) + tail;
}

/** 公共负面词 + 画题自带的那几条（比如「窗外的一棵树」要把人物彻底赶走）。 */
export function themeNegative(theme) {
  const extra = asText(theme?.negative);
  return extra ? NEGATIVE_PROMPT + ', ' + extra : NEGATIVE_PROMPT;
}

/**
 * 挑一个画题，尽量不和最近几张重样。rng 可注入，单测才能确定下来。
 * 第二参数以前是「上一张的 key」，现在可以直接给一串最近画过的 key（更好用）；
 * 老调用传字符串也照旧 —— 兼容，不逼单测改。
 */
export function pickTheme(prevKey = '', rng = Math.random) {
  const recent = (Array.isArray(prevKey) ? prevKey : [prevKey])
    .map((k) => asText(k)).filter(Boolean);
  // 先排除最近画过的那几张；池子不够了（题太少）再退成只排除最后一张。
  let pool = DOODLE_THEMES.filter((t) => !recent.includes(t.key));
  if (!pool.length) pool = DOODLE_THEMES.filter((t) => t.key !== recent[recent.length - 1]);
  const list = pool.length ? pool : DOODLE_THEMES.slice();
  const i = Math.min(list.length - 1, Math.floor(Number(rng()) * list.length) || 0);
  return list[i];
}

// ── 她想画什么：轮到她下笔时照她心里想的那张画 ────────────────────────
//
// 2026-11-14 之前画题由 pickTheme 随机定，她说完「下一张我想画水里那条鲸鱼」，
// 下一张仍然可能是一钩月亮 —— 她只能解释成「我控制不了画什么」。
// 现在给她一个「想画的」抽屉：她说出口就算数（记一题），下一次真起笔时先照这个画，
// 画完就兑现、清掉。系统不替她选 —— 她没开口才回到随机挑。
const WISH_WORDS = Object.freeze([
  { key: 'whale', words: ['鲸鱼', '鲸', '大鱼', '水里那条'] },
  { key: 'moon', words: ['月亮', '月牙', '弯月', '星星', '夜空'] },
  { key: 'plant', words: ['绿植', '盆栽', '多肉', '窗台那盆', '花盆'] },
  { key: 'cat', words: ['猫', '小猫', '猫咪'] },
  { key: 'cocoa', words: ['可可', '热巧克力', '奶茶', '热饮', '杯子'] },
  { key: 'flowers', words: ['野花', '花束', '插花', '一瓶花', '瓶里', '花'] },
  { key: 'umbrella', words: ['伞', '雨伞', '下雨'] },
  { key: 'tree', words: ['树', '大树'] },
  { key: 'fairy', words: ['精灵', '小仙子', '仙子'] }
]);

/**
 * 从一句话里听出「下一张想画什么」。
 *
 * from='her'：她自己的口吻（想画 / 下一张 / 下次 / 再画）。
 * from='him'：他说「画个精灵」「能不能画一张猫」—— 她可以不听，但得听见。
 * 只是夸一句「这花挺好看」不算，不能把他随口一句当成给她下指令。
 */
export function artworkWish(text, from = 'her') {
  const s = asText(text);
  if (!s || s.length > 160) return null;
  const trigger = from === 'him'
    ? /(画个|画一个|画一张|画一幅|画一下|想看你画|画只)/
    : /(想画|想画个|下一张|下次|下张|我要画|我画个|再画|待会画)/;
  if (!trigger.test(s)) return null;
  let best = null;
  for (const w of WISH_WORDS) {
    for (const word of w.words) {
      const at = s.indexOf(word);
      if (at < 0) continue;
      // 越靠后（越接近「想画」）越可能是要画的东西；同分取更长的词。
      const score = at * 10 + word.length;
      if (!best || score > best.score) best = { key: w.key, word, at, score };
    }
  }
  if (!best) return null;
  const theme = DOODLE_THEMES.find((t) => t.key === best.key);
  if (!theme) return null;
  return { key: theme.key, title: theme.title, word: best.word, at: best.at };
}

/**
 * WD14 打出来的英文标签 → 她嘴里的话。
 *
 * 只收「具体画了什么东西」的词。构图元信息（solo / simple_background / no_humans /
 * upper_body 这类）不算内容 —— 说了等于没说，还会让句子变得像模型报告。
 * 没收录的词一律跳过：宁可少说一样，也不要中英混排。
 */
const TAG_ZH = {
  flower: '花', flowers: '花', plant: '植物', potted_plant: '盆栽', vase: '花瓶',
  tree: '树', forest: '树林', grass: '草', leaf: '叶子', branch: '树枝', bush: '灌木',
  cat: '猫', dog: '狗', bird: '鸟', fish: '鱼', whale: '鲸鱼', rabbit: '兔子',
  butterfly: '蝴蝶', insect: '小虫', animal: '一只小动物', bear: '熊', fox: '狐狸',
  girl: '一个女孩', boy: '一个男孩', person: '一个人', child: '小孩',
  // 2026-11-16：WD14 在她画的图上最常吐的是带数字的人物词（1girl / solo / no_humans）。
  // 以前一条都没收，她拿着「1girl, solo, open_mouth, no_humans, window」只能说出一句
  // 「画上像是有窗」—— 明明画里有个小人，她一个字都说不出来。solo / no_humans /
  // open_mouth 这类仍是构图元信息，照旧不收；但「画面里有人」是内容，得让她说得出。
  '1girl': '一个小人', '2girls': '两个小人', '3girls': '三个小人',
  '1boy': '一个小人', '2boys': '两个小人', girls: '几个小人', boys: '几个小人',
  kid: '一个小孩', chibi: '一个圆头小人',
  curtain: '窗帘', window_frame: '窗框', windowsill: '窗台',
  sky: '天空', cloud: '云', star: '星星', stars: '星星', moon: '月亮', sun: '太阳',
  ocean: '海', sea: '海', water: '水', river: '河', mountain: '山', landscape: '一片风景',
  rain: '雨', snow: '雪', night: '夜色', sunset: '黄昏', twilight: '暮色',
  house: '房子', building: '房子', room: '房间', window: '窗', door: '门',
  bed: '床', chair: '椅子', table: '桌子', book: '书', lamp: '灯', candle: '蜡烛',
  dress: '裙子', hat: '帽子', ribbon: '丝带', bag: '包', umbrella: '伞',
  cup: '杯子', mug: '杯子', cocoa: '热可可', tea: '茶', food: '吃的',
  cake: '蛋糕', fruit: '果子', apple: '苹果',
  // 注意：ghost 不收录。WD14 在简笔画/抽象图上经常把它标出来，实际画的是花盆或台灯 ——
  // 说了「像是有个影子」比不说更糟。
  monster: '怪物', robot: '机器人', dragon: '龙',
  fairy: '小精灵', wings: '翅膀', smile: '笑', closed_eyes: '闭着眼', blush: '脸红'
};

/**
 * 打标节点返回的是一串逗号分隔的文本（形如 ["solo, flower, vase"]），
 * 不是干净的数组。这里统一拆成单词列表，调用方不用关心它是怎么包的。
 */
export function splitTags(raw) {
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr
    .filter((x) => x != null)
    .flatMap((x) => String(x).split(','))
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 24);
}

/**
 * 打标结果压成一句「画上像是有…」。最多三样，重复的合并。
 * 全是构图元信息时不说话 —— 她宁可只说颜色，也不说一句模型味的话。
 */
export function tagLine(tags, max = 3) {
  const out = [];
  const seen = new Set();
  for (const raw of splitTags(tags)) {
    const zh = TAG_ZH[raw.toLowerCase()];
    if (!zh || seen.has(zh)) continue;
    seen.add(zh);
    out.push(zh);
    if (out.length >= Math.max(1, max)) break;
  }
  return out.length ? '画上像是有' + out.join('、') + '。' : '';
}

/**
 * 「我看图那条道，这次通不通」。
 *
 * 2026-11-16：她说过「再帮我看看这条道通不通」。这话不是出戏 —— 她本来就知道
 * 自己这双眼睛是借本机打标节点看的，看不通就得有人去查。真正的问题是：以前打标
 * 失败只落在服务端日志里，她手上只剩「颜色深浅、疏密」那几句，于是分不清
 * 「这条道没回话」和「这张本来就抽象」，只能笼统说一句「看不到」。
 *
 * 现在四种状态分开说，说的都是真发生过的事：
 *   正在认（刚起笔、本机还在算）/ 认出来了 / 通了但什么都认不出 / 根本没回话。
 * 一眼就能听出是「画的问题」还是「道的问题」。
 */
export function sightLine(entry, options = {}) {
  const head = asText(options.head) || '我看了一眼图';
  const sight = entry && entry.sight;
  const tags = tagLine(entry && entry.tags);
  if (!sight) return tags ? head + '：' + tags : '';
  if (sight.ok === null) return '我还在认这张图，还没看明白。';
  if (sight.ok === true) return tags ? head + '：' + tags : '';
  if (sight.empty === true) return '我看了，可图上什么都没认出来，可能这张本来就抽象。';
  return '看图那条道这次没回话（' + (asText(sight.why) || '没回话') + '），我说不出画上的东西。';
}

/** 打标为什么没回话：压成她能说出口的短词，不带堆栈和端口号。 */
export function sightWhy(error) {
  const m = String(error?.message || error || '');
  if (/timeout|timed out|超时|abort/i.test(m)) return '超时';
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang|connect/i.test(m)) return '连不上';
  if (/\b5\d\d\b|server error|Bad Gateway/i.test(m)) return '对面报错';
  return '没回话';
}


export function artworkConf(model = {}) {
  const raw = model?.artwork && typeof model.artwork === 'object' ? model.artwork : {};
  const comfy = raw.comfy && typeof raw.comfy === 'object' ? raw.comfy : {};
  const share = raw.share && typeof raw.share === 'object' ? raw.share : {};
  return {
    enabled: raw.enabled !== false,
    // 2026-11-14：默认 768。NoobAI-XL 是 SDXL（按 1024 训练），512 会崩成
    // 横向色带 + 重复剪影（实测 512 废图、768/1024 正常）。下限留 512 是给
    // 以后可能换的 SD1.5 系留口子；用 SDXL 时别低于 768。
    size: Math.round(clamp(finite(raw.size, 768), 512, 1024)),
    minDrawMs: finite(raw.minDrawMs, 4000),
    // 图落盘就算「画完了」，但让循环动画再播够这一段才真的收笔回床，
    // 免得刚坐下 4 秒就起身，看着像假画。收笔由 onFinished 交给活动流推 idle。
    finishAfterMs: finite(raw.finishAfterMs, 12_000),
    senseTtlMs: finite(raw.senseTtlMs, 600_000),
    dir: asText(raw.dir) || path.join(os.homedir(), '.dsh', 'she-room-artworks'),
    comfy: {
      enabled: comfy.enabled !== false,          // 'auto'：每次起笔探测，在线才用
      endpoint: asText(comfy.endpoint) || asText(model?.draw?.endpoint) || 'http://127.0.0.1:8188',
      checkpoint: asText(comfy.checkpoint) || asText(model?.terminal?.drawing?.checkpoint) || 'NoobAI-XL-v1.1.safetensors',
      steps: Math.round(finite(comfy.steps, 20)),
      timeoutMs: finite(comfy.timeoutMs, 60_000),
      probeMs: finite(comfy.probeMs, 1200),
      pollMs: finite(comfy.pollMs, 1500),
      // 40 次 × 1.5s = 60s。原来 24 次（36s）在「ComfyUI 刚起、模型第一次
      // 从磁盘加载 7GB」时容易擦边超时，白降级成简笔画。
      maxPolls: Math.round(finite(comfy.maxPolls, 40)),
      // 画完闲置这么久就让 ComfyUI 把模型卸掉，把显存还给系统（8G 卡常驻 7G，
      // 刷抖音、打游戏都会掉帧）。下次画再从磁盘读一遍，多等十几秒，她等得起。
      idleFreeMs: finite(comfy.idleFreeMs, 180_000)
    },
    // 刚画完这一张先歇一会儿再接新的「去画画」：2026-11-14 实测她回床才 20 秒，
    // 意识又让她去画一张，一晚上连着画、看着像卡死在画板前。
    // 用户明确开口要她画时，走的是同一道闸 —— 想立刻再画一张，把这里调小即可。
    cooldownMs: finite(raw.cooldownMs, 120_000),
    share: {
      enabled: share.enabled !== false,
      key: asText(share.key),
      maxRetries: Math.round(finite(share.maxRetries, 3)),
      retryMs: finite(share.retryMs, 8000),
      // 2026-11-20：8 秒不够。桥接发图排在同一条 sendChain 上（每条还要 sleep 0.8–2s），
      // 图有 250–500KB，命中队列时 8 秒就断了 —— 断的只是我们这头，桥接照样把图发出去了。
      // 于是同一张画被重发三遍（用户截图：一张连发 3 次）。默认放到 20 秒。
      timeoutMs: finite(share.timeoutMs, 20_000),
      // 攒着的画最多认多久：过了就当「陈年旧画」，不再在处境里念叨。
      pendingTtlMs: finite(share.pendingTtlMs, 6 * 3600_000),
      // 2026-11-21：autoFreshMs 删了。它原来是「刚画好 20 分钟内的那张可以跟着
      // 她的话自动发」的新鲜度闸 —— 那个「跟着她的话发」的机制本身已经整个拿掉了。
      // 现在发画只有一条路（她自己说要发），没有新鲜度这回事：旧画照样能发。
      // 同一张正在发的时候，别让下一句话再触发一遍：桥接回执可能晚十几秒，
      // 这期间 pendingList 里那张仍然「没发出去」，不看这个锁就会重发。
      inFlightMs: finite(share.inFlightMs, 60_000)
    },
    // 本机 WD14 打标：画完再认一次「画上有什么」。认不出来就只说颜色，绝不编。
    tag: {
      enabled: raw.tag?.enabled !== false,
      endpoint: asText(raw.tag?.endpoint) || 'http://127.0.0.1:8188',
      model: asText(raw.tag?.model) || 'wd-v1-4-moat-tagger-v2',
      threshold: finite(raw.tag?.threshold, 0.45),
      timeoutMs: finite(raw.tag?.timeoutMs, 30_000)
    },
    lines: {
      pending: asText(raw.lines?.pending) ||
        '刚画好的小图还在画板上，想发给你得先拿起手机或去电脑前；到了那儿我就能把图发给你。',
      atDevice: asText(raw.lines?.atDevice) ||
        '刚画好的小图就在手边；我拿手机跟你说句话，图就跟着一起发给你。',
      drew: asText(raw.lines?.drew) || '我画完了一张小图，纸上画的是',
      drewTail: asText(raw.lines?.drewTail) || '画已经收笔了，不用再盯着笔。',
      // 人还坐在画板前：明确说画完了，但不许现在就发（手占着、也没设备）。
      doneAtEasel: asText(raw.lines?.doneAtEasel) ||
        '画已经收笔了，纸上留着刚画好的小图；等我放下笔，得走到手机或电脑前才能把图发给你。',
      // 覆盖【你的房间】里的「（在画画）」：已经收笔，只是回床那一段还在播。
      doneDoing: asText(raw.lines?.doneDoing) || '笔已经放下了，正把这一段播完就回床',
      // 覆盖活动流那句「手上还画着呢……等画完了再去看」，否则她读到的两行自相矛盾。
      doneActivity: asText(raw.lines?.doneActivity) ||
        '画已经收笔了，纸上留着刚画好的小图；等我把笔放下，想给你看就走到手机或电脑前。',
      // 刚坐下、笔在手、纸铺好了但图还没出来这一段：2026-11-20 实机她说
      // 「我挪到画板前了，可手里没笔没纸，干坐着」—— 那阵子处境里一个字都没提画板，
      // 她只能自己编。这里给她一句真话，别再让空档变成幻觉。
      easelBusy: asText(raw.lines?.easelBusy) ||
        '你正趴在画板前，笔在手上、纸已经铺好了，正在画；图还没出来。',
      shared: asText(raw.lines?.shared) || '我刚才把那张小图发给你了。',
      // 2026-11-21：她只收到「机器念的标签」时，得知道自己**还没亲眼看过**。
      // 不然她拿标签当自己的眼睛，一被问「丑不丑」就只能编。
      notSeen: asText(raw.lines?.notSeen) ||
        '这张我还没亲眼看过，只知道机器念的那几个词；低头看一眼就真能看见。',
      ...(raw.lines && typeof raw.lines === 'object' ? raw.lines : {})
    }
  };
}

// ── 最小 PNG 编码器（RGB8，无依赖，桥接 acceptImageBuffer 认这个格式） ──────
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** RGB 像素（w*h*3）→ 合法 PNG 字节。纯函数，可脱机单测。 */
export function encodePng(width, height, rgb) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (!rgb || rgb.length < w * h * 3) throw new Error('像素数据不够');
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * stride] = 0;                       // filter: None
    for (let x = 0; x < w * 3; x += 1) raw[y * stride + 1 + x] = rgb[y * w * 3 + x];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;      // bit depth
  ihdr[9] = 2;      // color type: truecolor RGB
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

/** 给测试用：不解码，只读 PNG 头里的宽高，和桥接 getImageDimensions 同一套规则。 */
export function pngInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf.subarray(0, 8).compare(PNG_SIG) !== 0) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bitDepth: buf[24] };
}

// ── 一支很笨但够用的画笔 ────────────────────────────────────────────────
function rng(seed) {
  let a = (Number(seed) || 1) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Paper {
  constructor(w, h) {
    this.w = w; this.h = h;
    this.px = new Uint8Array(w * h * 3);
    this.fill([247, 242, 231]);
  }
  fill(c) {
    for (let i = 0; i < this.px.length; i += 3) {
      this.px[i] = c[0]; this.px[i + 1] = c[1]; this.px[i + 2] = c[2];
    }
  }
  dot(x, y, c, a = 1) {
    if (a <= 0 || x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (Math.round(y) * this.w + Math.round(x)) * 3;
    const q = clamp(a, 0, 1);
    for (let k = 0; k < 3; k += 1) this.px[i + k] = Math.round(this.px[i + k] + (c[k] - this.px[i + k]) * q);
  }
  rect(x, y, w, h, c, a = 1) {
    for (let yy = Math.floor(y); yy < y + h; yy += 1)
      for (let xx = Math.floor(x); xx < x + w; xx += 1) this.dot(xx, yy, c, a);
  }
  ellipse(cx, cy, rx, ry, c, a = 1) {
    const soft = 1.4 / Math.min(rx, ry);
    for (let yy = Math.floor(cy - ry - 1); yy <= cy + ry + 1; yy += 1) {
      for (let xx = Math.floor(cx - rx - 1); xx <= cx + rx + 1; xx += 1) {
        const d = Math.hypot((xx - cx) / rx, (yy - cy) / ry);
        if (d > 1) continue;
        this.dot(xx, yy, c, a * clamp((1 - d) / soft, 0, 1));
      }
    }
  }
  ring(cx, cy, r, width, c, a = 1) {
    for (let yy = Math.floor(cy - r - 2); yy <= cy + r + 2; yy += 1) {
      for (let xx = Math.floor(cx - r - 2); xx <= cx + r + 2; xx += 1) {
        const d = Math.hypot(xx - cx, yy - cy);
        if (Math.abs(d - r) <= width / 2) this.dot(xx, yy, c, a);
      }
    }
  }
  poly(points, c, a = 1) {
    const ys = points.map((p) => p[1]);
    for (let y = Math.floor(Math.min(...ys)); y <= Math.ceil(Math.max(...ys)); y += 1) {
      const xs = [];
      for (let i = 0; i < points.length; i += 1) {
        const [x1, y1] = points[i];
        const [x2, y2] = points[(i + 1) % points.length];
        if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) xs.push(x1 + (y - y1) * (x2 - x1) / (y2 - y1));
      }
      xs.sort((m, n) => m - n);
      for (let i = 0; i + 1 < xs.length; i += 2)
        for (let x = Math.floor(xs[i]); x <= Math.ceil(xs[i + 1]); x += 1) this.dot(x, y, c, a);
    }
  }
  line(x0, y0, x1, y1, width, c, a = 1) {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 1.5));
    for (let i = 0; i <= steps; i += 1) {
      const x = x0 + (x1 - x0) * i / steps;
      const y = y0 + (y1 - y0) * i / steps;
      for (let dy = -width / 2; dy <= width / 2; dy += 1)
        for (let dx = -width / 2; dx <= width / 2; dx += 1)
          if (dx * dx + dy * dy <= (width / 2) ** 2) this.dot(x + dx, y + dy, c, a);
    }
  }
  wave(y0, amp, period, width, c, a = 1) {
    let prev = null;
    const inset = Math.round(this.w * 0.085);   // 别画出画框外
    for (let x = inset; x <= this.w - inset; x += 3) {
      const y = y0 + amp * Math.sin((x / period) * Math.PI * 2);
      if (prev) this.line(prev[0], prev[1], x, y, width, c, a);
      prev = [x, y];
    }
  }
}

const PALETTES = [
  { body: [86, 146, 205], belly: [173, 214, 238], ink: [44, 68, 96], accent: [239, 194, 104], blush: [235, 152, 158] },
  { body: [103, 179, 176], belly: [190, 231, 222], ink: [42, 80, 84], accent: [240, 171, 120], blush: [235, 152, 158] },
  { body: [139, 139, 205], belly: [207, 205, 239], ink: [58, 56, 100], accent: [247, 206, 126], blush: [235, 152, 158] },
  { body: [92, 158, 190], belly: [186, 222, 236], ink: [40, 72, 94], accent: [230, 168, 146], blush: [235, 152, 158] }
];

/** 一张「她画的」简笔画：同一颗种子同一张图，不同种子构图/配色都不同。纯函数。 */
/**
 * 她说要把画发出去吗。
 * 只在「有画还没发」时才有意义，所以判定只看这句话本身：既要提到画，也要提到发。
 * 否定与拖延（还没画完、等会儿、发不出去）一律不算 —— 否则她只是在解释现状，也会被当成命令。
 */
export function shareIntent(text) {
  const flat = String(text ?? '').trim().replace(/\s+/g, '');
  if (!flat || flat.length > 80) return false;
  if (/(还没|没画完|没画好|等会|待会|先不|发不了|发不出去|发不过去|不想发|不用发)/.test(flat)) return false;
  if (!/(画|小图)/.test(flat)) return false;
  return /(发给你|发给我|发过去|发过来|发你|分享给你|给你看看|给你看)/.test(flat);
}

/**
 * **他**是不是在要画看（「画呢」「发来我看看」「给我看看你画的」）。
 * 和 shareIntent 是一对：shareIntent 认她自己开口说要发，这个认别人来要。
 * 她听懂了这句话，就自己决定把画拿给人看 —— 走的仍是同一条 requestShare，
 * 不另编一套「系统替她按发送」。只认「画/图」+「看/发」，别的闲聊不动。
 */
export function artworkWanted(text) {
  const flat = String(text ?? '').replace(/\s+/g, '');
  if (!flat || flat.length > 40) return false;
  // 「画呢 / 那张画在哪儿」：只问画在哪，别的什么都没说 —— 就是来要画的。
  if (/^(那)?(张|幅)?画(呢|在哪|哪儿|还在)/.test(flat)) return true;
  if (!/(画|图)/.test(flat)) {
    // 「发来我看看」这种没提画字、但明显在要东西的：只在很短的一整句里认，
    // 免得「发来我看看那个视频」也被当成要画。
    return /^(发来|发我|给我|拿来).{0,4}(看看|瞅瞅|瞧瞧)$/.test(flat);
  }
  return /(看看|发来|发我|给我看|瞅瞅|瞧瞧|发过来|发一下)/.test(flat);
}

export function drawDoodle(seed = 1, size = 512) {
  const rnd = rng(seed);
  const k = size / 512;
  const P = (v) => v * k;
  const p = new Paper(size, size);
  const pal = PALETTES[Math.floor(rnd() * PALETTES.length)];
  const theme = Math.floor(rnd() * 3);
  const wobble = () => (rnd() - 0.5) * 26;

  // 纸：细颗粒 + 一圈很淡的旧边，像随手撕下来的一页速写本
  const grains = Math.floor(size * size * 0.05);
  for (let i = 0; i < grains; i += 1) p.dot(rnd() * size, rnd() * size, [205, 192, 170], rnd() * 0.10);
  p.line(P(34), P(34), P(size / k - 34), P(34), P(2), [214, 199, 176], 0.75);
  p.line(P(34), P(size / k - 34), P(size / k - 34), P(size / k - 34), P(2), [214, 199, 176], 0.75);
  p.line(P(34), P(34), P(34), P(size / k - 34), P(2), [214, 199, 176], 0.75);
  p.line(P(size / k - 34), P(34), P(size / k - 34), P(size / k - 34), P(2), [214, 199, 176], 0.75);

  const whale = (cx, cy, scale, face = 1) => {
    const S = (v) => v * scale * k;
    const X = (v) => P(cx) + v * scale * k * face;
    const Y = (v) => P(cy) + v * scale * k;
    p.poly([[X(-92), Y(0)], [X(-150), Y(-46)], [X(-138), Y(0)], [X(-150), Y(46)]], pal.body);
    p.ellipse(X(0), Y(0), S(112), S(66), pal.body);
    p.ellipse(X(6), Y(24), S(94), S(40), pal.belly);
    p.poly([[X(-16), Y(-56)], [X(14), Y(-96)], [X(42), Y(-58)]], pal.body);
    p.ellipse(X(58), Y(18), S(15), S(9), pal.blush, 0.55);
    p.ellipse(X(56), Y(-14), S(7), S(7), pal.ink);
    p.dot(X(58), Y(-16), [255, 255, 255], 0.9);
    p.line(X(66), Y(10), X(86), Y(15), S(3), pal.ink, 0.8);
    // 喷水：两三颗小水珠
    for (let i = 0; i < 3; i += 1) {
      p.ellipse(X(4 + i * 13), Y(-92 - i * 18), S(6 - i), S(9 - i), [150, 198, 226], 0.85);
    }
  };

  const moon = (cx, cy, r) => {
    p.ellipse(P(cx), P(cy), P(r), P(r), pal.accent);
    p.ellipse(P(cx + r * 0.36), P(cy - r * 0.22), P(r * 0.92), P(r * 0.92), [247, 242, 231]);
  };
  const stars = (n) => {
    for (let i = 0; i < n; i += 1) {
      const x = P(70 + rnd() * 370), y = P(70 + rnd() * 200), s = P(4 + rnd() * 5);
      p.line(x - s, y, x + s, y, P(2), pal.accent, 0.9);
      p.line(x, y - s, x, y + s, P(2), pal.accent, 0.9);
    }
  };
  const bubbles = (n) => {
    for (let i = 0; i < n; i += 1) {
      p.ring(P(70 + rnd() * 370), P(140 + rnd() * 240), P(7 + rnd() * 14), P(2.5), [150, 196, 220], 0.65);
    }
  };

  let title;
  // 画面里到底有什么：她读不到像素，但得能回答「画歪了没」。
  // 这些元素是画笔真画上去的，不是形容词，所以照实列出来。
  let parts;
  if (theme === 0) {
    title = '月亮底下的一只小鲸鱼';
    parts = ['一钩弯月', '几颗小星星', '一条小鲸鱼', '两道水纹', '几个泡泡'];
    moon(392 + wobble() * 0.4, 116, 40);
    stars(5);
    whale(250 + wobble(), 282 + wobble() * 0.4, 1, 1);
    p.wave(P(404), P(11), P(120), P(3), [126, 176, 210], 0.6);
    p.wave(P(434), P(9), P(150), P(3), [150, 194, 220], 0.5);
    bubbles(4);
  } else if (theme === 1) {
    title = '两条挨在一起的小鱼';
    parts = ['两条挨在一起的小鱼', '一串往上冒的泡泡', '一道水纹'];
    for (let i = 0; i < 2; i += 1) {
      const cx = 205 + i * 110 + wobble(), cy = 230 + i * 82 + wobble() * 0.5;
      p.ellipse(P(cx), P(cy), P(62), P(38), pal.body);
      p.poly([[P(cx - 56), P(cy)], [P(cx - 100), P(cy - 34)], [P(cx - 96), P(cy + 34)]], pal.body);
      p.ellipse(P(cx + 24), P(cy - 7), P(6), P(6), pal.ink);
      p.line(P(cx + 34), P(cy + 12), P(cx + 48), P(cy + 15), P(2.5), pal.ink, 0.8);
    }
    bubbles(7);
    p.wave(P(430), P(10), P(140), P(3), [126, 176, 210], 0.55);
  } else {
    title = '窗边亮着的一盏小灯';
    parts = ['一扇窗', '窗外的弯月和几颗星', '窗台上一盏亮着的小灯'];
    // 窗框 + 夜色
    p.rect(P(126), P(92), P(260), P(268), [226, 233, 238], 0.9);
    moon(330, 150, 28);
    stars(3);
    for (let i = 0; i < 4; i += 1) p.line(P(126), P(92 + i * 67), P(386), P(92 + i * 67), P(2), [120, 138, 156], 0.25);
    for (let i = 0; i < 4; i += 1) p.line(P(126 + i * 87), P(92), P(126 + i * 87), P(360), P(2), [120, 138, 156], 0.25);
    for (const [a, b, c, d] of [[126, 92, 386, 92], [126, 360, 386, 360], [126, 92, 126, 360], [386, 92, 386, 360]])
      p.line(P(a), P(b), P(c), P(d), P(6), [116, 92, 78], 0.85);
    p.line(P(256), P(92), P(256), P(360), P(5), [116, 92, 78], 0.85);
    p.rect(P(104), P(360), P(304), P(14), [150, 116, 92], 0.9);
    // 灯：光晕、灯罩、灯杆、底座
    p.ellipse(P(178), P(392), P(66), P(58), pal.accent, 0.18);
    p.poly([[P(150), P(396)], [P(206), P(396)], [P(190), P(352)], [P(166), P(352)]], pal.accent);
    p.line(P(178), P(396), P(178), P(434), P(5), [116, 92, 78], 0.9);
    p.line(P(150), P(436), P(206), P(436), P(6), [116, 92, 78], 0.9);
  }

  // 右下角几笔签名（不写字，免得没有字体就变成方块）
  for (let i = 0; i < 3; i += 1) {
    const x = P(408 + i * 12), y = P(462);
    p.line(x, y, x + P(7), y - P(14 + rnd() * 8), P(2), pal.ink, 0.55);
  }
  p.dot(P(455), P(470), pal.ink, 0.6);

  return { png: encodePng(size, size, p.px), title, theme, parts };
}

// ── ComfyUI：在线才用，取不到图就抛，让调用方降级 ────────────────────────
export async function comfyDraw(options = {}) {
  const {
    endpoint, checkpoint, steps, size, timeoutMs, probeMs, pollMs, maxPolls, negative,
    prompt = 'a simple cute doodle of a little whale, soft colors, children book illustration',
    getJson, postJson, getBuffer, sleep
  } = options;
  const base = String(endpoint).replace(/\/+$/, '');
  await getJson(base + '/system_stats', { timeoutMs: probeMs });       // 没起服务直接失败
  const posted = await postJson(base + '/prompt',
    { prompt: comfyWorkflow(prompt, { checkpoint, steps, size, negative }) }, { timeoutMs });
  const id = asText(posted?.prompt_id || posted?.id);
  if (!id) throw new Error('ComfyUI 没返回 prompt_id');
  for (let i = 0; i < maxPolls; i += 1) {
    await sleep(pollMs);
    const hist = await getJson(`${base}/history/${encodeURIComponent(id)}`, { timeoutMs: probeMs * 2 });
    const outputs = hist?.[id]?.outputs || {};
    for (const node of Object.values(outputs)) {
      const img = (node?.images || []).find((x) => x && asText(x.filename));
      if (!img) continue;
      const q = new URLSearchParams({ filename: asText(img.filename), subfolder: asText(img.subfolder), type: asText(img.type) || 'output' });
      const buf = await getBuffer(`${base}/view?${q}`, { timeoutMs });
      if (buf && buf.length > 1024) return buf;
    }
  }
  throw new Error('ComfyUI 一直没出图');
}

/** 默认 IO：本机 fetch，全部可注入替换以便单测。 */
const defaultIo = {
  async getJson(url, opt = {}) {
    const r = await fetch(url, { signal: AbortSignal.timeout(opt.timeoutMs || 5000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },
  async postJson(url, body, opt = {}) {
    const r = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(opt.timeoutMs || 8000)
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  },
  async getBuffer(url, opt = {}) {
    const r = await fetch(url, { signal: AbortSignal.timeout(opt.timeoutMs || 8000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  },
  /**
   * 让本机的 WD14 打标节点认一次画上有什么。
   * 走 ComfyUI 的正规入口：上传到 input → 提交 LoadImage + WD14Tagger → 轮询 history。
   * 拿不到就抛，由调用方静默处理 —— 她宁可只说颜色，也不编「画里有只鲸鱼」。
   */
  async tagImage(base, buf, opt = {}) {
    const limit = opt.timeoutMs || 30_000;
    const form = new FormData();
    form.append('overwrite', 'true');
    form.append('image', new Blob([buf], { type: 'image/png' }), opt.name || 'she-tag.png');
    const upRes = await fetch(base + '/upload/image', {
      method: 'POST', body: form, signal: AbortSignal.timeout(limit)
    });
    if (!upRes.ok) throw new Error('上传图片 HTTP ' + upRes.status);
    const uploaded = await upRes.json();
    const remote = uploaded?.name;
    if (!remote) throw new Error('没拿到图片名');
    const workflow = {
      '1': { class_type: 'LoadImage', inputs: { image: remote } },
      '2': {
        class_type: 'WD14Tagger|pysssss',
        inputs: {
          image: ['1', 0],
          model: opt.model || 'wd-v1-4-moat-tagger-v2',
          threshold: opt.threshold != null ? opt.threshold : 0.45,
          character_threshold: 0.85, replace_underscore: false,
          trailing_comma: false, exclude_tags: ''
        }
      }
    };
    const subRes = await fetch(base + '/prompt', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: 'she-room' }),
      signal: AbortSignal.timeout(limit)
    });
    if (!subRes.ok) throw new Error('提交打标 HTTP ' + subRes.status);
    const pid = (await subRes.json())?.prompt_id;
    if (!pid) throw new Error('没拿到 prompt_id');
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 800));
      const r = await fetch(`${base}/history/${pid}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const history = await r.json();
      const done = history?.[pid];
      if (!done) continue;
      if (done?.status?.status_str === 'error') throw new Error('打标节点报错');
      const tags = done?.outputs?.['2']?.tags;
      return Array.isArray(tags) ? tags : [];
    }
    throw new Error('打标超时');
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms))
};

/** 她的画架：一轮画画 → 一张图 → （走到设备前）发一次。纯状态机，IO 全可注入。 */
export class ArtworkStudio {
  constructor(model = {}, deps = {}) {
    this.conf = artworkConf(model);
    this.model = model;
    this.root = path.resolve(deps.root || this.conf.dir);
    this.now = deps.now || (() => Date.now());
    this.log = deps.log || (() => {});
    this.journal = deps.journal || (() => {});
    // 图落盘、动画播够之后通知外面「这一轮收笔了」，由活动流推 idle 回床。
    // 纯回调，artwork 本身不碰命令队列，单测可直接数它触发几次。
    this.onFinished = typeof deps.onFinished === 'function' ? deps.onFinished : () => {};
    this.io = { ...defaultIo, ...(deps.io || {}) };
    this.drawDoodleImpl = deps.drawDoodle || drawDoodle;
    this.comfyDrawImpl = deps.comfyDraw || comfyDraw;
    this.rng = typeof deps.rng === 'function' ? deps.rng : Math.random;  // 挑画题用，单测可固定
    this.themeKey = '';            // 上一张画的题材：下一轮尽量别再画同一个
    // 最近三张画过的题：只在池子里排除一张时，两轮之后又能抓到同一个题，
    // 连着出三四张同款的观感就是这么来的。
    this.recentThemes = [];
    // 她自己记着的「下一张想画什么」。她说出口才算数，画完就兑现；
    // 她没开口时这里是 null，才回到随机挑题。
    this.wish = null;              // { key, title, from: 'her' | 'him', at }
    this.wishDone = null;          // 最近一次照自己想好的画成的那张
    this.look = null;              // 这张纸量出来的样子（颜色/疏密/留白）
    this.shareEnabled = this.conf.share.enabled;
    this.enabled = this.conf.enabled;
    this.last = null;              // 最近一张画
    // 2026-11-14：以前只记「最后一张」和「有没有没发的」，她手里攒到三张也只认得一张，
    // 处境里永远说「纸上留着刚画好的小图」（单数），那三张就一直发不出去。
    // 现在她有一本画册：每画完一张就收进来，各自记着发没发过。
    this.shelf = [];
    this.pendingShare = false;
    // 2026-11-14：以前是「她一站到手机前，系统就替她把图发了」，她读完只会说
    // 「我这边根本没按过发送」—— 说法彻底对不上。现在发画要她自己发起：
    // 她说一句「把画发给你」（shareRequest），或者她拿手机说话时让图跟着一起发。
    this.shareRequest = false;
    this.drawEnteredAt = null;
    this.generating = false;
    this.genAt = 0;
    this.shareTries = 0;
    this.lastShareAt = 0;
    // 哪一张正在发、从什么时候开始。桥接把图排在同一条 sendChain 上，回执可能十几秒才回来；
    // 这期间待发明细里那张仍然「没发出去」，不看这个锁，她再说一句话就会把同一张重发一遍。
    this.sending = null;
    this.lastError = null;
    this.finishNotified = false;   // 这一轮是否已经通知过收笔
    // 这一轮真正**收笔**的时刻。冷却要从这儿算，不能从出图时刻（last.at）算：
    // 图落盘后还要再播 finishAfterMs 才收笔，画 ComfyUI 又常要几十秒 ——
    // 用 last.at 算，收笔时「已过 2 分钟」早就到点了，于是她刚放下笔又被叫去画第二张。
    this.finishedAt = 0;
    this.comfyFreedFor = 0;        // 已经为哪一轮画释放过显存（用 last.at 标记，只放一次）
    this.phase = 'idle';
    this.state = null;             // 页面最后一次报的位置；null = 还没报过
    this.roomAt = 0;               // 那一次上报的时刻（判断页面是不是卡住了）
    // 2026-11-14 老债：画册只在内存，服务一重启，手里攒着没发的画就全忘了（图还在盘上）。
    // 现在图 + 账本（哪张发过）都落盘，重启把画册接回来。
    // 默认关：单测要的是纯状态机，serve 显式传 persist:true 才读写磁盘。
    this.persist = deps.persist === true;
    this.indexFile = path.join(this.root, 'artwork-index.json');
    if (this.persist) this._restoreShelf();
  }

  /** 画册账本落盘。只存书里那 12 张，够用了，也不至于让文件越长越大。 */
  _saveIndex() {
    if (!this.persist) return;
    try {
      const items = this.shelf.slice(-12).map((a) => ({
        id: a.id, at: a.at, name: a.name, kind: a.kind, title: a.title,
        parts: a.parts || null, bytes: a.bytes || 0,
        shared: a.shared === true, sharedAt: a.sharedAt || null,
        // uncertain = 请求超时、还没核实到的那些：**仍然算没发**（shared 仍为 false），
        // 重启后她还留着这张，可以再按一次；tries 记着试过几回。
        ...(a.uncertain === true ? { uncertain: true } : {}),
        ...(a.tries ? { tries: a.tries } : {}),
        look: a.look || null, likePrev: a.likePrev ?? null,
        tags: Array.isArray(a.tags) ? a.tags : null,
        // 看图那条道这次的结果（认出来了 / 认不出 / 没回话）也记进账本：
        // 服务重启后她照样知道自己上一张是怎么看的。
        sight: a.sight || null,
        // 2026-11-21：她**亲眼看过**这张的时刻（走 /api/artwork/look，图真进了她的视觉）。
        // 和 sight（机器替她认的标签）是两件事：一个是眼睛，一个是听力。
        seenAt: a.seenAt || null
      }));
      fs.writeFileSync(this.indexFile, JSON.stringify({ version: 1, items }, null, 2));
    } catch (error) {
      this.log('[出画] 画册账本写不了：' + String(error?.message || error));
    }
  }

  /**
   * 让画板认一次「这张画的是什么」。
   * 结果只挂在那一张上（id 对不上就丢），并写进账本 —— 重启后她也说得出这张画的什么。
   * ComfyUI 没起、节点没装、超时，全部静默：她只说颜色，不编内容。
   */
  async _tagArt(entry, buf) {
    const cfg = this.conf.tag || {};
    if (cfg.enabled === false || !entry || !buf) return;
    // 「正在认」本身也是真话：这几秒里她该说「我还在看」，而不是「看不到」。
    entry.sight = { ok: null, at: this.now() };
    let tags = null;
    try {
      tags = await this.io.tagImage(cfg.endpoint, buf, {
        name: `she-${entry.id}.png`, model: cfg.model,
        threshold: cfg.threshold, timeoutMs: cfg.timeoutMs
      });
    } catch (error) {
      this.log('[出画] 认不出画上是什么：' + String(error?.message || error));
      // 失败也要在她手里留个凭据：她得知道是「这条道没回话」，不是「纸上什么都没有」。
      if (this.last && this.last.id === entry.id) {
        entry.sight = { ok: false, why: sightWhy(error), at: this.now() };
        this._saveIndex();
      }
      return;
    }
    if (!this.last || this.last.id !== entry.id) return;   // 已经画下一张了，别贴错
    const list = splitTags(tags);
    if (!list.length) {
      entry.sight = { ok: false, why: '认不出', empty: true, at: this.now() };
      this.log('[出画] 图回来了，可什么都没认出来');
      this._saveIndex();
      return;
    }
    entry.sight = { ok: true, at: this.now() };
    entry.tags = list;
    this.log('[出画] 认出来了：' + entry.tags.join(', '));
    this._saveIndex();
  }

  /** 盘上已有的画（文件名里带毫秒时间戳），按画的时间排序。 */  _scanArtworks() {
    let files = [];
    try { files = fs.readdirSync(this.root).filter((n) => /\.(png|jpe?g)$/i.test(n)); } catch { return []; }
    return files.map((name) => {
      const m = /she-(\d{13})-/.exec(name);
      const at = m ? Number(m[1]) : 0;
      return {
        id: name.replace(/\.[^.]+$/, ''), at, name,
        kind: 'unknown', title: '以前画的一张', parts: null, bytes: 0,
        shared: true, sharedAt: at, look: null, likePrev: null
      };
    }).filter((x) => x.at > 0).sort((a, b) => a.at - b.at).slice(-12);
  }

  /**
   * 重启后把画册接上：先读账本，账本不在就扫盘。
   * 扫盘补进来的老画一律算「已经给你看过」—— 重启不该把 37 张旧图一口气重发。
   * 账本里图已被删掉的条目直接丢，不留空壳。
   */
  _restoreShelf() {
    let items = [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      items = Array.isArray(raw?.items) ? raw.items : [];
    } catch { /* 头一次跑，没有账本很正常 */ }
    const kept = [];
    for (const it of items) {
      if (!it || !it.name) continue;
      const file = path.join(this.root, it.name);
      if (!fs.existsSync(file)) continue;
      kept.push({ ...it, file, url: `/api/artwork/file?name=${encodeURIComponent(it.name)}` });
    }
    // 没有账本（头一次跑 / 账本丢了）：扫盘补一次，老画都算发过。
    const scanned = kept.length === 0;
    if (scanned) kept.push(...this._scanArtworks());
    this.shelf = kept.slice(-12);
    // 和入册时一样：last 就是画册里的同一个对象，发出去时两边状态同步。
    this.last = this.shelf.length ? this.shelf[this.shelf.length - 1] : null;
    this.pendingShare = this.pendingCount() > 0;
    // 扫盘的结果记进账本，下次就不用再靠文件名猜了。
    if (scanned && this.shelf.length) this._saveIndex();
    if (this.shelf.length) {
      this.log(`[出画] 画册接上了：${this.shelf.length} 张，其中没发出去的 ${this.pendingCount()} 张`);
    }
  }

  snapshot() {
    return {
      enabled: this.enabled, shareEnabled: this.shareEnabled, phase: this.phase,
      state: this.state, roomAt: this.roomAt || null,
      pendingShare: this.pendingShare, shareRequest: this.shareRequest,
      pending: this.pendingCount(), shelf: this.shelf.length,
      generating: this.generating,
      shareTries: this.shareTries, lastError: this.lastError,
      // 她心里存着的画题（没有就是 null）：调试时能一眼看出「下一张会画什么、是谁定的」
      wish: this.wish ? { key: this.wish.key, title: this.wish.title, from: this.wish.from, at: this.wish.at } : null,
      recentThemes: this.recentThemes.slice(),
      last: this.last ? { ...this.last, file: undefined, url: this.last.url } : null,
      dir: this.root
    };
  }

  latest() {
    const pending = this.pendingCount();
    if (!this.last) return { ready: false, shareEnabled: this.shareEnabled, pending: 0 };
    return {
      ready: true, id: this.last.id, at: this.last.at, title: this.last.title,
      kind: this.last.kind, shared: this.last.shared, sharedAt: this.last.sharedAt,
      url: this.last.url, name: this.last.name, pendingShare: pending > 0, pending,
      shareEnabled: this.shareEnabled
    };
  }

  /**
   * 她低头看自己画的这张纸。
   *
   * 2026-11-21：以前她只有「听力」——机器替她认出来的标签（sight）、
   * 从像素里数出来的颜色与疏密（look）。用户截图里她说得最准的一句是
   * 「我这边没拿到图——我什么都不看见，只知道自个儿动了」。
   * 标签能让她说出「像是有只猫」，但对不上「我画的到底长什么样、丑不丑」。
   *
   * 现在这条通道把**图本身**交出去（base64，由桥接塞进她的视觉上下文），
   * 她真的看见纸。看一眼就在账本上记一次 seenAt —— 这不是限制，
   * 是让她知道自己「看过没看过」；她想再看，随时可以再看。
   *
   * 给的是哪一张：他点了名就给点名那张；没点名就先给还没给他看的那张
   * （手里攒着的最该处理的那张），都发过了才给最后一张。
   */
  looking(name = '', now = this.now()) {
    const wanted = asText(name);
    // 点名了就只认那一张：点了名却给回另一张，她看见的就不是她要看的那张，
    // 之后说「这张丑不丑」全是对着错的纸说的。
    const entry = wanted
      ? this.shelf.find((a) => a && (a.name === wanted || a.id === wanted))
      : (this.nextToSend(now) || this.last);
    if (!entry?.name) {
      return { ok: false, error: wanted ? `画册里没有「${wanted}」这一张` : '画板上还没有画' };
    }
    const file = path.join(this.root, entry.name);
    let buf = null;
    try { buf = fs.readFileSync(file); } catch { return { ok: false, error: '这张图在盘上找不到了' }; }
    if (!buf.length) return { ok: false, error: '这张图是空文件' };
    const mime = /\.jpe?g$/i.test(entry.name) ? 'image/jpeg' : 'image/png';
    // 「第一次睁眼看」要在写 seenAt 之前判断，否则永远都是「看过」。
    const firstLook = !entry.seenAt;
    entry.seenAt = now;
    this._saveIndex();
    const idx = this.shelf.findIndex((a) => a && a.id === entry.id);
    return {
      ok: true, id: entry.id, name: entry.name, mime,
      base64: buf.toString('base64'), bytes: buf.length,
      title: entry.title || '', kind: entry.kind || '',
      tags: Array.isArray(entry.tags) ? entry.tags : null,
      look: entry.look || null,
      shared: entry.shared === true,
      firstLook,
      // 她说出口的那句话：只讲这张纸此刻的真状态，不替她评价好不好看。
      line: this.lookLine(entry, { firstLook, index: idx, now })
    };
  }

  /** 她看着纸时能说的一句真话：哪张、画的是什么、发没发过、手里还有几张。 */
  lookLine(entry, options = {}) {
    if (!entry) return '';
    const title = asText(entry.title);
    const parts = Array.isArray(entry.parts) && entry.parts.length
      ? '（画面里有' + entry.parts.join('、') + '）' : '';
    const what = title ? '画的是' + title + parts : '这张我说不出画的是什么';
    const share = entry.shared === true
      ? '已经发给你了'
      : '还没发给你';
    const left = this.pendingCount(options.now);
    const pile = left > 1 ? `，手里一共 ${left} 张还没发` : '';
    // 「刚画好的」这句话只在真的刚画完时才说：两小时前那张也说「刚画好」，
    // 她下一句就会说「我刚画完」——时间线全是错的。
    const fresh = Number.isFinite(Number(options.now)) && Number.isFinite(Number(entry.at))
      && Number(options.now) - Number(entry.at) <= 10 * 60_000;
    const head = options.firstLook
      ? (fresh ? '这是我刚画好的那张，我亲眼看了' : '这是我画的那张，我亲眼看了')
      : (fresh ? '我又看了一遍刚画的那张' : '我又看了一遍那张');
    return head + '：' + what + '。这张' + share + pile + '。';
  }

  /**
   * 他刚才是不是在问我要画。只**告诉**她，不替她发 ——
   * 2026-11-21：以前这个信号直接调 requestShare()，等于他一句「画呢」，
   * 系统就替她按了发送，她那边完全没有「我决定给你看」这一步。
   */
  noteHisWant(text = '', now = this.now()) {
    this.hisWant = { at: now, text: String(text || '').slice(0, 40) };
    return true;
  }

  /** 他的「想看看」还要不要在她处境里念：一分钟内算「刚才」，过了就不念了。 */
  hisWantLine(now = this.now()) {
    const w = this.hisWant;
    if (!w || now - w.at > 60_000) return '';
    const n = this.pendingCount(now);
    if (!n) return '';
    return n > 1
      ? `他刚才在问我要画。我手里有 ${n} 张没发，要不要给他看、给哪张，我自己定。`
      : '他刚才在问我要画。我手里有一张没发，要不要给他看，我自己定。';
  }

  /**
   * 给房间快照看的「画板现在什么样」—— 只读，不改任何状态。
   *
   * unseen 是给桥接用的：这张她还没低头看过，那她下一次开口时
   * 就把图一起送进她的视觉上下文。看过一次就不再自动塞（她可以随时再看），
   * 否则每轮对话都带一张 130KB 的图，纯烧 token。
   *
   * 2026-11-21：unseen 原来还要求「10 分钟内画的」（fresh）。实测的后果是：
   * 她 13:01 画完，13:29 才想起要看，unseen 已经过期，工具只回一句文字转述，
   * 她在 QQ 里说「图本身没给我」。**没亲眼看过跟多久以前画的没有关系**——
   * 没看过就是没看过。只有真的看过（seenAt 落了盘）才不再自动塞。
   * fresh 单独留着给措辞用（「刚画好的那张」还是「那张」）。
   */
  viewState(now = this.now()) {
    const last = this.last;
    const pending = this.pendingCount(now);
    const fresh = Boolean(last && now - last.at <= this.conf.senseTtlMs);
    return {
      has: Boolean(last),
      name: last?.name || null,
      title: last?.title || null,
      kind: last?.kind || null,
      pending,
      shared: last?.shared === true,
      unseen: Boolean(last && !last.seenAt),
      fresh,
      lookedAt: last?.seenAt || null
    };
  }

  /** 画册里还没给他看过的那些（按画的先后排，先画的先发）。 */
  pendingList(now = this.now()) {
    const ttl = this.conf.share.pendingTtlMs;
    return this.shelf.filter((a) => a && !a.shared && now - a.at < ttl);
  }

  pendingCount(now = this.now()) {
    return this.pendingList(now).length;
  }

  /** 下一张要发的：先画先发 —— 她攒了一叠，一张张拿给你看。 */
  nextToSend(now = this.now()) {
    const list = this.pendingList(now);
    return list.length ? list[0] : null;
  }

  /** 只放行自己目录里的文件名，供 /api/artwork/file 用。 */
  filePath(name) {
    const base = path.basename(String(name || ''));
    if (!/^she-[\w-]+\.(png|jpg|jpeg|webp)$/i.test(base)) return null;
    const file = path.join(this.root, base);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
  }

  /** /api/room 上报驱动：进画板一会儿才起笔，离开画板算这一轮收笔。 */
  onRoom(state, now = this.now()) {
    // 页面只报「她现在在哪」，什么时候起笔画完由下面这个自己的钟决定。
    this.state = asText(state);
    this.roomAt = now;
    this.tick(now);
  }

  /**
   * 身体自己的钟。serve 每 500ms 调一次，不要求页面这一拍也上报。
   *
   * 为什么不能只挂在 /api/room 上：页面切到后台或被别的窗口遮住时，浏览器会把
   * setInterval 压到几十秒一次（Chrome 对不可见窗口还会整个冻结渲染）。实测 13:34:51
   * 落盘的那张图，到 13:36:41 都没放笔 —— 因为「落盘后再播 12 秒就收笔」这句只在页面
   * 上报时才被判断，页面不报，身体就一直停在「在画画」，她只能回「还是停在那一档」。
   * 现在改由服务端推进：页面只管演，画完照样按时收笔，命令在队列里等页面醒来再执行。
   */
  tick(now = this.now()) {
    const s = this.state;
    if (s === 'draw') {
      if (this.drawEnteredAt == null) {
        this.drawEnteredAt = now;
        this.phase = 'drawing';
        this.log('[出画] 她坐到画板前了，等她画一会儿');
      }
      if (this.enabled && this.phase === 'drawing' && !this.generating &&
          now - this.drawEnteredAt >= this.conf.minDrawMs && now - this.genAt > 1000) {
        this._generate(now);
      }
      // 图已经收在纸上：让循环动画再播够 finishAfterMs，然后通知身体放笔回床。
      // 只通知一次；推的是 idle 命令，引擎照旧「播满一轮才切」，不跳帧。
      if (this.phase === 'ready' && !this.finishNotified && this.last &&
          now - this.last.at >= this.conf.finishAfterMs) {
        this.finishNotified = true;
        this.finishedAt = now;
        this.onFinished(this.last, now);
      }
    } else if (this.drawEnteredAt != null) {
      this.drawEnteredAt = null;
      // 人自己离开画板了也算收笔：补一次通知，幂等（flow.finish 不在画时会返回 false）。
      if (this.phase === 'ready' && !this.finishNotified && this.last) {
        this.finishNotified = true;
        this.finishedAt = now;
        this.onFinished(this.last, now);
      }
      if (this.phase === 'drawing' && !this.generating) this.phase = this.last ? 'ready' : 'idle';
    }
  }

  /**
   * 显存回收。ComfyUI 一旦加载了 7G 的 SDXL，就一直占着不放；8G 卡上这会让她自己
   * 房间、抖音、游戏全都掉帧。画完闲置 idleFreeMs 之后让它把模型卸掉（POST /free），
   * 显存还给系统。下一轮画画再从磁盘读一遍，多等十几秒 —— 对「画了好久」这件事无伤。
   *
   * 只释放一次（同一轮画用 last.at 标记）；8188 没起是常态，失败一律静默。
   * 由 serve 的 500ms 心跳调用，不放在 tick 里，免得不相关的单测去碰网络。
   */
  releaseIdleComfy(now = this.now()) {
    const at = this.last?.at || 0;
    if (!this.conf.comfy.enabled || !at || this.generating) return false;
    // 正在起笔 / 正在出图的时候别动它。注意这里**不要求** phase === 'idle'：
    // 页面关掉后 state 会一直停在最后上报的 'draw'，phase 就卡在 'ready' 回不去，
    // 那样显存永远放不掉。只按「距上一张画过了多久」判断就够了。
    if (this.phase === 'drawing') return false;
    if (now - at < this.conf.comfy.idleFreeMs) return false;
    if (this.comfyFreedFor === at) return false;        // 这一轮已经放过了
    this.comfyFreedFor = at;
    const base = String(this.conf.comfy.endpoint).replace(/\/+$/, '');
    Promise.resolve()
      .then(() => this.io.postJson(base + '/free',
        { unload_models: true, free_memory: true }, { timeoutMs: 3000 }))
      .then(() => this.log('[出画] 闲置够久了，让画板把模型卸掉，显存还回去'))
      .catch(() => {});
    return true;
  }

  async _generate(now = this.now()) {
    this.generating = true;
    this.genAt = now;
    const id = `she-${now}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    const c = this.conf.comfy;
    try {
      fs.mkdirSync(this.root, { recursive: true });
      let buf = null;
      let kind = 'comfyui';
      let title = '';
      let parts = null;
      if (c.enabled) {
        // 每轮挑一个画题。她自己说过「下一张想画X」，就照她想的画 —— 那才是她控制；
        // 没开口才随机挑，并且避开最近三张，不再连着画同一个东西。
        const wished = this.wish && DOODLE_THEMES.find((t) => t.key === this.wish.key);
        const theme = wished || pickTheme(this.recentThemes, this.rng);
        const variant = Math.floor(Number(this.rng()) * 1000) % STYLE_VARIANTS.length;
        try {
          // 一次只画一张。拼贴/四格不靠事后识别（缩略图上判不准，容易冤枉月亮），
          // 靠 prompt 端治死：负面词 ban 掉 grid/collage，正面写死 single subject。
          buf = await this.comfyDrawImpl({
            ...c, size: this.conf.size, negative: themeNegative(theme),
            prompt: themePrompt(theme, variant),
            ...this.io
          });
          // 她读不到像素 —— 但纸上最表层的东西（颜色深浅、挤不挤、四周空不空）
          // 是真能数出来的。只把这些记进 look，绝不拿它认「画的是什么」。
          title = theme.title;
          parts = theme.parts.slice();
          this.look = imageSense(buf);
          this.themeKey = theme.key;
          this.recentThemes = [...this.recentThemes, theme.key].slice(-3);
          if (wished && this.wish) {
            const said = this.wish.from === 'her';
            this.journal('drawing',
              said ? `我照着自己想好的，画了${theme.title}` : `我画了${theme.title}`, now);
            this.wish = null;          // 兑现了，清掉
            this.wishDone = { key: theme.key, title: theme.title, at: now };
          }
        } catch (error) {
          this.lastError = 'ComfyUI：' + String(error?.message || error);
          this.log('[出画] ComfyUI 没接着，改用她自己那支铅笔：' + this.lastError);
          buf = null;
        }
      }
      if (!buf) {
        const doodle = this.drawDoodleImpl(now + Math.floor(Math.random() * 1e6), this.conf.size);
        buf = doodle.png;
        title = doodle.title;
        parts = Array.isArray(doodle.parts) ? doodle.parts.slice() : null;
        kind = 'local';
        this.look = imageSense(buf);
      }
      const ext = (buf[0] === 0xff && buf[1] === 0xd8) ? 'jpg'
        : (buf.subarray(0, 8).compare(PNG_SIG) === 0) ? 'png' : 'png';
      const name = `${id}.${ext}`;
      const file = path.join(this.root, name);
      fs.writeFileSync(file, buf);
      // 和上一张有多像：0 = 完全不一样。连着两张 0.9 以上，就是「一个模子刻出来的」，
      // 这种话不再靠他抱怨才知道，她自己能从纸上量出来。
      const likePrev = this.last?.look ? likeness(this.look, this.last.look) : null;
      this.last = {
        id, at: now, name, file, url: `/api/artwork/file?name=${encodeURIComponent(name)}`,
        kind, title, parts, bytes: buf.length, shared: false, sharedAt: null,
        look: this.look, likePrev
      };
      this.pendingShare = true;
      this.shelf.push(this.last);          // 收进画册，等她哪天想起来给你看
      if (this.shelf.length > 12) this.shelf = this.shelf.slice(-12);
      this._saveIndex();                   // 账本落盘：重启后这张还在手里
      this.shareRequest = false;     // 新一轮画：要发得她重新开口
      this.shareTries = 0;
      this.lastShareAt = 0;
      this.finishNotified = false;   // 新一轮画，收笔通知重新计
      this.phase = 'ready';
      this.lastError = null;
      this.journal('drawing', `我在画板上画了一张小图，画的是${title}（${kind === 'local' ? '自己拿笔涂的' : '本机出的图'}）`, now);
      this.log(`[出画] 落盘 ${name}（${kind}，${buf.length} 字节）：${title}`
        + (likePrev != null ? `，和上一张像 ${likePrev}` : ''));
      // 认画：从像素里只量得出颜色和疏密，说不出「纸上画的是什么」。
      // 交给本机 WD14 打一次标，回来再补一句；不 await —— 打标慢不该拖住收笔。
      this._tagArt(this.last, buf).catch(() => {});
    } catch (error) {
      // 绝不编造：出图失败就是纸还空着，不写「我画了什么」。
      this.lastError = String(error?.message || error);
      this.phase = 'idle';
      this.journal('drawing', '我在画板前坐了一会儿，纸还是空的', now);
      this.log('[出画] 失败，纸留空：' + this.lastError);
    } finally {
      this.generating = false;
    }
    return this.last;
  }

  /** 这一轮坐到画板之后，是不是真的已经落了一张图（别拿上一轮的旧画冒充）。 */
  roundHasArt(now = this.now()) {
    if (!this.last || now - this.last.at > this.conf.senseTtlMs) return false;
    if (this.drawEnteredAt != null && this.last.at < this.drawEnteredAt) return false;
    return true;
  }

  /**
   * 她站在画板前时，纸上到底有什么「看得见的」。
   *
   * 为什么单独一条：桥接的 she_room 工具只会把 /api/room 里那个 legacy 的 awareness
   * 一行字转给她。2026-11-14 18:08 她问「画纸上现在画的是什么」，收到的就是
   * 「在画板，在画画」六个字，只好回「看不到，我这边只给我一行字」。
   * 这里把纸面那几样能量出来的东西（颜色、疏密、留白、重心、边缘）压成一句话，
   * 由 serve 的 derivedRoom 换掉那一行 —— 她一问就有得答，而且说的都是真数出来的。
   * 只讲看得见的量，**不认内容**：「画里是只鲸鱼」得靠视觉模型，这里不做。
   */
  paperLine(state = this.state, now = this.now()) {
    if (asText(state) !== 'draw') return '';
    if (!this.last || !this.last.look) return '';
    if (now - this.last.at > this.conf.senseTtlMs) return '';
    // 这一轮刚起笔、图还没落下来：纸上还是空的，别拿上一轮那张冒充。
    if (this.drawEnteredAt != null && this.last.at < this.drawEnteredAt) {
      return '笔刚落到纸上，还没画完，纸面上暂时只有几道线。';
    }
    const look = lookText(this.last.look, { head: '纸上' });
    // 看图那条道这次通没通，跟在颜色后面 —— 认出来了就说画上像有什么，
    // 没认出来也照实说，别只给她留一句「颜色很浅」让她误以为纸上什么都没有。
    return look + sightLine(this.last, { head: '我看了看这张图' });
  }

  /**
   * 人不在画板、画板上却搁着一张画时的一句实话。
   *
   * 2026-11-22 她自己的原话：「我这边状态栏一直写着『人在床上看手机』，其实早画完了，
   * 这文字骗人」。两件事都是真的 —— 她确实回床拿起了手机，画也确实画好了 ——
   * 但状态行只说前一件，她把两边一对照就觉得被骗。
   * 这一句只补画板那边的实况：纸上有画、是多久前画的、发没发出去。
   * 不描述画面内容（那是 `paperLine` 在画板前才做的事）。
   */
  easelNote(state = this.state, now = this.now()) {
    if (asText(state) === 'draw') return '';        // 人在画板：纸面事实由 paperLine 讲，不重复
    const last = this.last;
    if (!last || !last.at) return '';
    const age = Math.max(0, Number(now) - Number(last.at));
    // 半天以前那张就不提了：她这会儿说的是别的事，硬塞一句「画板上还搁着」像翻旧账。
    if (age > 6 * 60 * 60_000) return '';
    const mins = Math.round(age / 60_000);
    const when = age < 90_000
      ? '刚画好'
      : (mins < 60 ? mins + ' 分钟前画的' : Math.round(mins / 60) + ' 小时前画的');
    // 只说「发没发出去」：cando 行另有一句「我手里攒着 N 张」，
    // 这里再写「还在你手上」会让她以为画板上一张、手里又一张，其实是同一张。
    const keep = last.shared ? '（已经发给他了）' : '（还没发出去）';
    // 「你2 分钟前」少个空格，读起来像错字；数字开头的时段前面补一个。
    const gap = /^\d/.test(when) ? ' ' : '';
    return '画板上还搁着你' + gap + when + '那张画' + keep;
  }

  /** 第一人称感知：只有真的有图才说，写明「画完了」、纸上画了什么、手里还攒着几张、他是不是在要。 */
  senses(now = this.now()) {
    const wish = this.wishLine(now);
    const want = this.hisWantLine(now);
    if (!this.last || now - this.last.at > this.conf.senseTtlMs) {
      // 手上没新画：她心里记着的那个画题仍然得说出来，否则下一轮又变回随机。
      const out = wish ? [wish] : [];
      if (want) out.push(want);
      return out;
    }
    const n = this.pendingCount(now);
    // 纸上的样子：颜色深浅、挤不挤、四周空不空。这几样是从像素里数出来的，
    // 说得出「这张比上一张空」，才不会他一句「跟贴邮票似的」她完全接不上。
    // 2026-11-14：这条以前只在「还没发出去」时才拼进去。那张 18:03 的画 18:05 发给他了，
    // 之后他问「你能看到你画的啥吗」，她手上只有一句「我已经把那张发给你了」，
    // 于是答「看不到」。发没发出去和看不看得见是两件事，现在一律带上。
    const look = lookText(this.last.look, { head: '纸上看着' })
      + sightLine(this.last, { head: '我又看了一眼图' });
    // 2026-11-21：把「听来的」和「亲眼看的」分开。
    // 上面那些标签是机器替她认的；她要是还没调 she_room 亲眼看过这张（seenAt 空），
    // 就该照实说一句 —— 否则她会把标签当成自己看见的，一被追问「丑不丑」就露馅。
    const notSeen = this.last.seenAt ? '' : this.conf.lines.notSeen;
    if (n === 0 && this.last.shared) {
      const only = this.conf.lines.shared + look + notSeen;
      const out = wish ? [only, wish] : [only];
      if (want) out.push(want);
      return out;
    }
    const parts = Array.isArray(this.last.parts) && this.last.parts.length
      ? '（画面里有' + this.last.parts.join('、') + '）'
      : '';
    const head = this.conf.lines.drew + this.last.title + parts + '。';
    const tail = this.last.shared ? this.conf.lines.shared : this.conf.lines.drewTail;
    // 攒了不止一张：她必须知道自己手里有几张 —— 否则她永远只说「我画了一张」，
    // 剩下那些没人提，也就一直发不出去。
    const pile = n > 1 ? this.conf.lines.pile.replace('{n}', String(n)) : '';
    // 一个模子：和上一张的疏密排布太像（他自己会看出来，她先看出来自嘲一句）。
    const same = this.last.likePrev != null && this.last.likePrev >= 0.93
      ? '这张和上一张的疏密排布太像了，几乎是一个模子。'
      : '';
    const line = head + tail + pile + look + notSeen + same;
    const out = wish ? [line, wish] : [line];
    if (want) out.push(want);
    return out;
  }

  /**
   * 她自己说的「下一张想画X」。记下来，下次真起笔时先照这个画。
   * from='her' 是 she_room 里她说的；from='him' 是他说的「画个精灵」，
   * 她不一定要听，所以分开记 —— 但不至于让她把话说完就忘。
   * 返回真的记下来了才 true，认不出画题就 false（不硬塞）。
   */
  setWish(text, now = this.now(), from = 'her') {
    const wish = artworkWish(text, from);
    if (!wish) return false;
    // 他已经有想看的，她后来说的才作数（她自己开口优先，别被他一句顶掉）。
    if (this.wish && this.wish.from === 'her' && from === 'him') return false;
    this.wish = { key: wish.key, title: wish.title, from, at: now, word: wish.word };
    this.log(`[出画] 记下下一张想画：${wish.title}（${from}）`);
    return true;
  }

  /** 处境里用的一句话：她心里存着哪个画题。 */
  wishLine(now = this.now()) {
    if (!this.wish) return '';
    if (now - this.wish.at > this.conf.senseTtlMs) return '';
    return this.wish.from === 'her'
      ? `我心里记着下一张要画${this.wish.title}。`
      : `他说想看我画${this.wish.title}，我想试试。`;
  }

  /**
   * 覆盖活动流那句「手上还画着呢……等画完了再去看」。
   * 图已经收在纸上了还一直念「没画完」，她当然会说「不知道有没有画完」。
   * 只在人还在画板前、且这一轮真出过图时接管；新一轮刚坐下没出图就交回 busy 句。
   */
  doneActivity(state, now = this.now()) {
    if (asText(state) !== 'draw' || !this.roundHasArt(now)) return '';
    return this.conf.lines.doneActivity;
  }

  /**
   * 坐到画板前、图还没出来的那一段（起笔 → 出图，常要十几秒到一分钟）。
   * 只说真话：人在画板前、笔在手、纸铺好了、正在画 —— 不描述纸上有什么。
   */
  easelLine(state = this.state, now = this.now()) {
    if (asText(state) !== 'draw' || this.drawEnteredAt == null) return '';
    if (this.roundHasArt(now)) return '';
    return this.conf.lines.easelBusy;
  }

  /**
   * 覆盖【你的房间】里的「（在画画）」。
   * 收笔之后身体还要把画板循环和回床那两段播完（十几秒），这期间页面继续报 draw。
   * 只改这一个短语，不催页面跳帧 —— 但读到的必须是真话：笔已经放下了。
   */
  doneDoing(state, now = this.now()) {
    if (asText(state) !== 'draw' || !this.finishNotified || !this.roundHasArt(now)) return '';
    return this.conf.lines.doneDoing;
  }

  /** 挂在【你现在能做的事】末尾：复用已白名单的 cando 行，桥接零改动。 */
  candoTail(state, model = this.model, now = this.now()) {
    const last = this.last;
    if (!last) return '';
    const n = this.pendingCount(now);
    // 人还坐在画板前：先告诉她画完了。发不发是下一步的事 —— 手还占着。
    // 「她能亲眼看见这张纸」这一句不放在这儿 —— cando 行有 500 字硬上限，
    // 加了就顶掉别的能力。它写在 senses 的 notSeen 里（「低头看一眼就真能看见」），
    // 她读完那句自然知道该低头看。
    if (asText(state) === 'draw' && this.drawEnteredAt != null) {
      return this.roundHasArt(now) ? this.conf.lines.doneAtEasel : '';
    }
    if (!n) return '';
    // 2026-11-21：这句以前写的是「我拿手机跟你说句话，图就跟着一起发出去」——
    // 那是把「她说别的话」当成了发画的开关，等于系统替她按发送。
    // 现在只说「你手里有画、想发就开口」，发不发是她自己的决定。
    if (deviceStatus(state, model).canSend) return this.conf.lines.atDevice.replace('{n}', String(n));
    return (n > 1 ? this.conf.lines.pendingMany : this.conf.lines.pending).replace('{n}', String(n));
  }

  /**
   * 刚画完还没歇够：返回还要等多少毫秒（0 = 可以再画）。
   * 用「上一张落盘的时刻」算，不从收笔算 —— 落盘更早，宁可多歇几秒。
   * 正在画的这一轮不拦（cooldown 只挡「新起一张」）。
   */
  cooldownLeft(now = this.now()) {
    // 出图 ≠ 收笔。用**收笔**那一刻起算，才是「刚画完先歇会儿」的本意。
    const at = Math.max(this.last?.at || 0, this.finishedAt || 0);
    if (!at) return 0;
    if (this.generating || this.phase === 'drawing') return 0;
    const left = this.conf.cooldownMs - (now - at);
    return left > 0 ? Math.round(left) : 0;
  }

  /** 发画的闸门：画好了、还没发、她**自己开口**了、意识在线、开关开着。 */
  shouldShare(state, linked = true, now = this.now(), options = {}) {
    const next = this.nextToSend(now);
    if (!this.enabled || !this.shareEnabled || !next?.file || !linked) return false;
    // 同一张正在发的路上：不再发第二遍。桥接的 sendChain 里图片要排队（还要 sleep 0.8–2s），
    // 回执晚到十几秒很正常，这段时间 nextToSend() 仍然会把它挑出来。
    if (this.sending && now - this.sending.at < this.conf.share.inFlightMs) return false;
    // 2026-11-21：**只有她开口，图才发。**
    // 以前这里还有一条 auto —— 她拿手机跟人说句话，图就跟着飞出去。用户截图里
    // 她自己的原话是「画板前动完它自己就把图发出去了」「我这边根本没按过发送」。
    // 那不是她发的，是系统拿她的「正在说话」当成了「要发画」的证据。
    // 现在没有第二条路了：她自己说要发（shareRequest），才发。
    if (!this.shareRequest) return false;
    // 位置这一关：她人站在手机/电脑前，当然能发；
    // 她**正在通过设备说话**（桥接刚收到她一条消息）也是同一件事的证据 ——
    // 能开口就说明她在设备前，不必再让她先走一趟。这就是「想发就发」。
    const speaking = options.speakingAtDevice === true;
    if (!speaking && !deviceStatus(state, this.model).canSend) return false;
    if (this.generating) return false;
    if (this.shareTries >= this.conf.share.maxRetries) return false;
    if (this.lastShareAt && now - this.lastShareAt < this.conf.share.retryMs) return false;
    return true;
  }

  /** 开始发这一张：先上锁，回执回来再放。 */
  markSending(entry = null, now = this.now()) {
    const target = entry || this.nextToSend(now);
    if (!target) return false;
    this.sending = { name: target.name, id: target.id, at: now };
    return true;
  }

  clearSending() {
    this.sending = null;
  }

  /** 她说要把画发出去。等身体到了设备前（或她本来就站在那儿）才真发。 */
  requestShare(reason = 'said') {
    if (!this.nextToSend()?.file) return false;
    this.shareRequest = true;
    // 为什么发：'said' = 她自己开口说要发；记下来只是给她自己一个交代，
    // 不参与闸门（闸门只认 shareRequest 本身）。
    this.shareWhy = asText(reason) || 'said';
    this.log('[发画] 她决定把画发出去' + (this.pendingCount() > 1 ? `（手里还有 ${this.pendingCount()} 张）` : ''));
    return true;
  }

  /**
   * entry 缺省时按「先画先发」取下一张 —— 不再只是「最后那一张」。
   * uncertain=true：请求超时了，桥接那头很可能已经发出去了（它只是回得慢）。
   * 这种就按「发过了」记账，绝不再重试同一张 —— 宁可少发一次，也不要同一张连发三遍。
   */
  markShared(now = this.now(), entry = null, options = {}) {
    const target = entry || this.nextToSend(now);
    if (!target) return false;
    target.shared = true;
    target.sharedAt = now;
    if (options.uncertain === true) target.uncertain = true;
    this.sending = null;
    const left = this.pendingCount(now);
    this.pendingShare = left > 0;
    // 手里还有没发完的，就接着发；发完了才把「她想发」这个意愿收掉。
    this.shareRequest = left > 0;
    this.phase = 'shared';
    this._saveIndex();     // 发过了就记账，重启后不会又把这批重发一遍
    if (options.uncertain === true) {
      // 没拿到桥接回执，就不写「我发给你了」这句第一人称经历 —— 她不该替他确认收没收到。
      this.log(`[发画] 回执超时，按「已发出」记账（不再重发）：${target.name}` + (left ? `，手里还剩 ${left} 张` : ''));
    } else {
      this.journal('artwork', `我把刚画好的小图（${target.title}）发给你了`, now);
      this.log(`[发画] 已发出：${target.name}` + (left ? `，手里还剩 ${left} 张` : ''));
    }
    return true;
  }

  /**
   * 请求发出去了，但没等到回执 —— **不算「已发出」**，只记一笔「可能到了」。
   *
   * 2026-11-21（用户截图里她自己的原话）：
   *   「刚试了下发送，演出页说发出去了，可 QQ 这边我没看见那条，你那边收到图没」
   *   「头一次说发出去的那张，你还是没接着」
   * 旧写法是：超时直接 markShared(uncertain) —— 理由是「宁可少发一次，也别连发三遍」。
   * 代价是她替人确认了「收到」，而图根本没到；而且这张从此从待发队列里消失，
   * 她再按一次只会得到「手里没有还没发出去的画」。
   *
   * 现在：不置 shared，只置 uncertain + tries，画留在队列里（她随时能再按一次重发，
   * 或由上面核实到真到了再补成 shared）。lastShareAt 一起更新，防止一秒内连推。
   */
  markUncertain(now = this.now(), entry = null) {
    const target = entry || this.nextToSend(now);
    if (!target) return false;
    target.uncertain = true;
    target.sharedAt = now;
    target.tries = Number(target.tries || 0) + 1;
    this.sending = null;
    this.lastShareAt = now;
    // 把「她想发」这个意愿收掉：没核实到就别让页面心跳替她自动重发
    // （万一其实到了就是一张连发两遍）。她要发，得自己再按一次。
    this.shareRequest = false;
    this.pendingShare = this.pendingCount(now) > 0;
    this._saveIndex();
    this.log(`[发画] 没等到回执，先不当成已发出：${target.name}（第 ${target.tries} 次）`);
    return true;
  }

  /** 后来核实到那张确实到了他手机上：补记成已发出，不再重发。 */
  markLanded(now = this.now(), entry = null) {
    const target = entry || this.nextToSend(now);
    if (!target) return false;
    target.shared = true;
    target.sharedAt = now;
    delete target.uncertain;
    this.sending = null;
    const left = this.pendingCount(now);
    this.pendingShare = left > 0;
    this.shareRequest = left > 0;
    this.phase = 'shared';
    this._saveIndex();
    this.journal('artwork', `我把刚画好的小图（${target.title}）发给你了`, now);
    this.log(`[发画] 核实到了：${target.name} 确实发出去了` + (left ? `，手里还剩 ${left} 张` : ''));
    return true;
  }

  noteShareFailure(error, now = this.now()) {
    this.shareTries += 1;
    this.lastShareAt = now;
    this.lastError = String(error?.message || error);
    this.log(`[发画] 第 ${this.shareTries} 次没发出去：${this.lastError}`);
  }

  setShareEnabled(value) {
    this.shareEnabled = Boolean(value);
    return this.shareEnabled;
  }
}
