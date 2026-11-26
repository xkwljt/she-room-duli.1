// 「走两步 / 招手」这句话翻成桌宠动作的测试。
// 全是纯函数断言，不联网、不碰桌宠。

import { petIntent } from './pet-intent.mjs';
import { loadClipIndex, matchClip } from './pet-clips.mjs';
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')); }
};

console.log('\n# 1. 走两步');
{
  const a = petIntent('我这就往左边挪两步');
  ok('往左挪两步 → walk left 2', a?.kind === 'walk' && a.direction === 'left' && a.steps === 2, JSON.stringify(a));
  const b = petIntent('往右走三步');
  ok('往右走三步 → walk right 3', b?.kind === 'walk' && b.direction === 'right' && b.steps === 3, JSON.stringify(b));
  const c = petIntent('向左移动 4 步');
  ok('阿拉伯数字也认', c?.kind === 'walk' && c.direction === 'left' && c.steps === 4, JSON.stringify(c));
  const d = petIntent('往左挪一点');
  ok('「一点」算一步', d?.kind === 'walk' && d.steps === 1, JSON.stringify(d));
  const e = petIntent('我往右走');
  ok('没说几步 → 默认两步', e?.kind === 'walk' && e.steps === 2, JSON.stringify(e));
}

console.log('\n# 2. 只有方位不算走');
{
  ok('「窗边在左边」不是走', petIntent('窗边在左边') === null, JSON.stringify(petIntent('窗边在左边')));
  ok('「右边那个图标是什么」不是走', petIntent('右边那个图标是什么') === null);
}

console.log('\n# 3. 动作');
{
  const a = petIntent('我给你招个手');
  ok('招手 → wave', a?.kind === 'act' && a.mode === 'wave', JSON.stringify(a));
  const b = petIntent('撒个花');
  ok('撒花 → heart（长词优先）', b?.kind === 'act' && b.mode === 'heart', JSON.stringify(b));
  const c = petIntent('坐下歇会儿');
  ok('坐下 → sit', c?.kind === 'act' && c.mode === 'sit', JSON.stringify(c));
  const d = petIntent('想吃冰淇淋');
  ok('吃冰淇淋 → boba', d?.kind === 'act' && d.mode === 'boba', JSON.stringify(d));
  // 2026-11-20：插件里没有「比心」「喝奶茶」这两段画面，口令随画面改掉了。
  // 旧词不认才是对的 —— 认了就等于让她说一句做不到的话。
  ok('「比个心」不再被当成动作（画面里没有比心）', petIntent('比个心')?.mode !== 'heart',
    JSON.stringify(petIntent('比个心')));
  ok('「喝奶茶」不再被当成动作（画面里没有奶茶）', petIntent('喝杯奶茶')?.mode !== 'boba',
    JSON.stringify(petIntent('喝杯奶茶')));
  const e = petIntent('蹦一下');
  ok('蹦 → jump', e?.kind === 'act' && e.mode === 'jump', JSON.stringify(e));
}

console.log('\n# 4. 否定句不照做');
{
  ok('「别招手了」→ null', petIntent('别招手了') === null, JSON.stringify(petIntent('别招手了')));
  ok('「不用比心」→ null', petIntent('不用比心') === null, JSON.stringify(petIntent('不用比心')));
}

console.log('\n# 5. 停下 / 看屏幕');
{
  const a = petIntent('先别动，站住');
  ok('别动 → stop', a?.kind === 'stop', JSON.stringify(a));
  const b = petIntent('我瞄一眼你的屏幕');
  ok('瞄一眼屏幕 → look', b?.kind === 'look', JSON.stringify(b));
}

console.log('\n# 6. 闲聊不误伤');
{
  for (const t of ['今天有点冷', '你刚才跑到哪儿去了', '我在你屏幕上呢', '这张图好看']) {
    ok('「' + t + '」→ null', petIntent(t) === null, JSON.stringify(petIntent(t)));
  }
}

console.log('\n# 7. 清单上写的口令，她自己说出来必须认得（否则等于没这个能力）');
{
  const model = JSON.parse(fs.readFileSync(new URL('./model-v9.json', import.meta.url), 'utf8'));
  const catalog = model?.petLink?.act?.catalog || [];
  const sayable = catalog.filter((c) => c.say);
  ok('清单里有可点名的动作', sayable.length >= 20, sayable.length + ' 条');
  const wrong = [];
  for (const item of sayable) {
    const r = petIntent(item.say);
    const got = r?.kind === 'act' ? r.mode : (r?.kind || null);
    if (got !== item.mode) wrong.push(item.say + '→' + got + '（应 ' + item.mode + '）');
  }
  ok('每个口令都解析回同一个动作', wrong.length === 0, wrong.join(' / '));

  // 她说整句也得认：「我想招招手」不该因为多了两个字就掉地上。
  const sentence = sayable.filter((c) => petIntent('我想' + c.say + '一下')?.mode !== c.mode);
  ok('套进句子里也认得出', sentence.length === 0, sentence.map((c) => c.say).join(','));

  // 说不出口的那两个（记东西 / 被喂）在清单里没有口令，就不能被随便一句话蹭出来。
  ok('没给口令的动作不被误认', catalog.filter((c) => !c.say).every((c) => petIntent(c.mode) === null));
}

console.log('\n# 8. 「走到最左边」不是两步，是走到底（2026-11-20）');
{
  // 用户原话：「它往左走，走到一些时候会卡住，不能一直往左边走。」
  // 她说的是「走到最左边」，旧解析把它当「两步」= 160px，走完就站住 —— 看着就是卡住。
  const toEdge = ['往左走到最左边', '一直往左走', '走到屏幕左边', '往右走到头', '往右贴边'];
  const bad = toEdge.filter((t) => petIntent(t)?.untilEdge !== true);
  ok(toEdge.length + ' 句「走到底」都认出 untilEdge', bad.length === 0, bad.join(' / '));
  ok('方向跟着走：往左 = left，往右 = right',
    petIntent('往左走到最左边')?.direction === 'left' && petIntent('往右走到头')?.direction === 'right');

  const few = ['往左走两步', '往右挪三步', '往左走一下'];
  const wrong = few.filter((t) => petIntent(t)?.untilEdge !== false);
  ok('说几步就只走几步（不擅自改成走到底）', wrong.length === 0, wrong.join(' / '));
  ok('「往左走两步」还是 2 步', petIntent('往左走两步')?.steps === 2);
}

console.log('\n# 9. 藏起来 / 赖着不走 / 擦屏幕（2026-11-21）');
{
  // 前两个不是「动作」是「行为」：要先走到落点，再坐下。所以单独两种 kind，
  // 不能混进 ACTIONS（混进去就会被当成原地演 10 秒，人一步没挪）。
  const hide = ['我躲起来', '藏好了', '你找不到我', '躲到边上去', '先藏一下'];
  const badHide = hide.filter((t) => petIntent(t)?.kind !== 'hide');
  ok(hide.length + ' 句「躲起来」都认成 hide', badHide.length === 0, badHide.join(' / '));

  const perch = ['我赖在你图标上', '坐你图标上不走', '这块我先占着', '骑你桌面上'];
  const badPerch = perch.filter((t) => petIntent(t)?.kind !== 'perch');
  ok(perch.length + ' 句「赖着不走」都认成 perch', badPerch.length === 0, badPerch.join(' / '));

  ok('「别躲了」不是躲，是让她出来', petIntent('别躲了')?.kind === 'stop', JSON.stringify(petIntent('别躲了')));
  ok('「别赖在那儿」同理', petIntent('别赖在那儿')?.kind === 'stop', JSON.stringify(petIntent('别赖在那儿')));

  const wipe = petIntent('我给你擦擦屏幕');
  ok('擦屏幕 → wipe（插件里真有这条擦桌子的素材）', wipe?.kind === 'act' && wipe.mode === 'wipe',
    JSON.stringify(wipe));
  ok('「擦玻璃」也认', petIntent('把这块玻璃擦一擦')?.mode === 'wipe');
  ok('「右边那个图标是什么」不是在赖着（只有提到图标不算）', petIntent('右边那个图标是什么') === null);

  // ── B 档 / C 档（2026-11-21）：窗口与图标 ──────────────────────────
  const min = ['把QQ的窗口收起来', '把窗口藏起来', '把你的窗口关掉', '这个窗口收一下', '把你窗口合上'];
  const badMin = min.filter((t) => petIntent(t)?.op !== 'minimize');
  ok(min.length + ' 句「收窗口」都认成 minimize', badMin.length === 0, badMin.join(' / '));

  const all = ['把你的窗口都收起来', '把开着的窗口全收了', '那些程序统统收起来'];
  const badAll = all.filter((t) => petIntent(t)?.op !== 'minimize-all');
  ok(all.length + ' 句「全收了」都认成 minimize-all', badAll.length === 0, badAll.join(' / '));

  const back = ['把窗口放出来', '把QQ放回来吧', '窗口弹回来'];
  const badBack = back.filter((t) => petIntent(t)?.op !== 'restore');
  ok(back.length + ' 句「放出来」都认成 restore', badBack.length === 0, badBack.join(' / '));

  const iconMove = ['搬一个图标走', '偷你桌面一个图标', '把你图标挪个地方',
    // 2026-11-21：用户问的就是「你能动我的图标吗」，她真去动时说的也是「动」。
    '我去动你那个图标', '动一下你桌面的图标'];
  const badIcon = iconMove.filter((t) => petIntent(t)?.kind !== 'icon' || petIntent(t).op !== 'move');
  ok(iconMove.length + ' 句「搬图标」都认成 icon/move', badIcon.length === 0, badIcon.join(' / '));
  ok('「把图标放回去」是 icon/restore', petIntent('把图标放回去')?.op === 'restore');
  ok('「别动我的图标」是让她停，不是去搬', petIntent('别动我的图标')?.kind === 'stop');

  // 最要紧的一条：这两句只差两个字，执行结果差一个数量级。
  ok('「我躲起来」还是她躲，不是收窗口',
    petIntent('我躲起来')?.kind === 'hide' && !petIntent('我躲起来')?.op);
  ok('「把窗口藏起来」才是收窗口', petIntent('把窗口藏起来')?.op === 'minimize');
  ok('没提窗口就不许碰窗口（「我藏起来」不会顺手收掉软件）',
    petIntent('我藏起来')?.kind === 'hide');
}

// 10) 2026-11-21：她在桌面上试出来的两个卡点。
//     「转圈、伸懒腰、挥手都能演；说『打个哈欠』『坐下』它只回一句在桌宠上待着，没动作。」
//     「动作多了不少，可我这边看不见清单，只能一个个试。」
console.log('\n# 10. 106 条素材的口令 + 动作清单（2026-11-21）');
{
  // 没有 mode 的那 80 条，靠素材名 / 口语别名点播。
  const clipCases = [
    ['打个哈欠', '哈欠连天'],
    ['哈欠连天', '哈欠连天'],
    ['骑木马', '骑木马'],
    ['涮火锅', '涮火锅'],
    ['堆雪人', '堆雪人'],
    ['写福字', '写福字'],
    ['撸猫', '撸猫'],
    ['小火慢炖点火锅', '涮火锅']
  ];
  const badClip = clipCases.filter(([said, want]) => petIntent(said)?.clip !== want);
  ok(clipCases.length + ' 句「没有 mode」的动作都说得出名字', badClip.length === 0,
    badClip.map(([s]) => s + '→' + JSON.stringify(petIntent(s))).join(' / '));
  ok('「打个哈欠」是 clip（没有 mode 也演）', petIntent('打个哈欠')?.kind === 'clip');
  ok('「骑木马」带出素材名', petIntent('骑木马')?.clip === '骑木马');

  // 「坐下」的十几种口语说法：以前只认「坐下 / 坐着 / 坐一会」三个。
  const sitWords = ['坐下', '坐会儿', '坐一会儿', '坐一下', '坐坐', '歇会儿', '你坐下歇会'];
  const badSit = sitWords.filter((t) => {
    const r = petIntent(t);
    return !(r?.kind === 'act' && r.mode === 'sit');
  });
  ok(sitWords.length + ' 句「坐」都认成 sit', badSit.length === 0, badSit.join(' / '));
  ok('「眨眨眼」→ blink（清单里有的，嘴上也要有）', petIntent('眨眨眼')?.mode === 'blink');

  // 清单：三种问法都要认出来，而且能带分类。
  ok('「你会哪些动作」→ list', petIntent('你会哪些动作')?.kind === 'list');
  ok('「你都会些什么本事」→ list', petIntent('你都会些什么本事')?.kind === 'list');
  ok('「你还会干嘛」→ list', petIntent('你还会干嘛')?.kind === 'list');
  const eat = petIntent('吃的都有哪些');
  ok('「吃的都有哪些」→ list + topic=吃', eat?.kind === 'list' && eat.topic === '吃', JSON.stringify(eat));
  // 反过来最容易误伤的一句：日常聊天不能被当成查清单。
  ok('「你今天吃了什么」不是查清单', petIntent('你今天吃了什么') === null);
  ok('「他今天都有什么安排」不是查清单', petIntent('他今天都有什么安排') === null);

  // 覆盖度：每条素材名本身就是一句口令（全名一定认得出）。
  const idx = loadClipIndex();
  const missing = idx.entries.filter((a) => {
    const flat = String(a.clip).replace(/[\s，。！？、,.!?~～"'“”‘’()（）:：;；/\\|\n\r]+/g, '').toLowerCase();
    const hit = matchClip(idx, flat);
    return !hit || hit.clip !== a.clip;
  });
  ok(`106 条素材每一条都有一句能点播它的话（缺 ${missing.length} 条）`, missing.length === 0,
    missing.map((a) => a.clip).join(' / '));
}

// ── 两具身体不许混（2026-11-22 用户原话：「分不清房间里的动作和桌宠的动作，混了」）──
{
  const serve = fs.readFileSync('./serve.mjs', 'utf8');
  ok('屋里点名桌宠动作时如实拦一句（不再静默交给房间引擎）',
    /屋里演不了桌宠动作/.test(serve) && /屋里这具身体做不了/.test(serve));
  // 顺序的坑：整句会被房间别名表认成「out（出门）」，所以「要不要出门」必须先判。
  const block = serve.slice(serve.indexOf("told.kind === 'act' || told.kind === 'clip'"), serve.indexOf("told.kind === 'desk' || told.kind === 'icon'"));
  ok('「出门演X」先判出门、再判房间认不认得', block.indexOf('carrierIntent(text)') < block.indexOf('const roomWants'), '顺序反了会被房间的 out 别名放过去');
  ok('清单按身体分流（屋里答去处，桌面答 106 条）',
    /roomCatalogText\(\{ caps: capabilityLines/.test(serve) && /if \(!topic\) return catalogText\(idx\)/.test(serve));
  ok('clips 接口也能按 at 查（排障时两版都能看）', /searchParams.get\('at'\)/.test(serve));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
