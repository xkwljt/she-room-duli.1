// 「我出门了 / 我回屋了」—— 她这一句话是不是在换身体。
//
// 为什么单独一层：房间那套 intent.mjs 的词表全是「去哪儿」（书桌、书架、窗边、画板），
// 而出门不是去哪儿 —— 是**换一具身体**：房间这具空掉，意识挪到他屏幕上那只桌宠里。
// 混进 capabilities 里用别名打分，会被「电脑」「书桌」这些短词抢走；而且一旦认错，
// 她会从床上起身走到书桌前，以为那就是「出门」（2026-11-19 用户截图里正是这样：
// 「桌面就桌面，我还以为出门是上街呢」「刚从床上挪到电脑前坐下」）。
//
// 所以这里只做一件事：认出「出门 / 回屋」两句话。方向不对、或者本来就在那儿，
// 返回 null，交给原来的落地路径 —— 不在这里替她决定别的动作。
//
// 纯函数，零 IO，可单测。

const norm = (s) => String(s ?? '')
  .toLowerCase()
  .replace(/[\s，。！？、,.!?~～"'“”‘’()（）:：;；/\\|\n\r]+/g, '')
  .trim();

/** 出门：他屏幕上的桌宠（不是屋里的书桌，也不是上街）。 */
const OUT_WORDS = [
  '出门', '出去了', '出去一下', '出去玩玩', '出去溜达', '出去转',
  '去桌面', '到桌面', '去桌面上', '到桌面上', '桌面上玩', '桌面玩', '去桌面玩',
  '桌宠', '变成桌宠', '钻进屏幕', '钻到屏幕', '到屏幕上', '去屏幕上', '你屏幕上',
  '屏幕里', '钻进你屏幕', '到你那边', '去你那边', '出来玩', '来你屏幕上',
  '到你电脑上', '去你电脑上'
];

/** 回屋：从桌面上回到房间那具身体里。 */
const HOME_WORDS = [
  '回房间', '回屋', '回房', '回去', '回来', '回房间去', '回到房间', '进屋',
  '回床', '回床上', '回屋里', '回小屋'
];

function hit(flat, words) {
  for (const w of words) if (flat.includes(w)) return w;
  return '';
}

/**
 * @param {string|object} text 她说的话（或 {want} 结构化意图）
 * @param {object} [ctx] { at: 'room'|'desk' } 她此刻在哪具身体里
 * @returns {null|{ to:'desk'|'room', settle:'idle'|'sleep', matched:string, why:string }}
 *   to      目标身体：desk=屏幕上的桌宠，room=房间
 *   settle  回屋时落成什么：sleep=躺回去睡，idle=坐回床上发呆
 *   matched 命中的那个词（日志 / 调试用）
 */
/**
 * 是问句还是决定？
 * 「桌面上玩啥，你指个地方我怕乱点」这句里既有「桌面上玩」也有「桌面上」，
 * 但她是在问，不是在决定 —— 照字面认就会把她在屋里原地送出门。
 * 认法：句子里有疑问词，又没有「我想 / 我要 / 我先 / 我去 / 我回」这种主语+意愿，
 * 就当问句放过（宁可这次不切，也别把她弹走）。
 */
const QUESTION = /啥|什么|怎么|哪|吗|呢|嘛|是不是/;
const DECIDED = /我想|我要|我先|我去|我回|我打算|那我/;

export function carrierIntent(text, ctx = {}) {
  const raw = typeof text === 'object' && text !== null
    ? (text.want ?? text.action ?? text.type ?? '')
    : text;
  const flat = norm(raw);
  if (!flat) return null;
  if (QUESTION.test(flat) && !DECIDED.test(flat)) return null;

  // 回屋优先：她说「回屋睡觉」时同时含「回」和「睡」，方向只能是回屋。
  const home = hit(flat, HOME_WORDS);
  if (home) {
    return {
      to: 'room',
      settle: /睡|困|歇下|躺下/.test(flat) ? 'sleep' : 'idle',
      matched: home,
      why: '她说要回屋里'
    };
  }
  const out = hit(flat, OUT_WORDS);
  if (out) {
    return { to: 'desk', settle: 'idle', matched: out, why: '她说要出门，到屏幕上那只桌宠里' };
  }
  return null;
}

/**
 * 这个方向还需要真的切吗？
 * 已经在目标身体里就不用切（避免「他说桌面」把她来回弹）。
 */
export function carrierTodo(intent, at = 'room') {
  if (!intent) return null;
  const now = at === 'desk' ? 'desk' : 'room';
  return intent.to === now ? null : intent;
}
