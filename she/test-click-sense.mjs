// 点击感知单测：命中几何、动作分类、合并成话、以及「不知道她在哪就不认」这条底线。
//
// 只测纯逻辑 + 假 IO（假的 spawn / 假的 readBox），不起真 powershell、不碰真鼠标。
import {
  HIT_BOX, TOUCH_DEFAULTS, touchConf, bodyBox, hitTest, classifyTouch,
  createTouchLog, createClickSense, touchReply
} from './click-sense.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra === undefined ? '' : ' :: ' + extra)); }
};
const near = (a, b, tol = 1.5) => Math.abs(Number(a) - Number(b)) <= tol;

// ── 1. 可点矩形：照插件的 HIT_BOX 算，不是整个窗口 ───────────────────────
console.log('\n[1] 她身上的那块地方');
{
  // 2026-11-21 实机：125% 缩放，屏 2560×1440 物理；她在 x=0.147 / y=0.388。
  const scale = 1.25;
  const size = 462;
  const cx = 0.147 * 2560;
  const cy = 0.388 * 1440;
  const box = bodyBox({ cx, cy, size, scale, slack: 0 });
  ok('有中心点、有尺寸就能算出框', Boolean(box));
  // 宽度 = (440-200)/640 × size × scale = 0.375 × 462 × 1.25 ≈ 216.6
  ok('框宽 ≈ 216.6（0.375 个身位）', near(box.w, 216.56, 0.6), box.w);
  // 高度 = (335-50)/360 × (size×9/16×scale) = 0.7917 × 324.84 ≈ 257.2
  ok('框高 ≈ 257.2', near(box.h, 257.16, 0.6), box.h);
  ok('中心点落在框里', hitTest(box, cx, cy));
  ok('她的头顶（y0 之上）不算', !hitTest(box, cx, cy - 150));
  ok('窗口左边那圈透明余量不算', !hitTest(box, box.left - 40, cy));
  ok('屏幕另一头不算', !hitTest(box, 1800, 400));
  ok('没有框（不知道她在哪）→ 一律不算', !hitTest(null, cx, cy));
  ok('坐标是 NaN → 不算', !hitTest(box, NaN, cy));

  const padded = bodyBox({ cx, cy, size, scale, slack: 0.06 });
  ok('slack 外扩后比原来大一圈', padded.w > box.w && padded.h > box.h, `${padded.w} vs ${box.w}`);
  ok('slack 只扩一点（不到 20%）', padded.w < box.w * 1.2, padded.w / box.w);
  ok('外扩后原来框外的近处算命中', hitTest(padded, box.left - 8, cy));

  ok('缺尺寸 → null（不编一个框出来）', bodyBox({ cx, cy }) === null);
  ok('尺寸是 0 → null', bodyBox({ cx, cy, size: 0, scale: 1 }) === null);

  ok('HIT_BOX 与插件源码一致（200,50–440,335 / 640×360）',
    HIT_BOX.x0 === 200 && HIT_BOX.y0 === 50 && HIT_BOX.x1 === 440 && HIT_BOX.y1 === 335
    && HIT_BOX.w === 640 && HIT_BOX.h === 360);
}

// ── 2. 这一下是什么动作 ─────────────────────────────────────────────────
console.log('\n[2] 戳 / 按住 / 拎起来 / 扔出去');
{
  const conf = { ...TOUCH_DEFAULTS };
  const at = (t, x, y) => ({ t, x, y });

  const tap = classifyTouch({ down: at(1000, 400, 500), up: at(1120, 401, 501), conf, scale: 1.25 });
  ok('短按不动 = 戳一下', tap.kind === 'tap', JSON.stringify(tap));
  ok('戳的时长如实报', tap.ms === 120);

  const hold = classifyTouch({ down: at(1000, 400, 500), up: at(1900, 402, 500), conf, scale: 1.25 });
  ok('按了 900ms = 按住', hold.kind === 'hold', JSON.stringify(hold));

  // 位移 40 CSS px（物理 50）→ 拖；慢速松手 → drag
  const drag = classifyTouch({ down: at(1000, 400, 500), up: at(1500, 450, 500), conf, scale: 1.25 });
  ok('挪了一大段再松 = 拖走', drag.kind === 'drag', JSON.stringify(drag));
  ok('拖走的距离按 CSS px 报（40）', drag.draggedPx === 40, drag.draggedPx);

  // 同样的位移但很快就松手（80ms 挪 40px = 500px/s）——还是 drag，再把速度推高
  const thrown = classifyTouch({ down: at(1000, 400, 500), up: at(1040, 450, 500), conf, scale: 1.25 });
  ok('甩得够快 = 扔出去', thrown.kind === 'throw', JSON.stringify(thrown));
  ok('扔的速度比阈值高', thrown.speed >= conf.throwSpeed, thrown.speed);

  ok('没有按下记录 → null', classifyTouch({ up: at(1, 1, 1), conf }) === null);
  ok('按住阈值可配', classifyTouch({
    down: at(0, 0, 0), up: at(500, 0, 0), conf: { ...conf, holdMs: 400 }, scale: 1
  }).kind === 'hold');
}

// ── 3. 连着戳五下 = 一句「连着戳了 5 下」 ────────────────────────────────
console.log('\n[3] 合成一句她读得懂的话');
{
  const conf = { ...TOUCH_DEFAULTS };
  const log = createTouchLog(conf);
  ok('没被打扰过 → 一句话都没有', log.line() === '');

  const t0 = 1_000_000;
  log.push({ kind: 'tap', ms: 90 }, t0);
  ok('戳一下的说法', log.line(t0) === '我刚才被他戳了一下', log.line(t0));

  log.push({ kind: 'tap', ms: 80 }, t0 + 400);
  log.push({ kind: 'tap', ms: 70 }, t0 + 700);
  const merged = log.last();
  ok('连戳合并成同一条', merged.count === 3, merged.count);
  ok('说法变成「连着戳了 3 下」', log.line(t0 + 700) === '我刚才被他连着戳了 3 下', log.line(t0 + 700));
  ok('最近一次时间跟着往后走', merged.at === t0 + 700);

  // 换动作就覆盖（她只需要知道最近这一件）
  log.push({ kind: 'drag', draggedPx: 220 }, t0 + 5000);
  ok('拖走之后说的是最新那件', log.line(t0 + 5000) === '我刚才被他拎起来拖到了别的地方', log.line(t0 + 5000));
  ok('历史里留了两条', log.view(t0 + 5000).count === 2, log.view(t0 + 5000).count);

  // 过期
  ok('过了「刚才」窗口就不提了', log.line(t0 + 5000 + conf.senseTtlMs + 1) === '');

  const log2 = createTouchLog(conf);
  log2.push({ kind: 'hold', ms: 2100 }, t0);
  ok('按住的说法带秒数', log2.line(t0) === '我刚才被他按住不放，按了 2 秒', log2.line(t0));
  log2.push({ kind: 'throw', ms: 300 }, t0 + 200);
  ok('被扔掉的说法', log2.line(t0 + 200) === '我刚才被他抓起来扔了出去', log2.line(t0 + 200));

  // 硬规矩：桥接的 recent 行只收「我」开头，不收整条被丢掉
  const l3 = createTouchLog(conf);
  for (const k of ['tap', 'hold', 'drag', 'throw']) {
    l3.clear();
    l3.push({ kind: k, ms: 1200 }, t0);
    ok(`「${k}」那句是「我」开头`, l3.line(t0).startsWith('我'), l3.line(t0));
  }

  // 超过上限就丢最旧的
  const l4 = createTouchLog({ ...conf, history: 3, mergeMs: 1 });
  for (let i = 0; i < 6; i += 1) l4.push({ kind: 'drag' }, t0 + i * 10);
  ok('历史有上限', l4.view(t0 + 60).count <= 3, l4.view(t0 + 60).count);
}

// ── 4. 有没有该回一句 ───────────────────────────────────────────────────
console.log('\n[4] 被戳时她说不说话');
{
  const react = TOUCH_DEFAULTS.react;
  const t0 = 1_000_000;
  ok('单戳不开口（桌宠自己已经在演了）',
    touchReply({ kind: 'tap', count: 1 }, react, { now: t0, lastAt: 0 }) === null);
  ok('连戳 2 下还不够', touchReply({ kind: 'tap', count: 2 }, react, { now: t0, lastAt: 0 }) === null);
  const said = touchReply({ kind: 'tap', count: 3 }, react, { now: t0, lastAt: 0 });
  ok('连戳 3 下才开口', typeof said === 'string' && said.length > 0, said);
  ok('说的是池子里的话', react.lines.tap.includes(said), said);

  ok('冷却没到不开口',
    touchReply({ kind: 'tap', count: 5 }, react, { now: t0 + 3000, lastAt: t0 }) === null);
  ok('冷却过了可以再说',
    typeof touchReply({ kind: 'tap', count: 5 }, react, { now: t0 + react.cooldownMs + 1, lastAt: t0 }) === 'string');

  // 别连着说同一句（池子两句以上时排除上次那句）
  const pool = react.lines.tap;
  let allDiff = true;
  for (let i = 0; i < 30; i += 1) {
    const x = touchReply({ kind: 'tap', count: 3 }, react, { now: t0, lastAt: 0, lastText: pool[0], rand: Math.random });
    if (x === pool[0]) allDiff = false;
  }
  ok('不会连着说同一句', allDiff);

  ok('按住用按住那套话',
    react.lines.hold.includes(touchReply({ kind: 'hold', count: 1 }, react, { now: t0, lastAt: 0 })));
  ok('被拖走用拖走那套话',
    react.lines.drag.includes(touchReply({ kind: 'drag', count: 1 }, react, { now: t0, lastAt: 0 })));
  ok('被扔用扔那套话',
    react.lines.throw.includes(touchReply({ kind: 'throw', count: 1 }, react, { now: t0, lastAt: 0 })));

  ok('关掉就一句都不说',
    touchReply({ kind: 'drag' }, { ...react, enabled: false }, { now: t0 }) === null);
  ok('池子是空的就闭嘴（不编一句默认话）',
    touchReply({ kind: 'tap', count: 9 }, { ...react, lines: { tap: [] } }, { now: t0 }) === null);
  ok('minTaps 可配', touchReply({ kind: 'tap', count: 1 }, { ...react, minTaps: 1 }, { now: t0 }) !== null);
}

// ── 5. 进程接线：假 spawn，真走一遍「ready → down → up」 ────────────────
console.log('\n[5] 钩子输出 → 命中 → 回调');
{
  const makeFake = () => {
    const handlers = {};
    const fake = {
      stdout: { setEncoding() {}, on(ev, fn) { handlers['out:' + ev] = fn; } },
      stderr: { setEncoding() {}, on(ev, fn) { handlers['err:' + ev] = fn; } },
      on(ev, fn) { handlers['ps:' + ev] = fn; },
      kill() { handlers['ps:exit']?.(null); },
      push(line) { handlers['out:data']?.(line + '\n'); },
      handlers
    };
    return fake;
  };
  const fake = makeFake();
  const hits = [];
  const conf = { ...TOUCH_DEFAULTS, pollMs: 150 };
  // 她固定在 (0.147, 0.388)，size 462（CSS px）
  const sense = createClickSense({
    conf,
    readBox: async () => ({ nx: 0.147, ny: 0.388, size: 462 }),
    onTouch: (ev) => hits.push(ev),
    spawnImpl: () => fake
  });
  const st0 = sense.start();
  ok('start 起了子进程', st0.ok && sense.status().running);

  // 还没 ready：这时候的点击一律不算（不知道屏幕多大，算出来就是错的）
  fake.push(JSON.stringify({ k: 'down', t: 1000, x: 376, y: 559 }));
  fake.push(JSON.stringify({ k: 'up', t: 1080, x: 376, y: 559 }));
  ok('钩子没就绪时不算命中', hits.length === 0, hits.length);

  // ready：物理屏 2560×1440，125%
  fake.push(JSON.stringify({ k: 'ready', w: 2560, h: 1440, vw: 2560, vh: 1440, vx: 0, vy: 0, dpi: 120, aware: true }));
  ok('ready 之后钩子算就绪', sense.status().hook === true);
  ok('屏幕尺寸换算到物理像素', sense.status().screen.w === 2560, JSON.stringify(sense.status().screen));
  ok('scale = dpi/96 = 1.25', sense.status().screen.scale === 1.25);

  // 位置要等 readBox 跑一次（start 里已经 fire-and-forget 一次）
  await new Promise((r) => setTimeout(r, 30));

  // 正中戳一下
  fake.push(JSON.stringify({ k: 'down', t: 2000, x: 376, y: 559 }));
  fake.push(JSON.stringify({ k: 'up', t: 2090, x: 377, y: 560 }));
  ok('戳在她身上 → 回调一次', hits.length === 1, hits.length);
  ok('分类是 tap', hits[0]?.kind === 'tap', hits[0]?.kind);
  ok('时长如实', hits[0]?.ms === 90, hits[0]?.ms);

  // 点屏幕另一头
  fake.push(JSON.stringify({ k: 'down', t: 3000, x: 1900, y: 300 }));
  fake.push(JSON.stringify({ k: 'up', t: 3060, x: 1900, y: 300 }));
  ok('点桌面别处 → 不回调', hits.length === 1, hits.length);

  // 只有 down 没有 up（按住不放）→ 还不算「完成一次」
  fake.push(JSON.stringify({ k: 'down', t: 4000, x: 376, y: 559 }));
  ok('只有按下、还没松开 → 先不算', hits.length === 1, hits.length);
  fake.push(JSON.stringify({ k: 'up', t: 5000, x: 376, y: 560 }));
  ok('松开后按「按住」记', hits.length === 2 && hits[1].kind === 'hold', JSON.stringify(hits[1]));

  // 从她身上抓起来扔出去：down 在框内、up 在框外 → 命中且是拖/扔
  fake.push(JSON.stringify({ k: 'down', t: 6000, x: 376, y: 559 }));
  fake.push(JSON.stringify({ k: 'up', t: 6060, x: 576, y: 559 }));
  ok('拎起来扔出去也算命中（按按下那一刻的地方判）', hits.length === 3, hits.length);
  ok('分类是 throw', hits[2]?.kind === 'throw', JSON.stringify(hits[2]));

  sense.stop();
  ok('stop 之后不再 running', sense.status().running === false);
  const before = hits.length;
  fake.push(JSON.stringify({ k: 'down', t: 7000, x: 376, y: 559 }));
  fake.push(JSON.stringify({ k: 'up', t: 7060, x: 376, y: 559 }));
  ok('停了以后点也不算', hits.length === before, hits.length);
}

// ── 6. 不知道她在哪 → 一次都不认（宁可不认，不编） ───────────────────────
console.log("\n[6] 读不到位置就不认");
{
  let onOut = null;
  const fake = {
    stdout: { setEncoding() {}, on(ev, fn) { onOut = fn; } },
    stderr: { setEncoding() {}, on() {} },
    on() {},
    kill() {},
    push(line) { onOut?.(line + '\n'); }
  };
  const hits = [];
  let where = null;
  const sense = createClickSense({
    conf: { ...TOUCH_DEFAULTS, pollMs: 150 },
    readBox: async () => where,
    onTouch: (ev) => hits.push(ev),
    spawnImpl: () => fake
  });
  sense.start();
  fake.push(JSON.stringify({ k: 'ready', w: 2560, h: 1440, vw: 2560, vh: 1440, vx: 0, vy: 0, dpi: 120, aware: true }));
  await new Promise((r) => setTimeout(r, 30));
  fake.push(JSON.stringify({ k: 'down', t: 1000, x: 376, y: 559 }));
  fake.push(JSON.stringify({ k: 'up', t: 1060, x: 376, y: 559 }));
  ok('她不在桌面上 → 点哪儿都不算', hits.length === 0, hits.length);

  // 位置读到了才算
  where = { nx: 0.147, ny: 0.388, size: 462 };
  await sense.refresh();
  fake.push(JSON.stringify({ k: 'down', t: 2000, x: 376, y: 559 }));
  fake.push(JSON.stringify({ k: 'up', t: 2060, x: 376, y: 559 }));
  ok('位置一有就认了', hits.length === 1, hits.length);
  sense.stop();
}

// ── 6. 125% 与 100% 缩放判出来的动作一致 ─────────────────────────────────
console.log('\n[7] 换缩放不改变手感');
{
  const conf = { ...TOUCH_DEFAULTS };
  // 100%：物理 40px 位移 / 1.0 = 40 CSS px
  const a = classifyTouch({ down: { t: 0, x: 0, y: 0 }, up: { t: 200, x: 40, y: 0 }, conf, scale: 1 });
  // 125%：物理 50px 位移 / 1.25 = 40 CSS px
  const b = classifyTouch({ down: { t: 0, x: 0, y: 0 }, up: { t: 200, x: 50, y: 0 }, conf, scale: 1.25 });
  ok('两种缩放下「拖了多少」都报 40', a.draggedPx === 40 && b.draggedPx === 40, `${a.draggedPx}/${b.draggedPx}`);
  ok('两种缩放下分类相同', a.kind === b.kind, `${a.kind}/${b.kind}`);
}

// ── 7. 配置：写漏不整段失效 ─────────────────────────────────────────────
console.log('\n[8] 配置兜底');
{
  const c1 = touchConf({});
  ok('空配置 = 默认值', c1.size === TOUCH_DEFAULTS.size && c1.enabled === true);
  const c2 = touchConf({ petLink: { touch: { enabled: false, holdMs: 0, slack: 2 } } });
  ok('enabled:false 生效', c2.enabled === false);
  ok('非法 holdMs 退回默认', c2.holdMs === TOUCH_DEFAULTS.holdMs, c2.holdMs);
  ok('非法 slack（≥1）退回默认', c2.slack === TOUCH_DEFAULTS.slack, c2.slack);

  // 仓库里那份 model 至少包含触感开关（不要求开，但不能缺配置位）
  ok('model-v9 里有 petLink.touch 配置位', Boolean(model.petLink && model.petLink.touch),
    JSON.stringify(model.petLink && model.petLink.touch));
  const c3 = touchConf(model);
  ok('真实配置能读出来', c3.size > 0 && c3.pollMs >= 120, JSON.stringify(c3));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
