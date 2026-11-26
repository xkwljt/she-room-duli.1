// 时间线验证：同一份脚本，同时跑「改前（baseline/ 原始源码）」和「改后（she-fix/ 根目录）」，
// 把四个场景的关键时刻并排列出来。全部用假的 Date.now / 虚拟时钟驱动，不碰真实视频。
//
// 用法： node verify-timeline.mjs
import fs from 'node:fs';
import { Rig } from './test-harness.mjs';

async function load(base) {
  const eng = await import(`./${base}engine.mjs`);
  const cmd = await import(`./${base}commands.mjs`);
  const model = JSON.parse(fs.readFileSync(new URL(`./${base}model.json`, import.meta.url), 'utf8'));
  return { SheEngine: eng.SheEngine, parseCommand: cmd.parseCommand, toEvent: cmd.toEvent, model };
}
const BEFORE = await load('baseline/');
const AFTER = await load('');

// 用真实的人话走一遍 parseCommand，顺带把 fix5/fix6 也带进时间线。
const say = (rig, I, text) => {
  const parsed = I.parseCommand(text, I.model);
  const evt = I.toEvent(parsed);
  if (!evt) throw new Error('没听懂：' + text);
  rig.event(evt);
  return parsed;
};

// ── 场景 A：收到消息 -> 她回完 -> 放下手机 ─────────────────────────
function scenarioA(I) {
  const r = new Rig({ SheEngine: I.SheEngine, model: I.model }).start();
  r.script([
    { t: 1.0, do: g => g.event({ type: 'message', id: 1 }) },
    { t: 3.0, do: g => g.event({ type: 'outbound', id: 2 }) },
  ]);
  r.runTo(90);
  return {
    enterPhone: r.first('enter', e => e.state === 'phone'),
    auto: r.first('auto'),
    log: r.log,
  };
}

// ── 场景 A2：她已经举着手机，连发两条 ──────────────────────────────
function scenarioA2(I) {
  const r = new Rig({ SheEngine: I.SheEngine, model: I.model }).start();
  r.script([
    { t: 1.0, do: g => g.event({ type: 'message', id: 1 }) },
    { t: 12.0, do: g => g.event({ type: 'outbound', id: 2 }) },
    { t: 13.0, do: g => g.event({ type: 'outbound', id: 3 }) },
  ]);
  r.runTo(90);
  return { enterPhone: r.first('enter', e => e.state === 'phone'), auto: r.first('auto'), log: r.log };
}

// ── 场景 B：去书桌刷抖音，然后让她休息 ────────────────────────────
function scenarioB(I) {
  const r = new Rig({ SheEngine: I.SheEngine, model: I.model }).start();
  r.script([
    { t: 0.5, do: g => say(g, I, '打开电脑看会抖音吧') },
    { t: 30.0, do: g => say(g, I, '让她休息') },
  ]);
  r.runTo(90);
  const stop = r.log.filter(e => e.kind === 'task' && e.action === 'stop')[0];
  const start = r.log.filter(e => e.kind === 'task' && e.action === 'start')[0];
  return {
    enterDesk: r.first('enter', e => e.state === 'desk'),
    startAt: start ? start.at / 1000 : null,
    stopAt: stop ? stop.at / 1000 : null,
    enterIdle: r.first('enter', e => e.state === 'idle' && e.at / 1000 > 30),
    log: r.log,
  };
}

// ── 场景 D：人已经在书桌前，再说一次「打开电脑看会抖音吧」 ──────────
function scenarioD(I) {
  const r = new Rig({ SheEngine: I.SheEngine, model: I.model }).start();
  r.script([
    { t: 0.5, do: g => say(g, I, '看看电脑') },        // 只到书桌，不带任务
    { t: 30.0, do: g => say(g, I, '打开电脑看会抖音吧') },  // 带任务的新指令
  ]);
  r.runTo(60);
  const starts = r.log.filter(e => e.kind === 'task' && e.action === 'start');
  return {
    enterDesk: r.first('enter', e => e.state === 'desk'),
    starts: starts.map(s => s.at / 1000),
    task: r.engine.task,
    state: r.engine.state,
    log: r.log,
  };
}

// ── 场景 E：30 秒说休息，33 秒又说要看抖音（过渡中改主意） ─────────
function scenarioE(I) {
  const r = new Rig({ SheEngine: I.SheEngine, model: I.model }).start();
  r.script([
    { t: 0.5, do: g => say(g, I, '打开电脑看会抖音吧') },
    { t: 30.0, do: g => say(g, I, '让她休息') },
    { t: 33.0, do: g => say(g, I, '打开电脑看会抖音吧') },
  ]);
  r.runTo(140);
  const starts = r.log.filter(e => e.kind === 'task' && e.action === 'start' && e.at / 1000 >= 33);
  return { starts: starts.map(s => s.at / 1000), state: r.engine.state, task: r.engine.task, log: r.log };
}

// ── 场景 C（fix4 的现场）：推镜的页面定时器再也不回调 ───────────────
function scenarioC(I) {
  const r = new Rig({ SheEngine: I.SheEngine, model: I.model }).start();
  r.script([
    { t: 1.0, do: g => say(g, I, '看看电脑') },
    { t: 2.0, do: g => g.engine.requestCut('look') },
  ]);
  r.runTo(60);
  return { move: r.first('move'), state: r.engine.state, cut: r.engine.cut, log: r.log };
}

const A = scenarioA(BEFORE), A2 = scenarioA2(BEFORE), B = scenarioB(BEFORE),
      D = scenarioD(BEFORE), E = scenarioE(BEFORE), C = scenarioC(BEFORE);
const a = scenarioA(AFTER), a2 = scenarioA2(AFTER), b = scenarioB(AFTER),
      d = scenarioD(AFTER), e = scenarioE(AFTER), c = scenarioC(AFTER);

const f2 = (v) => (v == null ? '—' : v.toFixed(2));
const rows = [];
const add = (scene, metric, before, after, verdict) => rows.push({ scene, metric, before, after, verdict });

// A：从「收到消息」算 -> 从「她说完了」算
add('A 收到消息→回完→放下', 'enter:phone 时刻', f2(A.enterPhone), f2(a.enterPhone), a.enterPhone > 10 ? '✓ 举起手机本身就要 10.9s' : '✗');
add('A 收到消息→回完→放下', 'enter:phone→放下（举手时长）', f2(A.auto - A.enterPhone), f2(a.auto - a.enterPhone),
  a.auto - a.enterPhone >= 3.95 ? '✓ 举满 idleAfterMs=4s' : '✗ 举手时长 < 4s');
add('A 收到消息→回完→放下', '最后一条 outbound→放下', f2(A.auto - 3.0), f2(a.auto - 3.0),
  (a.auto - 3.0) >= 3.95 ? '✓ 不早于 4s' : '✗');
add('A 收到消息→回完→放下', 'auto 时刻', f2(A.auto), f2(a.auto), a.auto > A.auto ? '✓ 比改前晚 ' + (a.auto - A.auto).toFixed(2) + 's' : '✗');

// A2：连发两条，从最后一条算
add('A2 连发两条 outbound', 'auto − 最后一条 outbound', f2(A2.auto - 13.0), f2(a2.auto - 13.0),
  Math.abs((a2.auto - 13.0) - 4.0) <= 0.15 ? '✓ 最后一条之后 4.00s' : '✗');

// B：去书桌 + 停下立刻告诉插件
add('B 去书桌 / 让她休息', 'enter:desk 时刻', f2(B.enterDesk), f2(b.enterDesk), Math.abs(b.enterDesk - B.enterDesk) < 0.05 ? '✓ 过渡链未变（18.9s）' : '✗');
add('B 去书桌 / 让她休息', 'task:start douyin 时刻', f2(B.startAt), f2(b.startAt), '✓');
add('B 去书桌 / 让她休息', '「休息」→ task:stop 间隔', f2(B.stopAt - 30.0), f2(b.stopAt - 30.0),
  (b.stopAt - 30.0) < 1 ? '✓ < 1s（改前要等走回床的整条链）' : '✗');
add('B 去书桌 / 让她休息', 'enter:idle 时刻', f2(B.enterIdle), f2(b.enterIdle), '✓');

// D：已经在书桌，带任务的新指令不能被吞
add('D 已在书桌再下带任务指令', 'task:start 个数（30s 之后）', String(D.starts.length), String(d.starts.length),
  d.starts.length >= 1 ? '✓ 必须产生 task:start' : '✗ 指令被吞');
add('D 已在书桌再下带任务指令', 'task:start 时刻', D.starts.length ? f2(D.starts[0]) : '—', d.starts.length ? f2(d.starts[0]) : '—',
  d.starts.length && Math.abs(d.starts[0] - 30) < 0.2 ? '✓ 立刻起' : (d.starts.length ? '~ 起了但要等循环' : '✗'));
add('D 已在书桌再下带任务指令', '结束时 state / task', D.state + ' / ' + D.task, d.state + ' / ' + d.task, d.state === 'desk' && d.task === 'douyin' ? '✓' : '✗');

// E：过渡中改主意
add('E 休息后 3 秒改主意', 'task:start（33s 之后）个数', String(E.starts.length), String(e.starts.length),
  e.starts.length >= 1 ? '✓ 后一条指令没被吞' : '✗ 整条丢失');
add('E 休息后 3 秒改主意', 'task:start 时刻', E.starts.length ? f2(E.starts[0]) : '—', e.starts.length ? f2(e.starts[0]) : '—', '✓');
add('E 休息后 3 秒改主意', '最终 state / task', E.state + ' / ' + E.task, e.state + ' / ' + e.task, e.state === 'desk' && e.task === 'douyin' ? '✓ 到书桌并开了插件' : '✗');

// C：cut 自愈
add('C 推镜定时器不回调', '上一条指令被放行时刻', f2(C.move), f2(c.move), c.move != null ? '✓ cut 超时自愈' : '✗ 永久挂起');
add('C 推镜定时器不回调', '60s 后 cut / state', String(C.cut) + ' / ' + C.state, String(c.cut) + ' / ' + c.state, c.cut === null && c.state === 'desk' ? '✓' : '✗');

const pad = (s, n) => { s = String(s); const w = [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0); return s + ' '.repeat(Math.max(0, n - w)); };
const widths = { scene: 24, metric: 26, before: 8, after: 8 };
console.log('');
console.log(pad('场景', widths.scene) + ' ' + pad('指标', widths.metric) + ' ' + pad('改前', widths.before) + ' ' + pad('改后', widths.after) + ' 断言');
console.log('-'.repeat(110));
for (const r of rows) {
  console.log(pad(r.scene, widths.scene) + ' ' + pad(r.metric, widths.metric) + ' ' + pad(r.before, widths.before) + ' ' + pad(r.after, widths.after) + ' ' + r.verdict);
}
console.log('-'.repeat(110));

const bad = rows.filter(r => r.verdict.startsWith('✗'));
console.log('');
console.log('时间线：' + rows.length + ' 项断言，' + (rows.length - bad.length) + ' 通过，' + bad.length + ' 失败');
if (bad.length) for (const r of bad) console.log('  ✗ ' + r.scene + ' / ' + r.metric + '（改前 ' + r.before + '，改后 ' + r.after + '）');

// 附：A 场景改前/改后的完整事件线（看清"举起来 0.1 秒就放下"）
const brief = (log) => log.filter(e => ['enter', 'move', 'auto', 'task', 'cut'].includes(e.kind))
  .map(e => (e.at / 1000).toFixed(3) + ' ' + e.kind + (e.state ? ':' + e.state : '') + (e.action ? '.' + e.action + (e.name ? '(' + e.name + ')' : '') : '') + (e.to ? '->' + e.to : ''))
  .join('  |  ');
console.log('');
console.log('A 改前：' + brief(A.log));
console.log('A 改后：' + brief(a.log));
console.log('B 改前：' + brief(B.log));
console.log('B 改后：' + brief(b.log));
console.log('E 改前：' + brief(E.log));
console.log('E 改后：' + brief(e.log));

process.exit(bad.length ? 1 : 0);
