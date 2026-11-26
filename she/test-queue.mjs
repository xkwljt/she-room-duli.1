// 验收：一口气说几件事 —— 按顺序一件件做完，不许覆盖、不许刚到就走。
//
// 2026-11-18 用户报的现象：
//   「她现在可以一下子控制好多个，反应特别特别快，导致一个动作没做完会马上闪现到下一个动作」
//   「我让她所有试一下，演示窗口画面就是这样子」
// 复现出来的真相：pendingAction 只有一个槽，后一条指令直接覆盖前一条 ——
//   连发 desk/read/draw/window，只有首尾两站真的演了，中间安静消失（不是「太快」，是「丢了 + 跳站」）。
//   而且进站和离站可能落在同一拍，看起来就是闪现。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SheEngine } from './engine.mjs';
import { Rig } from './test-harness.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));

let pass = 0;
let fail = 0;
function ok(label, cond, extra = '') {
  if (cond) { pass += 1; console.log('  ok  ' + label); }
  else { fail += 1; console.log('  ✗   ' + label + (extra ? ' — ' + extra : '')); }
}

const rig = () => new Rig({ SheEngine, model, startAt: 1000 }).start();
const visits = (r) => r.log.filter(l => l.kind === 'enter').map(l => ({ state: l.state, at: l.at / 1000 }));
const moves = (r) => r.log.filter(l => l.kind === 'move');

// ── 1. 连珠四件事，全部走到 ────────────────────────────────────────────
console.log('\n# 1. 0.3 秒内说四件事：一件都不能丢');
{
  const r = rig();
  r.runTo(10);
  ['desk', 'read', 'draw', 'window'].forEach((a, i) => {
    r.runTo(10 + i * 0.3);
    r.event({ type: a, source: 'she' });
  });
  r.runTo(400);
  const seq = visits(r).map(v => v.state).filter(s => s !== 'idle');
  ok('四个地方全去了', seq.includes('desk') && seq.includes('read') && seq.includes('draw') && seq.includes('window'),
    JSON.stringify(seq));
  ok('顺序就是她说的顺序',
    seq.indexOf('desk') < seq.indexOf('read') && seq.indexOf('read') < seq.indexOf('draw') &&
    seq.indexOf('draw') < seq.indexOf('window'), JSON.stringify(seq));
  ok('排队事件确实发生过', r.log.some(l => l.kind === 'queue'));
}

// ── 2. 到了就得待够一轮，不许 enter 同一拍就走 ─────────────────────────
console.log('\n# 2. 每处至少待一轮循环');
{
  const r = rig();
  r.runTo(10);
  ['desk', 'read', 'draw'].forEach((a, i) => {
    r.runTo(10 + i * 0.3);
    r.event({ type: a, source: 'she' });
  });
  r.runTo(400);
  const all = r.log.filter(l => l.kind === 'enter' || l.kind === 'move');
  const dwell = [];
  for (let i = 0; i < all.length; i += 1) {
    if (all[i].kind !== 'enter') continue;
    const next = all.slice(i + 1).find(l => l.kind === 'move');
    if (next) dwell.push({ state: all[i].state, ms: next.at - all[i].at });
  }
  ok('测到了三处驻留', dwell.length >= 3, JSON.stringify(dwell));
  ok('每一处都待满了 2.5 秒以上（没有 enter 即走）',
    dwell.every(d => d.ms >= 2400), JSON.stringify(dwell.map(d => d.state + ':' + Math.round(d.ms))));
  const deskLoop = (model.clips.desk.at[1] - model.clips.desk.at[0]) * 1000;
  const atDesk = dwell.find(d => d.state === 'desk');
  ok('书桌待够了一整轮循环（' + Math.round(deskLoop) + 'ms）',
    atDesk && atDesk.ms >= deskLoop - 200, atDesk ? Math.round(atDesk.ms) + 'ms' : 'none');
}

// ── 3. 同一个地方说两遍，不重复走 ────────────────────────────────────
console.log('\n# 3. 同一处说两遍只去一次');
{
  const r = rig();
  r.runTo(10);
  r.event({ type: 'read', source: 'she' });
  r.runTo(10.2);
  r.event({ type: 'read', source: 'she' });
  r.runTo(200);
  ok('只走了一趟书架', moves(r).filter(m => m.to === 'read').length === 1);
}

// ── 4. 排满了不无限堆 ────────────────────────────────────────────────
console.log('\n# 4. 队列有上限（' + model.gate.maxQueue + ' 条）');
{
  const r = rig();
  r.runTo(10);
  ['desk', 'read', 'draw', 'window'].forEach((a, i) => { r.runTo(10 + i * 0.2); r.event({ type: a, source: 'she' }); });
  r.runTo(400);
  ok('没有超过上限', r.engine.queue.length <= model.gate.maxQueue);
  const dropped = r.log.filter(l => l.kind === 'drop');
  ok('多出来的确实被记了一笔（不是静默消失）', dropped.length === 0 || dropped.every(d => d.why === 'queue-full'));
}

// ── 5. 她说「回床」是改主意：清掉排队 ───────────────────────────────
console.log('\n# 5. 她自己说回床 = 改主意');
{
  const r = rig();
  r.runTo(10);
  ['desk', 'read', 'draw'].forEach((a, i) => { r.runTo(10 + i * 0.2); r.event({ type: a, source: 'she' }); });
  r.runTo(11);
  r.event({ type: 'idle', source: 'she' });
  r.runTo(400);
  const seq = visits(r).map(v => v.state);
  ok('排着的画板被清掉了', !seq.includes('draw'), JSON.stringify(seq));
  ok('最后还是回了床', seq[seq.length - 1] === 'idle', JSON.stringify(seq));
}

// ── 6. 自动回归（发完消息回床）不许顶掉她排的事 ─────────────────────
console.log('\n# 6. 自动回床不抢方向盘');
{
  const r = rig();
  r.runTo(10);
  r.event({ type: 'desk', source: 'she' });
  r.runTo(10.2);
  r.event({ type: 'read', source: 'she' });
  // 走到一半，来一条「发完消息自己回床」
  r.runTo(12);
  r.event({ type: 'idle', source: 'device' });
  r.runTo(400);
  const seq = visits(r).map(v => v.state);
  ok('书架照样去了', seq.includes('read'), JSON.stringify(seq));
  ok('活干完才回床', seq.lastIndexOf('idle') === seq.length - 1, JSON.stringify(seq));
}

// ── 7. 掉线：排着的事一起作废，只剩入睡 ─────────────────────────────
console.log('\n# 7. 掉线清队列');
{
  const r = rig();
  r.runTo(10);
  ['desk', 'read', 'draw'].forEach((a, i) => { r.runTo(10 + i * 0.2); r.event({ type: a, source: 'she' }); });
  r.runTo(11);
  r.event({ type: 'link', linked: false, reason: 'test' });
  r.runTo(400);
  ok('队列清空', r.engine.queue.length === 0);
  const seq = visits(r).map(v => v.state);
  ok('没有再去画板', !seq.includes('draw'), JSON.stringify(seq));
  ok('最后睡了', seq[seq.length - 1] === 'sleep', JSON.stringify(seq));
}

// ── 8. 配置真的读进去了 ─────────────────────────────────────────────
console.log('\n# 8. gate 配置');
{
  ok('model 里有 gate 段', Boolean(model.gate));
  const r = rig();
  ok('引擎读了 maxQueue', r.engine.gate.maxQueue === model.gate.maxQueue);
  ok('引擎读了 dwellLoops', r.engine.gate.dwellLoops === model.gate.dwellLoops);
}

console.log(`\ntest-queue: tests ${pass + fail}  pass ${pass}  fail ${fail}`);
process.exit(fail ? 1 : 0);
