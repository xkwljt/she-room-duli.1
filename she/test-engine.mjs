// 状态机单测：开场 / 消息挂起 / 空闲回归 / 去书桌 / 任务 / 回床 / 推镜 / 指令不被吞 / cut 自愈。
// 用法：node test-engine.mjs                      （改后）
//       SHE_BASE=baseline node test-engine.mjs     （抽出来的原始基线：断言写成"复现旧 bug"）
import { checker, loadImpl, Rig } from './test-harness.mjs';

const BASELINE = process.env.SHE_BASE === 'baseline';
const { SheEngine, model } = await loadImpl(BASELINE ? './baseline/' : './');
const t = checker('test-engine' + (BASELINE ? '（改前基线）' : ''));

const d = (clip) => { const at = model.clips[clip].at; return Math.abs(at[1] - at[0]); };
const D = Object.fromEntries(['idle', 'grab', 'phone', 'grab_rev', 'sit_up', 'sit', 'to_desk', 'desk',
  'desk_out', 'to_bed', 'get_on_bed', 'lie_settle'].map(k => [k, d(k)]));
const TO_DESK = D.sit_up + D.sit + D.to_desk;              // 18.9
const TO_BED = D.desk_out + D.to_bed + D.get_on_bed + D.lie_settle;   // 21.0
const idleAfter = Number(model.autonomy.idleAfterMs) / 1000;
const rig = (o = {}) => new Rig({ SheEngine, model, ...o }).start();

// ── 1 开场：躺着发呆 ────────────────────────────────────────────────
{
  const r = rig();
  t.eq(r.engine.state, 'idle', '开场 state=idle');
  t.eq(r.engine.currentClip, 'idle', '开场 clip=idle');
  t.eq(r.log.filter(e => e.kind === 'enter').map(e => e.state), ['idle'], '开场只发一条 enter:idle');
}

// ── 2 消息：挂起，等当前循环播满一轮才拿手机 ────────────────────────
{
  const r = rig();
  r.runTo(1.0); r.event({ type: 'message', id: 1 });
  t.eq(r.engine.state, 'idle', '收到消息不立刻切场景');
  t.eq(r.engine.currentClip, 'idle', '收到消息不打断当前循环');
  t.ok(r.engine.pendingPhone, '收到消息 -> pendingPhone');
  r.runTo(4.7);
  t.eq(r.engine.currentClip, 'idle', '循环没播满绝不半路打断');
  r.runTo(4.9);
  t.eq(r.engine.currentClip, 'grab', '循环播满 -> grab 拿手机');
  r.runTo(12);
  t.eq(r.engine.state, 'phone', 'grab 播完 -> phone');
  t.near(r.first('enter', e => e.state === 'phone'), D.idle + D.grab, 0.15, 'enter:phone 时刻 = idle + grab');
}

// ── 3 关手机时机（fix1）：从"她回完话"起算，不从"收到消息"起算 ──────
{
  const r = rig();
  r.script([
    { t: 1.0, do: g => g.event({ type: 'message', id: 1 }) },
    { t: 12.0, do: g => g.event({ type: 'outbound', id: 2 }) },
    { t: 13.0, do: g => g.event({ type: 'outbound', id: 3 }) },
  ]);
  r.runTo(40);
  const enterPhone = r.first('enter', e => e.state === 'phone');
  const auto = r.first('auto');
  t.ok(auto != null, '最终回到 idle（发出 auto 事件）');
  if (BASELINE) {
    t.ok(auto - enterPhone < 1, '基线：举起不到 1 秒就被判 auto->idle', 'held=' + (auto - enterPhone).toFixed(2));
  } else {
    t.ok(auto - enterPhone >= idleAfter - 0.05, 'fix1: 举起手机至少 idleAfterMs 才放下',
      'held=' + (auto - enterPhone).toFixed(2) + ' idleAfterMs=' + idleAfter);
    t.near(auto, 13.0 + idleAfter, 0.15, 'fix1: 最后一条 outbound 之后 idleAfterMs 才放下');
  }
}

// ── 4 兜底（fix1）：一直没等到 outbound，最多举 90 秒 ───────────────
{
  const r = rig();
  r.runTo(1.0); r.event({ type: 'message', id: 1 });
  r.runTo(140);
  const enterPhone = r.first('enter', e => e.state === 'phone');
  const auto = r.first('auto');
  t.ok(auto != null, '没有任何 outbound 也会自己放下（不会举一辈子）');
  if (BASELINE) {
    t.ok(auto - enterPhone < 1, '基线：10 秒从收到消息起算，举起即放下');
  } else {
    const maxHold = Number(model.autonomy.maxHoldMs ?? 90000) / 1000;
    t.near(auto - enterPhone, maxHold, 0.2, 'fix1: 兜底 90 秒后强制放下');
  }
}

// ── 5 去书桌：三段过渡链 + 不带任务就不发 task ──────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk' });
  r.runTo(30);
  t.near(r.first('move'), D.idle, 0.15, 'move 在循环播满后才发');
  t.eq(r.engine.state, 'desk', '走到书桌 -> state=desk');
  t.eq(r.engine.currentClip, 'desk', '到书桌后播 desk 循环');
  t.near(r.first('enter', e => e.state === 'desk'), D.idle + TO_DESK, 0.2, 'enter:desk 时刻 = idle + 三段链');
  t.eq(r.log.filter(e => e.kind === 'task').length, 0, '不带任务 -> 一个 task 事件都不发');
}

// ── 6 任务只在书桌活着：进 desk 才 start ───────────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', task: 'douyin' });
  r.runTo(25);
  const start = r.log.filter(e => e.kind === 'task' && e.action === 'start');
  t.eq(start.length, 1, '到书桌 -> task:start douyin 只发一次');
  t.near(start[0]?.at / 1000, D.idle + TO_DESK, 0.25, 'task:start 与 enter:desk 同时');
  t.eq(start[0]?.name, 'douyin', 'start 的任务名');
  t.eq(r.engine.task, 'douyin', '引擎记住当前任务');
}

// ── 7 停下要立刻 tell 插件（fix3）+ 走回床上四段链 ──────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', task: 'douyin' });
  r.runTo(30); r.event({ type: 'rest' });
  r.runTo(60);
  const stop = r.log.filter(e => e.kind === 'task' && e.action === 'stop')[0];
  t.ok(stop != null, '「让她休息」-> task:stop douyin');
  if (BASELINE) {
    t.ok(stop.at / 1000 - 30 > 15, '基线：task:stop 要等走回床的整条链走完（晚 20 秒以上）',
      'delay=' + (stop.at / 1000 - 30).toFixed(1) + 's');
  } else {
    t.ok(stop.at / 1000 - 30 < 1, 'fix3: 下令后 1 秒内就停插件',
      'delay=' + (stop.at / 1000 - 30).toFixed(3) + 's');
  }
  t.eq(r.engine.state, 'idle', '走回床上 -> idle');
  const enterIdle = r.first('enter', e => e.state === 'idle' && e.at >= stop.at);
  const backMove = r.first('move', e => e.to === 'idle');
  if (BASELINE) {
    t.near(enterIdle, stop.at / 1000, 0.25, '基线：stop 与 enter:idle 同时（都在走回床之后）');
  }
  t.near(enterIdle, backMove + TO_BED, 0.4, '回床四段链 = 21 秒（走回床上才 enter:idle）');
  t.eq(r.engine.task, null, '回到床上后任务清空');
}

// ── 8 电脑前收到消息：只推镜，不切场景、不走位 ──────────────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', task: 'douyin' });
  r.runTo(28);
  const before = r.log.length;
  r.runTo(30); r.event({ type: 'message', id: 9 });
  t.eq(r.engine.cut, 'look', '电脑前收到消息 -> 推镜 look');
  t.eq(r.engine.state, 'desk', '电脑前收到消息不切场景');
  t.eq(r.log.slice(before).filter(e => e.kind === 'move').length, 0, '电脑前收到消息不走位');
  t.ok(!r.engine.requestCut('look'), '推镜进行中再请求推镜无效');
  r.engine.endCut(r.nowMs);
  t.eq(r.engine.cut, null, 'endCut 清掉推镜');
}

// ── 9 指令不能被吞（fix2）：已经在书桌，再下带任务的指令 ─────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk' });          // 先不带任务去书桌
  r.runTo(30); t.eq(r.engine.state, 'desk', '先到书桌');
  r.event({ type: 'desk', task: 'douyin' });        // 再下令刷抖音
  r.runTo(32);
  const starts = r.log.filter(e => e.kind === 'task' && e.action === 'start');
  if (BASELINE) {
    t.eq(starts.length, 0, '基线：带任务的指令被短路吃掉，0 个 task 事件');
  } else {
    t.eq(starts.length, 1, 'fix2: 带任务的指令即使在书桌也重新下发 task');
    t.eq(starts[0].name, 'douyin', 'fix2: 起来的是 douyin');
    t.near(starts[0].at / 1000, 30, 0.15, 'fix2: 立刻起，不用等循环');
  }
}

// ── 10 指令不能被吞（fix2）：过渡中下新指令，覆盖旧目标 ─────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', task: 'douyin' });
  r.runTo(30); r.event({ type: 'rest' });           // 31.7 开始往回走（21 秒）
  r.runTo(35); r.event({ type: 'desk', task: 'douyin' });  // 过渡中改主意
  r.runTo(90);
  const starts = r.log.filter(e => e.kind === 'task' && e.action === 'start' && e.at / 1000 >= 35);
  if (BASELINE) {
    t.eq(starts.length, 0, '基线：过渡中的新指令整条丢失（0 个 task:start）');
  } else {
    t.ok(starts.length >= 1, 'fix2: 过渡中新指令覆盖旧目标，最后仍到书桌刷抖音',
      'starts=' + JSON.stringify(starts.map(s => +(s.at / 1000).toFixed(2))));
    t.eq(r.engine.state, 'desk', 'fix2: 最终停在书桌');
    t.eq(r.engine.task, 'douyin', 'fix2: 任务真的起来了');
  }
}

// ── 11 cut 自愈（fix4）：页面定时器没回调也不能把指令永久挂死 ────────
{
  const r = rig();
  r.runTo(1.0); r.event({ type: 'desk' });
  r.runTo(2.0);
  t.ok(r.engine.requestCut('look'), '开始推镜');
  r.runTo(30);                                      // 页面 setTimeout 从此不再回调
  const moveAt = r.first('move');
  if (BASELINE) {
    t.eq(moveAt, null, '基线：cut 没人清 -> pendingAction 永久挂起，指令再也不执行');
    t.eq(r.engine.cut, 'look', '基线：cut 一直挂着');
  } else {
    t.ok(moveAt != null, 'fix4: cut 超时后自愈，挂起的指令被放行');
    t.near(moveAt, 2.0 + (Number(model.cutaways?.look?.ms) || 1400) / 1000, 0.15, 'fix4: cutUntil 到点即放行');
    t.eq(r.engine.cut, null, 'fix4: cut 已被清掉');
    t.eq(r.engine.state, 'desk', 'fix4: 指令最终执行了');
  }
}

// ── 12 空闲回归只对会话态生效：书桌是任务态，不会自己走 ─────────────
{
  const r = rig();
  r.runTo(0.5); r.event({ type: 'desk', task: 'douyin' });
  r.runTo(28); t.eq(r.engine.state, 'desk', '在书桌');
  r.runTo(90);                                       // 62 秒没人说话
  t.eq(r.engine.state, 'desk', '书桌不会被空闲回归带走');
  t.eq(r.engine.task, 'douyin', '刷抖音不会自己停');
  t.eq(r.log.filter(e => e.kind === 'auto').length, 0, '书桌不发 auto 事件');
  const idleIn = r.engine.diagnostics(r.nowMs).idleInMs;
  t.eq(idleIn, null, '书桌的 idleInMs 为 null（不适用空闲回归）');
}

// ── 13 内驱力下的令：页面得说得出「这动作是谁起的头」 ───────────────
// 她自己去窗边和他说「去窗边」在画面上是同一个动作，唯一能分辨的就是 source。
// 丢了 source，页面上就只能写「最近输入：window」，他分不清是脚本在跑还是她自己想去。
{
  const r = rig();
  r.runTo(0.5);
  r.event({ type: 'phone', source: 'self' });
  t.eq(r.engine.lastEvent?.source, 'self', 'source 一路留到 lastEvent（页面读它标「她自己想去的」）');
  const r2 = rig();
  r2.runTo(0.5);
  r2.event({ type: 'phone' });
  t.eq(r2.engine.lastEvent?.source, null, '没人标来源时就是 null，不冒充她自己想去的');
}

// ── 14 循环点不再 seek（2026-11-17）────────────────────────────────
// 老做法每播满一轮就 playClip 一次 → seek(0)：先盖冻帧、等 seeked 再揭开。
// 她看手机时「每二点四秒卡一卡、画面突然胀一下」就是这么来的。
// 现在循环交给 <video loop> 自己回绕，引擎靠「时间倒退」认循环点。
{
  const r = rig();
  r.runTo(0.5);
  const idleDur = model.clips.idle.at[1] - model.clips.idle.at[0];
  const seeksBefore = r.video.seeks;
  r.runTo(0.5 + idleDur * 2 - 0.3);              // 稳稳播满两轮
  t.ok(r.engine.loops >= 2, '循环两轮都数上了', 'loops=' + r.engine.loops);
  t.eq(r.video.seeks, seeksBefore, '两轮循环期间一次 seek 都没有（不再回零重播）');
  t.eq(r.engine.currentClip, 'idle', '循环中不会把自己切走');
}

// ── 过渡链卡住时的硬退出（出门素材缺文件 / 解码坏了） ──────────────
// engine 每帧看 video.duration()，素材读不出来就是 0 —— 她会永远卡在半路。
// abortSequence 是那段超时兜底唯一能用的刹车，必须只清链、不吞收尾回调。
{
  const r = rig().runTo(1);
  let done = 0;
  r.use();
  r.engine.startSequence(['grab'], () => { done += 1; });
  t.eq(r.engine.busy, true, '进了过渡链就 busy');
  t.eq(r.engine.abortSequence(), true, '有链时 abort 返回 true');
  t.eq(r.engine.busy, false, '硬退出后不再 busy（坏素材锁不死她）');
  t.eq(r.engine.sequence, null, '链清干净了');
  t.eq(done, 1, '收尾回调照跑一次，下一步还能接上');
  t.eq(r.engine.abortSequence(), false, '没链可退时返回 false');
  t.eq(done, 1, '不会重复回调');
}

process.exit(t.report() ? 1 : 0);