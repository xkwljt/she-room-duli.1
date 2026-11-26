// 桌宠动作巡检：把 petLink.act.catalog 里每一条「她真能说出口的口令」挨个说一遍，
// 看桌宠是不是真的进了那个 mode、播的是哪段动画、做完有没有自己退出来。
//
// 为什么需要：catalog 是写给她看的「动作含义表」，词表在 pet-intent 里，真执行在 dsh-pet。
// 这三处任何一处对不上，表现都是「她说做了，其实没做」——上个月就踩过一次
// （回执说「做了一下」，画面停在待机呼吸）。所以要并发采样，动作做完就查是查不到的。
//
// 用法：node verify-pet-acts.mjs [关键字]
// 前提：她已经出门（carrier.at === 'desk'），桌宠在线。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.SHE_BASE || 'http://127.0.0.1:8790';
const ONLY = process.argv[2] || '';
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const CATALOG = (model.petLink?.act?.catalog || []).filter((c) => c && c.say);

async function health() {
  const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(4000) });
  return r.json();
}

async function say(text) {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/api/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, source: 'user' }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({}));
  return { ...j, tookMs: Date.now() - t0 };
}

// 并发采样：动作只有 4 秒，串行「发完再查」永远只看到待机。
function startSampler() {
  const modes = [];
  const anims = [];
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const h = await health();
      const snap = h.pet?.snap || {};
      if (snap.mode && modes[modes.length - 1] !== snap.mode) modes.push(snap.mode);
      if (snap.animation && anims[anims.length - 1] !== snap.animation) anims.push(snap.animation);
    } catch { /* 忽略单拍失败 */ }
    if (!stopped) setTimeout(tick, 120);
  };
  tick();
  return { stop() { stopped = true; }, modes, anims };
}

const h0 = await health();
if (h0.carrier?.at !== 'desk') {
  console.log(`[!] 她现在不在桌面（carrier.at=${h0.carrier?.at}），先让她出门：`);
  console.log('    POST /api/command {"text":"我要出门，去你屏幕上玩","source":"user"}');
  process.exit(2);
}
if (h0.pet?.lastError) console.log(`[!] 桌宠 lastError=${h0.pet.lastError}`);

const cases = ONLY ? CATALOG.filter((c) => c.say.includes(ONLY) || c.mode.includes(ONLY)) : CATALOG;
console.log(`桌宠动作 ${cases.length} 条 · pet=${h0.pet?.base}`);

let pass = 0, fail = 0;
for (const c of cases) {
  // 上一条的退出动作可能还在收尾（holdMs 4.2s + 退出一步），等它回到待机再发下一条。
  for (let i = 0; i < 40; i += 1) {
    const h = await health();
    if (!h.pet?.acting) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const s = startSampler();
  const r = await say(c.say);
  await new Promise((res) => setTimeout(res, 400));
  s.stop();
  const hit = s.modes.includes(c.mode);
  if (hit) pass += 1; else fail += 1;
  console.log(`\n${hit ? '  ok ' : '  FAIL'} ${c.mode}（${c.group}）说「${c.say}」`);
  console.log(`       桌宠实际 mode：${s.modes.join(' > ') || '(没动)'}   动画：${s.anims.join(' / ') || '-'}`);
  console.log(`       回执：${r.flow || r.error || '-'} ${r.pet || ''} ${r.tookMs}ms`);
}

console.log(`\n合计 ${pass + fail} 条 / ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
