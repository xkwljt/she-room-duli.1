// 一次性整理：把「她说的」和「桌宠真演得出来的」对齐。
//
// 起因（2026-11-20 实机巡检）：逐条说 23 个口令，mode 全都进去了，但画面对不上 ——
//   cry  → 打瞌睡被惊醒      （她说「哭」，画面在打瞌睡）
//   shake→ 东张西望          （她说「摇头」，画面在左右张望）
//   nod  → 女仆屈膝礼仪      （跟 bow 同一条动画，说了等于没说）
//   blink→ 点击回应-害羞惊讶  （跟 shy 同一条动画）
//   heart→ 凭空生花          （她说「比心」，画面是撒花）
//   boba → 吃冰淇淋融化      （她说「喝奶茶」，画面在吃冰淇淋）
//
// 处理原则：**不改 actMap 挑动画**（dsh-pet 里就这些画面，挑不出别的），
// 改的是给她的口令与说明 —— 让她说的每个词，都是画面真在做的事。
// 同一段动画两条名字的（nod/blink）直接去掉，保留一个；画面另有更好的解释（cry/shake）就改含义。
import fs from 'node:fs';

const FILE = new URL('./model-v9.json', import.meta.url);
const model = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const act = model.petLink.act;
const before = act.catalog.length;

const drop = new Set(['nod', 'blink']);        // 与 bow / shy 共用同一段动画，没有独立画面
const patch = {
  // 画面是「凭空生花」，那就叫撒花 —— 别让她说一个插件里根本不存在的动作。
  heart: { say: '撒花', does: '凭空开出一片小花', means: '喜欢他、夸他、给他打气', group: '高兴' },
  // 画面是「原地开心蹦跳」，不是撒花；撒花这个名字已经还给 heart。
  cheer: { say: '蹦一蹦', does: '原地一蹦一蹦，开心得停不下来', means: '特别高兴，给他打气', group: '高兴' },
  // 画面是「打瞌睡被惊醒」：那是困，不是难过。难过留给她用嘴说。
  cry: { say: '打瞌睡', does: '头一点一点往下垂，猛地又醒过来', means: '困得撑不住了', group: '闲着' },
  // 画面是「东张西望」：那是好奇，不是否定。
  shake: { say: '看看四周', does: '脑袋转来转去，东看看西看看', means: '好奇、想找点什么', group: '闲着' },
  // 画面是「吃冰淇淋融化」，池子里没有奶茶。
  boba: { say: '吃冰淇淋', does: '捧着一盒冰淇淋，一勺一勺吃', means: '想吃点凉的甜的，偷个懒', group: '吃' },
  // 画面是「原地小憩沉眠」：坐下之后是会打盹的，说明补上。
  sit: { does: '坐下来，慢慢打起盹' },
  // nod 去掉以后，「应下了」这层意思并到屈膝礼上。
  bow: { means: '郑重地道谢、认真道歉，或者应下他的事' },
  // blink 去掉以后，俏皮那层并到害羞上。
  shy: { means: '被夸得不好意思、被看穿了，或者有点俏皮' },
};

act.catalog = act.catalog
  .filter((c) => !drop.has(c.mode))
  .map((c) => (patch[c.mode] ? { ...c, ...patch[c.mode] } : c))
  // 数组本身的顺序就是分组顺序（招呼→高兴→撒娇→不痛快→闲着→吃→被惊到），
  // order 只是把这层顺序记下来，别按旧 order 排（旧值不是按组走的）。
  .map((c, i) => ({ ...c, order: i + 1 }));

// 动作池里引用了被删掉的两个模式 → 换成同画面的那个，池子不空、不指空气。
const RENAME = { nod: 'bow', blink: 'shy' };
for (const [name, list] of Object.entries(act.pools || {})) {
  const next = [];
  for (const mode of list) {
    const to = RENAME[mode] || mode;
    if (!next.includes(to)) next.push(to);
  }
  act.pools[name] = next;
}

// actMap 也删掉这两个：没有说明的动作不该还挂着一张动画表（测试会拿它跟 catalog 对账）。
if (model.petLink.actMap) {
  delete model.petLink.actMap.nod;
  delete model.petLink.actMap.blink;
}

fs.writeFileSync(FILE, JSON.stringify(model, null, 2) + '\n', 'utf8');
console.log(`catalog ${before} → ${act.catalog.length}`);
console.log(act.catalog.map((c) => `${c.order}.${c.mode}=${c.say || '(不说)'}(${c.group})`).join('  '));
