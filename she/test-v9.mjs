// 第二版 P0 验收：三段式动作、双分支、连接闸门、收尾链、素材登记。
// 用 test-harness.mjs 的虚拟时钟 + MockVideo，不碰真实视频、不开浏览器。
// 用法：node test-v9.mjs
import fs from 'node:fs';
import { resolveClipsRoot } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checker, Rig } from './test-harness.mjs';
import { SheEngine } from './engine.mjs';
import { RoomMind } from './room.mjs';

const model = JSON.parse(fs.readFileSync(new URL('./model-v9.json', import.meta.url), 'utf8'));
const t = checker('test-v9（第二版 P0）');
const D = (name) => Math.abs(Number(model.clips[name].at[1]) - Number(model.clips[name].at[0]));
const chain = (...names) => names.reduce((sum, n) => sum + D(n), 0);
const rig = () => new Rig({ SheEngine, RoomMind, model }).start();
const played = (r) => r.engine.history.filter(h => h.kind === 'clip' || h.kind === 'loop').map(h => h.name);
const DOWN = { type: 'link', linked: false, reason: '测试：断开' };
const UP = { type: 'link', linked: true, reason: '测试：重连' };

// ── 1 开场：发呆是唯一的根 ──────────────────────────────────────────
{
  const r = rig();
  t.eq(r.engine.state, 'idle', '开场 state=idle');
  t.eq(r.engine.currentClip, 'idle', '开场播发呆循环');
  t.eq(r.engine.linked, true, '开场链路默认已连接');
  t.eq(r.log.filter(e => e.kind === 'enter').map(e => e.state), ['idle'], '开场只发一条 enter:idle');
}

// ── 2 看电脑 · 开心下床：出发两段 → 循环 ───────────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', via: 'happy' });
  r.runTo(chain('idle') + 0.2);
  t.eq(r.engine.currentClip, 'desk_happy_in', '开心版：循环播满才下床，且走 B 段');
  r.runTo(chain('idle', 'desk_happy_in', 'desk_mid') + 0.3);
  t.eq(r.engine.state, 'desk', '开心版：到书桌 state=desk');
  t.eq(r.engine.currentClip, 'desk', '开心版：播独立另做的看电脑循环');
  const h = played(r);
  t.ok(h.includes('desk_happy_in'), '开心版：用了开心下床段');
  t.ok(!h.includes('desk_reluctant_in'), '开心版：没用犹豫下床段');
}

// ── 3 看电脑 · 犹豫下床 ────────────────────────────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', via: 'reluctant' });
  r.runTo(chain('idle', 'desk_reluctant_in', 'desk_mid') + 0.3);
  t.eq(r.engine.state, 'desk', '犹豫版：也真的到了书桌');
  const h = played(r);
  t.ok(h.includes('desk_reluctant_in'), '犹豫版：用了犹豫下床段');
  t.ok(!h.includes('desk_happy_in'), '犹豫版：没用开心下床段');
}

// ── 4 三个新动作都走完 出发→循环→结束→发呆 ───────────────────────
for (const [action, cin, cloop, cout] of [
  ['read', 'read_in', 'read', 'read_out'],
  ['draw', 'draw_in', 'draw', 'draw_out'],
  ['window', 'window_in', 'window', 'window_out']
]) {
  const r = rig();
  r.runTo(0.5); r.event({ type: action });
  const arrive = chain('idle', cin);
  r.runTo(arrive + 0.3);
  t.eq(r.engine.state, action, `${action}：出发段播完进入循环态`);
  t.eq(r.engine.currentClip, cloop, `${action}：播的是自己的无缝循环`);
  r.runTo(arrive + D(cloop) + 0.2); r.event({ type: 'rest' });
  r.runTo(arrive + D(cloop) * 2 + D(cout) + 0.5);
  t.eq(r.engine.state, 'idle', `${action}：结束段播完回到发呆`);
  const h = played(r);
  t.ok(h.includes(cout), `${action}：真的播了结束动画`);
  t.eq(h[h.length - 1], 'idle', `${action}：最后回到发呆首帧`);
}

// ── 5 动作之间不瞬移：一律先回床上再出发 ──────────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', via: 'happy' });
  r.runTo(chain('idle', 'desk_happy_in', 'desk_mid') + D('desk') * 2);
  t.eq(r.engine.state, 'desk', '先在书桌');
  r.event({ type: 'draw' });
  r.runTo(chain('idle', 'desk_happy_in', 'desk_mid') + D('desk') * 3 + D('desk_out') + D('draw_in') + 0.5);
  t.eq(r.engine.state, 'draw', '书桌→画画 最终到画板');
  const h = played(r);
  t.ok(h.indexOf('desk_out') < h.indexOf('draw_in'), '书桌→画画：先播结束段，再播出发段');
}

// ── 6 第一版看手机/发消息闭环保留 ─────────────────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'message', id: 1 });
  r.runTo(chain('idle', 'grab') + 0.3);
  t.eq(r.engine.state, 'phone', '收到消息 → 拿手机 → 看手机');
  r.event({ type: 'outbound', id: 2 });
  r.runTo(40);
  t.eq(r.engine.state, 'idle', '她说完话 4s 后自己放下手机回发呆');
  t.ok(played(r).includes('grab_rev'), '放下手机走的是倒放复原段');
}

// ── 6b 在窗边收到消息：先走回床边，再拿手机（不许隔空回话）────────
// 用户 2026-11-19 的原话：「发消息时，角色在窗边站着也能回复，预期是在床上拿手机回复」。
// 走回去以后必须真的把手机拿起来 —— 到床边就停在 idle 等于门控永远等不到 phone。
for (const [action, cout] of [['window', 'window_out'], ['read', 'read_out'], ['draw', 'draw_out']]) {
  const r = rig();
  r.runTo(0.5); r.event({ type: action });
  // 一路走到那个地方，再让它把循环播满两轮，确保已经稳住
  r.runTo(0.5 + chain('idle', `${action}_in`) + D(action) * 2 + 0.5);
  t.eq(r.engine.state, action, `${action}：先在${action}那边站定`);
  r.event({ type: 'message', id: 9 });
  t.eq(r.engine.state, action, `${action}：收到消息不隔空回话，人还站在原地`);
  t.eq(r.engine.phoneAfterArrival, true, `${action}：记下「到床边再拿手机」`);
  // 走回去 + 拿手机，给足时间
  r.runTo(0.5 + chain('idle', `${action}_in`) + D(action) * 2 + cout.length + D('grab') * 3 + 30);
  const h = played(r);
  t.eq(r.engine.state, 'phone', `${action}：走回床边之后真的把手机拿起来了`);
  t.ok(h.includes(cout), `${action}：回去走的是结束段 ${cout}，不是瞬移`);
  t.ok(h.includes('grab'), `${action}：回床后播 grab 拿手机`);
}

// ── 6c 一次性过场播完必须停表（「循环超过 3000 次」的根因）──────────
// 用户 2026-11-19 报的：她在窗边反复循环很久不回来，loops 涨到 3327、clip 一直停在 leave。
// 根因是 finishClip 结尾无条件 playClip(currentClip) —— 过场片段被当成循环片段一轮轮重播。
// 这里直接复现那条路：状态停在窗边，播一段不属于这个状态的过场，播完不许再演第二遍。
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'window' });
  r.runTo(0.5 + chain('idle', 'window_in') + D('window') * 2 + 0.5);
  t.eq(r.engine.state, 'window', '过场测试：先站在窗边');
  const before = r.engine.loops;
  r.engine.playClip('window_out');           // 模拟「出门过场」：一次性片段，没有过渡链
  r.runTo(r.nowMs / 1000 + D('window_out') + 6);
  t.eq(r.engine.currentClip, null, '过场播完停在末帧，不再重播自己');
  // 播完这一下最多记一次「这一段结束了」，之后必须彻底不再涨。
  const settled = r.engine.loops;
  t.ok(settled - before <= 1, '过场最多只涨一次计数', `before=${before} settled=${settled}`);
  r.runTo(r.nowMs / 1000 + 20);
  t.eq(r.engine.loops, settled, '继续空跑 20 秒，循环计数纹丝不动（以前这里一路涨到 3000+）');
  const again = played(r).filter(n => n === 'window_out').length;
  t.eq(again, 1, 'window_out 只演了一遍');

  // 出门后页面会 park()：停表以后空跑再久也不许自己动起来。
  r.engine.park();
  r.runTo(r.nowMs / 1000 + 30);
  t.eq(r.engine.currentClip, null, 'park 之后不会自己重新播片段');
  t.eq(r.engine.loops, settled, 'park 之后循环计数仍然不动');
  t.ok(r.engine.parked === true, 'park 标记留着（页面靠它知道画面是停的）');
}

// ── 7 在床上掉线：立刻起入睡过渡，不等循环 ───────────────────────
{
  const r = rig();
  r.runTo(1.0);
  t.eq(r.engine.currentClip, 'idle', '掉线前正在发呆（循环还没播满）');
  r.event(DOWN);
  t.eq(r.engine.linked, false, '链路立刻判为 UNLINKED');
  t.eq(r.engine.currentClip, 'sleep_in', '同一帧就起入睡过渡，不愣、不等待');
  r.runTo(1.0 + D('sleep_in') + 0.3);
  t.eq(r.engine.state, 'sleep', '入睡过渡播完 → 睡觉循环');
  r.runTo(1.0 + D('sleep_in') + D('sleep') * 2 + 0.5);
  t.eq(r.engine.state, 'sleep', '一直断开就一直睡，不会自己醒');
}

// ── 8 在书桌掉线：播满本轮 → 结束段 → 入睡，不瞬移 ───────────────
{
  const arrive = chain('idle', 'desk_reluctant_in', 'desk_mid');
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk' });
  r.runTo(30);
  t.eq(r.engine.state, 'desk', '掉线前坐在书桌');
  r.event(DOWN);
  t.eq(r.engine.currentClip, 'desk', '不打断当前这一轮循环');
  r.runTo(30 + D('desk') + 0.2);
  t.eq(r.engine.currentClip, 'desk_out', '循环播满 → 先播结束动画回床');
  r.runTo(30 + D('desk') + D('desk_out') + D('sleep_in') + 0.5);
  t.eq(r.engine.state, 'sleep', '结束段之后紧接入睡 → 睡着');
  const h = played(r);
  t.ok(h.indexOf('desk_out') < h.indexOf('sleep_in'), '顺序：结束段 → 入睡过渡');
}

// ── 9 睡着时不收任何意图、不再触发功能 ────────────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', task: 'douyin' });
  r.runTo(30);
  t.eq(r.engine.task, 'douyin', '掉线前刷抖音任务活着');
  r.event(DOWN);
  t.eq(r.engine.task, null, '同一帧把任务停掉');
  const stops = r.log.filter(e => e.kind === 'task' && e.action === 'stop');
  t.eq(stops.length, 1, 'task:stop 只发一次且立刻发');
  t.ok(stops[0].at / 1000 - 30 < 0.1, 'task:stop 不等走回床的整条链');
  t.eq(r.event({ type: 'draw' }), false, '睡着时新意图被拒');
  t.eq(r.event({ type: 'message', id: 9 }), false, '睡着时 QQ 消息也不切开');
  r.runTo(60);
  t.eq(r.engine.state, 'sleep', '睡着后不会被任何东西带走');
}

// ── 10 重连：播睡醒段 → 回发呆首帧 ───────────────────────────────
{
  const r = rig();
  r.runTo(1.0); r.event(DOWN);
  r.runTo(1.0 + D('sleep_in') + 0.3);
  t.eq(r.engine.state, 'sleep', '先睡着');
  r.event(UP);
  t.eq(r.engine.currentClip, 'sleep_out', '重连立刻播睡醒段');
  r.runTo(1.0 + D('sleep_in') + D('sleep_out') + 0.5);
  t.eq(r.engine.state, 'idle', '睡醒 → 回到发呆');
  t.eq(r.engine.currentClip, 'idle', '发呆首帧是唯一根节点');
  t.eq(r.engine.linked, true, '链路恢复');
}

// ── 10b 自己困了睡下（链路仍连着）→ 被消息叫醒：睡醒段 + 拿手机，不硬切 ──
// 用户 2026-11-21 的原话：「刚刚他睡觉就收到消息后，会突然间变成拿手机，没有过渡动作」。
// 根因：model.paths 里没有 sleep->phone，presence.phonePaths 也只有 idle，
// startPhone 查不到过渡就直接 setState('phone') —— 躺着的人手里忽然多了个手机。
{
  const r = rig();
  t.ok(Array.isArray(model.presence?.phonePaths?.sleep), '配置里登记了 睡着→手机 的过渡链');
  t.ok((model.paths?.['sleep->phone'] || []).length > 0, 'model.paths 也有 sleep->phone');
  r.runTo(0.5); r.event({ type: 'sleep' });
  // 自己说要睡也走指令队列：等当前发呆循环播满一轮才起身（不半路打断）。
  const slept = 0.5 + D('idle') + D('sleep_in') + 0.3;
  r.runTo(slept);
  t.eq(r.engine.state, 'sleep', '困了自己睡下（链路仍连着）');
  t.eq(r.engine.linked, true, '这时链路是真的连着的，消息进得来');
  r.event({ type: 'message', id: 21 });
  t.eq(r.engine.currentClip, 'sleep_out', '被消息叫醒：同一拍就起睡醒段，不等睡满一轮');
  r.runTo(slept + D('sleep_out') + D('grab') + 0.5);
  t.eq(r.engine.state, 'phone', '睡醒 → 拿手机 → 看手机');
  const h = played(r);
  const iOut = h.indexOf('sleep_out');
  const iGrab = h.indexOf('grab');
  const iPhone = h.indexOf('phone');
  t.ok(iOut >= 0 && iGrab > iOut, '顺序：睡醒段之后才拿手机');
  t.ok(iPhone > iGrab, '顺序：拿手机之后才进看手机循环（不再硬切）');
}

// ── 11 出发链中途掉线：不开始那个动作，到了就收尾去睡 ─────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', via: 'happy' });
  r.runTo(chain('idle') + D('desk_happy_in') * 0.5);
  t.eq(r.engine.busy, true, '正在往书桌走的过渡链中途');
  r.event(DOWN);
  t.eq(r.engine.state, 'idle', '不打断正在播的过渡段（不瞬移）');
  const end = chain('idle', 'desk_happy_in', 'desk_mid');
  r.runTo(end + 0.2);
  t.ok(played(r).includes('desk_out'), '链播完立刻接该动作的结束段，不开始看电脑');
  t.ok(!played(r).includes('desk'), '全过程没播过书桌循环态');
  r.runTo(end + D('desk_out') + D('sleep_in') + 0.5);
  t.eq(r.engine.state, 'sleep', '中途掉线最终也收尾睡着');
}

// ── 12 入睡过渡中途又连上：直接播睡醒段，不真的睡着 ───────────────
{
  const r = rig();
  r.runTo(1.0); r.event(DOWN);
  r.runTo(1.0 + D('sleep_in') * 0.5); r.event(UP);
  r.runTo(1.0 + D('sleep_in') + 0.2);
  t.eq(r.engine.currentClip, 'sleep_out', '入睡链播完接睡醒，不停在睡觉循环');
  r.runTo(1.0 + D('sleep_in') + D('sleep_out') + 0.5);
  t.eq(r.engine.state, 'idle', '最终醒着回发呆');
}

// ── 13 手工总闸覆盖（link 事件口径） ──────────────────────────────
{
  const r = rig();
  r.event({ type: 'link', linked: true });
  t.eq(r.engine.linked, true, '重复投「已连接」不产生多余动作');
  t.eq(r.engine.currentClip, 'idle', '没断开时不会被白白叫去睡一次');
  r.event(DOWN);
  t.eq(r.engine.currentClip, 'sleep_in', '拨到断开立刻睡');
  r.event(UP);
  t.eq(r.engine.state, 'idle', '拨回连接能叫醒');
}

// ── 14 素材登记完整性 ─────────────────────────────────────────────
{
  const clips = Object.fromEntries(Object.entries(model.clips).filter(([k]) => k !== '_note'));
  const paths = Object.fromEntries(Object.entries(model.paths).filter(([k]) => k !== '_note'));
  const missing = [];
  for (const [key, seq] of Object.entries(paths)) {
    for (const name of seq) if (!clips[name]) missing.push(`${key}:${name}`);
  }
  t.eq(missing, [], '所有 paths 引用的 clip 都已登记');
  for (const [name, st] of Object.entries(model.states)) {
    if (name === '_note') continue;
    t.ok(Boolean(clips[st.clip]), `状态 ${name} 的循环 clip 已登记`);
    t.eq(clips[st.clip]?.loop, true, `状态 ${name} 的 clip 标为循环`);
  }
  const badAt = Object.entries(clips).filter(([, c]) => Number(c.at[0]) !== 0 || Number(c.at[1]) <= 0);
  t.eq(badAt.map(([n]) => n), [], '所有 clip 的 at 都是 [0, 实测时长]');
  const noFps = Object.entries(clips).filter(([, c]) => ![24, 60].includes(Number(c.fps)));
  t.eq(noFps.map(([n]) => n), [], '所有 clip 都标了 fps（24 / 60 混用）');
  const srcs = Object.values(clips).map(c => c.src);
  t.eq(new Set(srcs).size, srcs.length, '每段素材 src 唯一（MockVideo 靠 src 认片段）');
  const refs = ['完整循环', '三段连贯', '看书完整版'];
  // 注意：不能拿 '看窗.mp4' 做 includes —— '去看窗.mp4' 会误中。按文件名精确比。
  const leaked = srcs.filter(s => refs.some(r => s.includes(r)) || path.basename(s) === '看窗.mp4');
  t.eq(leaked, [], '完整循环参考片没有一条混进 clips');
  t.ok(clips.desk.src.includes('看电脑循环'), '看电脑循环(4.202s)单独登记，没漏');
}

// ── 15 素材文件真实存在 ───────────────────────────────────────────
{
  const root = path.dirname(fileURLToPath(import.meta.url));   // 中文路径必须走 fileURLToPath
  const clipsRoot = resolveClipsRoot();
  const missing = [];
  for (const [name, c] of Object.entries(model.clips)) {
    if (name === '_note') continue;
    const file = c.src.startsWith('clips/')
      ? path.resolve(clipsRoot, c.src.slice(6))
      : path.resolve(root, c.src);
    if (!fs.existsSync(file)) missing.push(`${name}: ${c.src}`);
  }
  t.eq(missing, [], '所有登记素材在本机磁盘上真实存在');
  // 拼接对照用的「完整参考片」（约 200 MB）只在作者工作区，发布包不带。
  if (model.reference.splices.every(g => fs.existsSync(path.resolve(clipsRoot, g.full)))) {
    for (const g of model.reference.splices) {
      const full = path.resolve(clipsRoot, g.full);
      t.ok(fs.existsSync(full), `拼接对照基准存在：${g.name}`);
    }
  } else console.log('  --  这一项依赖作者工作区里的文件，发布包不带，跳过');
}

process.exit(t.report() ? 1 : 0);
