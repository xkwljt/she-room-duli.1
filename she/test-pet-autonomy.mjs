/**
 * 桌面自主驱动测试：能不能动、该不该动、动完记不记得。
 *   node test-pet-autonomy.mjs
 *
 * 这份测试盯的是「规则落地」，不是「规则好看」：
 *   · 她说不出理由的那次，必须一次都不演（宁可不动）。
 *   · 演失败的那次不算「演过」，不占额度、不进防重复队列。
 *   · 心情冷了会回落、被冷落会掉 —— 否则「闷」这个需求永远起不来。
 */
import { createAutonomy, weatherKey, classifyHim, AUTONOMY_DEFAULTS, explainContext } from './pet-autonomy.mjs';
import { loadCatalog } from './pet-actions.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

let pass = 0; let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
};

const catalog = loadCatalog();

// ── 1. 天气文字 → 机器词 ───────────────────────────────────────────
console.log('\n[1] 天气翻译（闸门只认机器词，真实天气是给人看的一句话）');
ok('晴 → clear', weatherKey('外面实际是晴，18.3℃') === 'clear', weatherKey('外面实际是晴，18.3℃'));
ok('小雨 → rain', weatherKey('外面实际是小雨，12℃') === 'rain');
ok('飘雪 → snow', weatherKey('外面实际是多云转飘雪，-2℃') === 'snow');
ok('晴 + 33℃ → hot（热天比「晴」更要紧）', weatherKey('外面实际是晴，33.4℃') === 'hot');
ok('-5℃ → cold', weatherKey('外面实际是晴，-5℃') === 'cold');
ok('没文字 → null（不猜）', weatherKey('') === null && weatherKey(null) === null);
ok('认不出的天气 → null 而不是乱给一个', weatherKey('外面实际是沙尘暴') === null, String(weatherKey('外面实际是沙尘暴')));

// ── 2. 他的语气 → 事件 ────────────────────────────────────────────
console.log('\n[2] 他说的话算哪种事件（认不出就不猜）');
ok('「你好可爱」→ praised', classifyHim('你好可爱') === 'praised');
ok('「闭嘴」→ scolded', classifyHim('闭嘴') === 'scolded');
ok('「在吗」→ greet', classifyHim('在吗') === 'greet');
ok('「送你个东西」→ gift', classifyHim('送你个东西') === 'gift');
ok('「今天股票跌了」→ 不猜（null）', classifyHim('今天股票跌了') === null, String(classifyHim('今天股票跌了')));
ok('空话 → null', classifyHim('   ') === null);

// ── 3. 心情：会被事件推动，也会自己回落 ───────────────────────────
console.log('\n[3] 心情');
{
  let t = new Date('2026-11-21T15:00:00').getTime();
  const a = createAutonomy({ catalog, clock: () => t, play: async () => ({ ok: true }) });
  const m0 = a.status().mood;
  a.note('praised'); const m1 = a.status().mood;
  a.note('scolded'); const m2 = a.status().mood;
  ok('被夸会涨', m1 > m0, `${m0}→${m1}`);
  ok('挨骂会掉', m2 < m1, `${m1}→${m2}`);
  ok('挨骂掉得比被夸涨得多（坏话更重）', (m1 - m0) < (m1 - m2), `+${m1 - m0} / -${m1 - m2}`);
  t += 3 * 60 * 60_000;   // 三小时后
  const m3 = a.status().mood;
  ok('三小时没人理，心情会往平静回落', Math.abs(m3 - AUTONOMY_DEFAULTS.moodHome) < Math.abs(m2 - AUTONOMY_DEFAULTS.moodHome) + 1, `${m2}→${m3}`);
  a.note('ignored');
  ok('被冷落会再掉一点', a.status().mood < m3);
}

// ── 4. 不该动的时候一次都不动 ─────────────────────────────────────
console.log('\n[4] 不该动就不动');
{
  let t = new Date('2026-11-21T15:00:00').getTime();
  const played = [];
  const a = createAutonomy({ catalog, clock: () => t, play: async (c) => { played.push(c); return { ok: true }; } });
  const r1 = await a.tick({ carrier: 'room', idleSec: 3600, energy: 80, weather: 'clear' });
  ok('她在屋里时不动（那具身体归 drive 管）', r1.acted === false && r1.skip === 'not-on-desk', r1.skip);
  const r2 = await a.tick({ carrier: 'desk', idleSec: 5, energy: 80, weather: 'clear' });
  ok('他刚说完话不到 45 秒，不自己跑去玩', r2.acted === false && r2.skip === 'not-alone', r2.skip);
  ok('这两次一次都没真演', played.length === 0, played.join(','));
  const r3 = await a.tick({ carrier: 'desk', idleSec: 1800, energy: 80, weather: 'clear' });
  ok('安静半小时以后，她会自己动一下', r3.acted === true && !!r3.clip, JSON.stringify(r3));
  ok('动之前说得出理由（why 非空且带逗号）', typeof r3.why === 'string' && r3.why.includes('，'), r3.why);
}

// ── 5. 演失败了不算演过 ───────────────────────────────────────────
console.log('\n[5] 没演成就当没发生');
{
  let t = new Date('2026-11-21T15:00:00').getTime();
  const a = createAutonomy({ catalog, clock: () => t, play: async () => ({ ok: false, error: 'pet-unreachable' }) });
  const r = await a.tick({ carrier: 'desk', idleSec: 1800, energy: 80, weather: 'clear' });
  ok('播放失败如实报错', r.acted === false && r.skip === 'play-failed' && r.error === 'pet-unreachable', JSON.stringify(r));
  ok('不占这一小时的额度', a.status().hourCount === 0, String(a.status().hourCount));
  ok('没进防重复队列（下次还能演同一条）', a.status().recentClips.length === 0);
  ok('失败记成一条 error 事件', a.status().events.includes('error'));
}

// ── 6. 演过之后：额度、记账、处境里说得出口 ────────────────────────
console.log('\n[6] 演过之后');
{
  let t = new Date('2026-11-21T15:00:00').getTime();
  const played = [];
  const a = createAutonomy({ catalog, clock: () => t, play: async (c) => { played.push(c); return { ok: true }; } });
  const r = await a.tick({ carrier: 'desk', idleSec: 1800, energy: 80, weather: 'clear' });
  ok('演了', r.acted === true);
  ok('记进「演过」队列', a.status().recentClips.includes(r.clip));
  ok('额度 +1', a.status().hourCount === 1, String(a.status().hourCount));
  const line = a.senseLine();
  ok('处境里那句话以「我」开头（桥接 recent 只收这个）', line.startsWith('我'), line);
  ok('处境里是她自己那句 tell，不是动作名', line.includes(r.clip) === false, line);
  // 2026-11-22：回屋以后这句话得说清是哪具身体做的，不然屋里那具会当成自己的事。
  const atRoom = a.senseLine(undefined, { at: 'room' });
  ok('回屋后补「在桌面上」（两具身体不混）', atRoom.includes('在桌面上'), atRoom);
  ok('还在桌面上时不啰嗦地点（说「在桌面上」是废话）',
    !a.senseLine(undefined, { at: 'desk' }).includes('在桌面上'), a.senseLine(undefined, { at: 'desk' }));
  t += 10 * 60_000;
  ok('十分钟后这句话自己过期', a.senseLine() === '', a.senseLine());
}

// ── 7. 额度用完就停手 ─────────────────────────────────────────────
console.log('\n[7] 额度');
{
  let t = new Date('2026-11-21T15:00:00').getTime();
  const played = [];
  const a = createAutonomy({
    catalog, clock: () => t,
    play: async (c) => { played.push(c); return { ok: true }; }
  });
  for (let i = 0; i < 12; i += 1) {
    await a.tick({ carrier: 'desk', idleSec: 1800, energy: 90, weather: 'clear' });
    t += 80_000;   // 攒够间隔，只让额度挡
  }
  ok('一小时最多 6 次', played.length === 6, `${played.length} 次`);
  const r = await a.tick({ carrier: 'desk', idleSec: 1800, energy: 90, weather: 'clear' });
  ok('用完以后明确说「额度用完了」', r.acted === false && r.skip === 'budget', r.skip);
  t += 61 * 60_000;   // 跨到下个钟点
  const r2 = await a.tick({ carrier: 'desk', idleSec: 1800, energy: 90, weather: 'clear' });
  ok('跨到下一个钟点额度清零，又能动了', r2.acted === true, JSON.stringify(r2));
}

// ── 8. 深夜：安静，不是把白天那套照搬 ─────────────────────────────
console.log('\n[8] 深夜节奏');
{
  let t = new Date('2026-11-22T02:30:00').getTime();
  const played = [];
  const a = createAutonomy({ catalog, clock: () => t, play: async (c) => { played.push(c); return { ok: true }; } });
  for (let i = 0; i < 10; i += 1) {
    await a.tick({ carrier: 'desk', idleSec: 1800, energy: 70, weather: 'clear' });
    t += 80_000;
  }
  ok('凌晨两小时里最多 2 次（不是白天的 6 次）', played.length <= 2, `${played.length} 次：${played.join(',')}`);
}

// ── 9. 上下文摘要（排障用，不参与判定） ───────────────────────────
console.log('\n[9] 上下文摘要');
{
  const line = explainContext({ now: new Date('2026-11-21T07:30:00'), energy: 0.6, idleSec: 900 });
  ok('摘要里有时间/季节/饭点/精力', /7时/.test(line) && /秋/.test(line) && /早饭点/.test(line) && /精力60/.test(line), line);
}

// ── 10. 文档不能跟配置漂移 ─────────────────────────────────────────
// 语义表改一条、文档没重新生成，那份「每个动作都写清了含义」的文档就开始骗人。
// 所以把 gen-actions-doc --check 挂在这里：跑全套回归就等于核对了文档。
console.log('\n[10] 文档与配置一致');
{
  const r = spawnSync(process.execPath, ['gen-actions-doc.mjs', '--check'], { cwd: ROOT, encoding: 'utf8' });
  ok('动作语义文档没有漂移', r.status === 0, (r.stderr || r.stdout || '').trim().split('\n').pop());
  const doc = fs.readFileSync(path.join(ROOT, '动作语义与自主触发规则.md'), 'utf8');
  ok('文档里有全量动作名（106 条不抽样子）',
    catalog.actions.every((a) => doc.includes(a.clip)), 
    catalog.actions.filter((a) => !doc.includes(a.clip)).map((a) => a.clip).join(','));
  ok('文档写了「不适用场景」（每条动作都有）', doc.includes('不适用场景'));
  ok('文档写了「自己想让他感觉到」那句话', doc.includes('她想让他感觉到'));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
