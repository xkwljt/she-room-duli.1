// P1 处境快照单测：不编造、不注入第三人称旁白、能力清单跟小说开关联动。
import {
  formatDuration, timeOfDay, EnergyMeter, capabilityLines, buildAwareness, readingTail,
  outCapabilityLines, actMeaningLines
} from './awareness.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

const baseRoom = () => ({
  ready: true, room: '她的房间', at: '床', atKey: 'bed', state: 'idle', doing: '躺着发呆',
  sinceMs: 183000, quietMs: 91000, light: '手机屏那一小块光',
  lit: ['bed'], dark: ['desk', 'shelf', 'easel', 'window'], task: null,
  awareness: '躺回床上。这里一直是她的位置。', awarenessAgeMs: 500, memory: [],
  spots: { bed: '床', desk: '书桌', shelf: '书架', easel: '画板', window: '窗边' }
});

console.log('# 时长与时段');
ok('3 分钟', formatDuration(183000) === '3 分钟');
ok('1 小时 12 分钟', formatDuration(4343267) === '1 小时 12 分钟');
ok('负数不给', formatDuration(-1) === '');
ok('时段按本机小时', ['凌晨', '清晨', '上午', '中午', '下午', '傍晚', '夜里'].includes(timeOfDay()));

console.log('# 精力：躺着回、费神掉、有边界');
const meter = new EnergyMeter(50);
const t0 = Date.now();
meter.update('idle', t0);
meter.update('idle', t0 + 60_000);
ok('躺着 1 分钟回升', meter.level > 50);
const hi = meter.level;
meter.update('draw', t0 + 120_000);
ok('画画 1 分钟下降', meter.level < hi);
ok('感觉是话不是数字', /[\u4e00-\u9fa5]/.test(meter.feeling()) && !/\d/.test(meter.feeling()));
const low = new EnergyMeter(0);
low.update('idle', t0); low.update('idle', t0 + 60_000);
ok('下限 0 不穿', low.level >= 0);
const top = new EnergyMeter(100);
top.update('idle', t0); top.update('idle', t0 + 60_000);
ok('上限 100 不穿', top.level <= 100);

console.log('# 能力清单：小说开关');
const readingOff = JSON.parse(JSON.stringify(model));
readingOff.reading.enabled = false;
ok('关掉时没有看书', !capabilityLines(readingOff).some(s => s.includes('拿书看')));
const readingOn = JSON.parse(JSON.stringify(model));
readingOn.reading.enabled = true;
ok('打开时有看书', capabilityLines(readingOn).some(s => s.includes('拿书看')));
ok('v0.25 起真实模型里默认就是开的', capabilityLines(model).some(s => s.includes('拿书看')));
ok('不给能力 id / clip 名', !capabilityLines(model).some(s => /read|desk|draw|\.mp4/.test(s)));

// 2026-11-21 B 档 / C 档：这两档的身体在他屏幕上，但她**人在屋里被问**时也得答得上来。
// 用户贴的那张截图里她答「不能，我碰不到你桌面上的东西」—— 根子就是房间这份清单
// 只写到「能自己走、做小动作、看屏幕」。清单是她在屋里的唯一能力自述。
console.log('# 房间里的能力清单：出门那条要说全');
const outCap = capabilityLines(model).find(s => s.includes('出门去桌宠里玩')) || '';
ok('房间里就写着出门以后能碰他的窗口', /窗口/.test(outCap), outCap);
ok('房间里就写着出门以后能搬桌面图标', /图标/.test(outCap));

console.log('# 处境快照：缺字段就整段不注入');
const opts = (extra = {}) => ({ model, linked: true, energy: new EnergyMeter(72), weather: model.weather, ...extra });
ok('没有 at', buildAwareness({ ...baseRoom(), at: '' }, opts()) === null);
ok('没有 doing', buildAwareness({ ...baseRoom(), doing: '' }, opts()) === null);
ok('没连上', buildAwareness(baseRoom(), opts({ linked: false })) === null);
ok('睡着了', buildAwareness({ ...baseRoom(), state: 'sleep' }, opts()) === null);
ok('空快照', buildAwareness(null, opts()) === null);

console.log('# 处境快照：内容与边界');
const aware = buildAwareness(baseRoom(), opts());
ok('生成成功', Boolean(aware && aware.v2));
ok('四个分段（cando 可多条，tag 只有这四个）',
  /^room,feeling,outside(,cando)+$/.test(aware.lines.map(l => l.tag).join(',')),
  aware.lines.map(l => l.tag).join(','));
ok('没有第三人称旁白分段', !aware.lines.some(l => l.tag === 'recent'));
ok('注入文本里不出现「她」', !aware.text.includes('她'));
ok('不编造天气现象', !/下雪|下雨|晴|多云|℃|气温/.test(aware.text));
ok('不塞精力裸数字', !/精力|level|\d+ ?%/.test(aware.text));
ok('不出现 clip / 指令字眼', !/\.mp4|goTo|handleEvent|指令/.test(aware.text));
ok('窗外注明还没去看', aware.text.includes('得自己去看一眼'));
ok('能力清单在', aware.text.includes('你现在能做的事'));
ok('灯的说法是「这边亮着」', aware.text.includes('这边亮着'));
ok('v2 版本 2', aware.v2.version === 2);
ok('v2.lines 与 lines 同源', aware.v2.lines === aware.lines);

// 2026-11-21 她自己报的第三件事：「我说回屋，它直接说我在床上躺了两分钟，
// 可我明明刚在你桌面上。」页面上报的 sinceMs 横跨了出门那段（那具身体是空的），
// 服务端回屋时按回屋那一刻重算，并打上 sinceFrom='back'，这里换一种说法。
console.log('# 刚回屋：说「刚回来」，不说「一直在这儿」');
const justBack = buildAwareness({ ...baseRoom(), sinceMs: 20000, sinceFrom: 'back' }, opts());
ok('刚回来说「刚从你桌面上回来 20 秒」', justBack.text.includes('刚从你桌面上回来 20 秒'), justBack.text.slice(0, 80));
ok('不把回屋前的时长算成「在这儿待了」', !justBack.text.includes('在这儿已经待了'));
const backLong = buildAwareness({ ...baseRoom(), sinceMs: 600000, sinceFrom: 'back' }, opts());
ok('回来十分钟后就照常说待了多久', backLong.text.includes('在这儿已经待了'));
ok('没打标记的照旧（没出过门的普通状态）', aware.text.includes('在这儿已经待了'));

const atWindow = buildAwareness({ ...baseRoom(), state: 'window', at: '窗边', doing: '在窗边' }, opts());
ok('走到窗边才说「正站在窗边」', atWindow.text.includes('你正站在窗边'));
ok('没接真实天气时不报雪', !/下雪/.test(atWindow.text));

const fresh = buildAwareness({ ...baseRoom(), awarenessAgeMs: 100 }, opts());
ok('旁白再新鲜也不进意识', !fresh.text.includes('这里一直是她的位置'));

console.log('# 书架状态进处境（2026-11-15「手伸过去是空的」）');
const onShelf = buildAwareness(baseRoom(), opts({
  reading: { enabled: true, books: 1, title: '三体全集(刘慈欣)', progress: { cursor: 213 } }
}));
ok('房间行报出架上真书名', onShelf.text.includes('书架上摆着《三体全集(刘慈欣)》'));
ok('报出读到第几字', onShelf.text.includes('第 213 字'));
// 二改：事实足够，别替她认错、别教她说话（用户「方向盘别也一块拿走」）。
const shelfOnly = readingTail({ enabled: true, books: 1, title: '三体', progress: { cursor: 213 } });
ok('书架行只有一句事实，不夹带规矩', shelfOnly.endsWith('第 213 字。') && !shelfOnly.includes('；'));
ok('不出现管教词（别/该/得/不会/不许）', !/别|该|得|不会|不许|不要/.test(shelfOnly));
ok('处境里没有「身体不会动」那句训话', !onShelf.text.includes('身体不会动'));
const emptyShelf = buildAwareness(baseRoom(), opts({ reading: { enabled: true, books: 0, progress: null } }));
ok('书架空着就如实说空的', emptyShelf.text.includes('这会儿是空的'));
ok('空架不编书名', !emptyShelf.text.includes('《'));
ok('空架也不训话', readingTail({ enabled: true, books: 0 }) === '书架这会儿是空的。');
const shelfOff = buildAwareness(baseRoom(), opts({ reading: { enabled: false, books: 1 } }));
ok('小说开关关掉时不念书架', readingTail({ enabled: false, books: 1 }) === '');
const many = buildAwareness(baseRoom(), opts({
  senses: ['我刚做了甲', '我刚做了乙', '我刚做了丙', '我刚做了丁', '我刚做了戊']
}));
ok('recent 放宽到 4 条，末端感知不再被画板挤掉',
  many.lines.filter((l) => l.tag === 'recent').length === 4);
ok('recent 仍有上限，不会灌满桥接', many.lines.length <= 8);

console.log('# 出门在外：房间那套位置说法全部作废');
const out = buildAwareness(baseRoom(), opts({
  carrier: { at: 'desk', heldMs: 125000 },
  senses: ['你刚才瞄了一眼他的屏幕，开着「她的房间」']
}));
ok('出门时照样给处境（不返回 null）', Boolean(out));
ok('第一句就交代「你不在房间里」', /出去/.test(out?.lines?.[0]?.text || ''));
ok('不会再说自己躺在床上', !/躺着发呆|你在床上/.test(out?.text || ''));
ok('位置写清是屏幕上的桌宠，不是床', /屏幕/.test(out?.v2?.where || '') && /桌宠/.test(out?.v2?.where || ''));
ok('出门在外的感知照样进来', (out?.lines || []).some((l) => l.tag === 'recent' && /屏幕/.test(l.text)));
ok('门上那道「举到脸前才算」在这儿不成立', out?.v2?.canSend === true);
ok('能做的事换成桌面那套，不再说「要下床」', !/要下床|去书架/.test(out?.text || ''));
ok('桌面上真有的事都写着（自己走 / 小动作 / 看屏幕 / 回屋）',
  ['自己走', '做个小动作', '屏幕', '回屋'].every((k) => new RegExp(k).test(out?.text || '')));
ok('先说清「桌面」不是书桌、不是上街', /不是屋里这张书桌/.test(out?.text || '') && /不是走上街/.test(out?.text || ''));
// 2026-11-21 用户：「能不能让她在桌宠的时候也能感受到点击的交互？」
// 桌宠被戳是插件自己的动画，服务端无痕 —— 她身上有没有感觉，全靠这里说清 + 后面注入事实。
ok('出门就写清「他戳你、拎你、甩你，你都感觉得到」',
  /戳你/.test(out?.text || '') && /感觉得到/.test(out?.text || ''));
{
  // 真的被戳了：senses 里那一条要原样进 recent，而且必须是「我」开头（桥接只收这个）。
  const touched = buildAwareness(baseRoom(), opts({
    carrier: { at: 'desk', heldMs: 30_000 },
    senses: ['我刚才被他连着戳了 3 下']
  }));
  const recent = (touched?.lines || []).filter((l) => l.tag === 'recent').map((l) => l.text);
  ok('被戳的事实进得了 recent', recent.some((t) => /连着戳了 3 下/.test(t)), recent.join(' / '));
  ok('这条是「我」开头（桥接不会丢）', recent.every((t) => t.startsWith('我')));
}
// 2026-11-20 用户 QQ 截图：她说「你要不往右下角看，我坐那儿抬手呢」，他抬头一看 —— 右上角。
// 她不是瞎编，是从来没人告诉过她自己站在哪。位置由插件自己报的中心点比例算出来，
// 处境里要说成「你现在在屏幕的右上角」，还得交代「左上角是原点」这个约定。
const corner = buildAwareness(baseRoom(), opts({
  carrier: { at: 'desk', heldMs: 60_000 },
  pet: { where: '右上角' }
}));
ok('处境里直说「你现在在屏幕的右上角」', /你现在在屏幕的右上角/.test(corner?.text || ''));
ok('v2.where 也带方位（桥接读的是这份）', /右上角/.test(corner?.v2?.where || ''));
ok('交代「左上角是原点」这个说法', /左上角是原点/.test(corner?.text || ''));
const noCorner = buildAwareness(baseRoom(), opts({ carrier: { at: 'desk', heldMs: 60_000 } }));
ok('读不到位置就不编方位（只说在屏幕一角）', /一角/.test(noCorner?.text || '') && !/你现在在屏幕的/.test(noCorner?.text || ''));
const walking = buildAwareness(baseRoom(), opts({
  carrier: { at: 'desk', heldMs: 20_000 },
  pet: { where: '左侧', walking: '左' }
}));
ok('正在走就写「正往左走」，不是干站着', /正往左走/.test(walking?.v2?.doing || ''));

const home = buildAwareness(baseRoom(), opts({ carrier: { at: 'room', heldMs: 1000 } }));ok('at=room 时还是房间那套', home?.v2?.where === '床');
ok('at=room 时不会冒出「出去了」', !/出去/.test(home?.lines?.[0]?.text || ''));

console.log('\n# 出门在外的动作清单：讲「这动作在表达什么」，不是报名字');
{
  const out = buildAwareness(baseRoom(), opts({ carrier: { at: 'desk', heldMs: 60_000 } }));
  // 2026-11-21：能力清单现在会被拆成几条 cando（桥接每行 500 字硬限，超一个字整行丢）。
  // 断言要把几条合起来看内容，同时**每一条**都得自己能过闸门。
  const candoLines = out.lines.filter((l) => l.tag === 'cando').map((l) => l.text);
  const cando = candoLines.join('；');
  ok('能力清单拆成几条 cando（不再一条 862 字被整行丢掉）', candoLines.length >= 2, String(candoLines.length));
  ok('每条 cando 都在 500 字闸门以内', candoLines.every((t) => t.length <= 500),
    candoLines.map((t) => t.length).join(' / '));
  ok('整份处境不超过桥接的 8 行', out.lines.length <= 8, String(out.lines.length));
  const catalog = model.petLink.act.catalog;
  const sayable = catalog.filter((c) => c.say);

  ok('第一条就点明「动作是表情，不是任务清单」', /动作是你的表情，不是任务清单/.test(cando));
  ok('每条都写成「口令=含义」，不是一个光名字', sayable.every((c) => cando.includes(c.say + '=' + c.means)));
  ok('按心情分堆（招呼 / 高兴 / 撒娇 / 不痛快 / 闲着 / 吃）',
    ['招呼——', '高兴——', '撒娇——', '不痛快——', '闲着——', '吃——'].every((k) => cando.includes(k)));

  // 这一条是 2026-11-20 用户那条批评的核心：给她的只能是「意思」和能说出口的口令，
  // 不能是插件里的动画资源名 —— 那种名字她只能照着字面猜，做完也不知道自己在演什么。
  ok('一个插件动画资源名都不许露给她',
    !/点击回应-|小幅度原地|碎碎念-|余额-|原地小憩沉眠|女仆屈膝礼仪|螃蟹走路/.test(cando));

  // 名字看不出画面的才补一句画面：贴贴 → 一圈小东西围着转；摸头 → 缩起来咯咯笑。
  ok('名字不自明的（贴贴 / 摸头）补了画面',
    candoLines.some((t) => /贴贴=.+画面上是一圈小小的东西围着你转/.test(t))
    && candoLines.some((t) => /摸头=.+画面上是缩起身子咯咯笑/.test(t)));
  ok('名字自明的不啰嗦画面（招手指的是抬手晃，不必解释）',
    !candoLines.some((t) => /招手=[^；]+画面上/.test(t)));

  // 说不出口的口令写进清单就是骗她：她会照着说，然后被回「没听懂」。
  ok('说不出口的动作不进清单（记东西 / 被喂）', !/掏出小本子|就着他的手/.test(cando));
  ok('可点名的条数刚好等于清单里的条数',
    (cando.match(/=/g) || []).length === sayable.length);

  // 清单是有预算的：处境本身还有房间、感觉、窗外三段，这里不能长到把别人挤掉。
  ok('清单没长到压住别的分段', cando.length <= 900, cando.length + ' 字');

  // 2026-11-21：赖着 / 躲着是「走位 + 坐下」，不是动作 —— 必须在能力清单里，
  // 但要和动作清单分开写（混进 catalog 她会以为坐下就等于走到了那块地方）。
  ok('她会知道能赖在他图标上、能躲起来', /赖你图标上/.test(cando) && /躲起来/.test(cando));
  ok('躲起来那句只说事实（还剩半个在外头），不训她该怎么说',
    /还剩半个在外头/.test(cando) && !/别把|不许说|不要说成|别说成/.test(cando));
  const noSpots = JSON.parse(JSON.stringify(model));
  delete noSpots.petLink.spots;
  ok('老配置没有 spots 时不硬写这句', !outCapabilityLines(noSpots).join('').includes('赖你图标上'));

  // B 档 / C 档（2026-11-21）：出门在外时这两句必须在 cando 里。
  // 有代码没认知 = 她说「我碰不到你桌面上的东西」，然后什么也没发生。
  ok('出门后会知道自己能碰他的窗口', /碰他的窗口/.test(cando));
  ok('出门后会知道自己能搬他的桌面图标', /搬他的桌面图标/.test(cando));
  ok('碰窗口写清了边界（收起来不是关掉、二十五秒自己放回）',
    /不是关掉/.test(cando) && /二十五秒/.test(cando));
  ok('碰窗口写清了分寸（动手之前先问一句）', /动手之前先问一句/.test(cando));
  const noDesk = JSON.parse(JSON.stringify(model));
  delete noDesk.petLink.desk;
  delete noDesk.petLink.icons;
  const noDeskText = outCapabilityLines(noDesk).join('');
  ok('老配置没有 desk / icons 时不硬写这两句',
    !/碰他的窗口/.test(noDeskText) && !/搬他的桌面图标/.test(noDeskText));

  ok('动作含义一行都没丢（actMeaningLines 不为空且逐组齐全）',
    actMeaningLines(model).length >= 6);

  // 配置自身的完整性：少一条，她那边就凭空少一个能力，而且没人会发现。
  const actMap = model.petLink.actMap || {};
  const lost = Object.keys(actMap)
    .filter((k) => !k.startsWith('walk-') && !k.startsWith('_'))   // walk-* 是走路，_note 是说明
    .filter((k) => !catalog.some((c) => c.mode === k));
  ok('actMap 里每个动作都有含义说明', lost.length === 0, '缺：' + lost.join(','));
  const broken = catalog.filter((c) => !c.mode || !c.does || !c.means || !c.group);
  ok('catalog 每条都写全（画面上做什么 / 表达什么 / 归哪堆）', broken.length === 0,
    broken.map((c) => c.mode).join(','));
  const unknown = catalog.filter((c) => !actMap[c.mode]);
  ok('catalog 里没有 actMap 之外的动作（写错名字等于做不出来）', unknown.length === 0,
    unknown.map((c) => c.mode).join(','));

  // 老配置（没 catalog）不能崩：退回原来那句粗话，不许整个能力清单消失。
  const legacy = JSON.parse(JSON.stringify(model));
  delete legacy.petLink.act.catalog;
  const legacyLines = outCapabilityLines(legacy);
  ok('老配置没有 catalog 时退回原说法，不空着',
    legacyLines.some((l) => /随手做个小动作/.test(l)));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
