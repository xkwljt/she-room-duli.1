// 演示页一致性巡检：把「她-离线演示.html」当成唯一参考标准，逐条对真实房间下发同一句话，
// 看她走过的片段序列、落点状态，是否和演示页里那条路线一致。
//
// 为什么要这个：演示页是「按按钮就该这样」的确定性版本；真实房间多了排队、精力分支、
// 意愿审查、自动回床、cutaway 一堆东西，最容易出的问题是「点按钮会走，说一句话不走」
// 或者「走一半卡在 busy」。这些只有真跑一遍才看得出来。
//
// 用法（需要 8790 在跑，且有一个演出页连着）：
//   node verify-demo-parity.mjs            # 全量
//   node verify-demo-parity.mjs window     # 只跑名字里带 window 的用例
//
// 输出每条用例的：实际片段序列 / 期望序列 / 落点 / 耗时 / 结论。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.SHE_BASE || 'http://127.0.0.1:8790';
const ONLY = process.argv[2] || '';

const demoPath = path.join(ROOT, '她-离线演示.html');
const demoHtml = fs.readFileSync(demoPath, 'utf8');
const start = demoHtml.indexOf('{\n  "clips"');
let depth = 0, end = -1;
for (let i = start; i < demoHtml.length; i += 1) {
  const c = demoHtml[i];
  if (c === '{') depth += 1;
  else if (c === '}') { depth -= 1; if (!depth) { end = i + 1; break; } }
}
const DEMO = JSON.parse(demoHtml.slice(start, end));
const STATES = DEMO.states;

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

// 采样：每 200ms 记一次 (state, clip)。用状态+片段去重，得到她「真正走过的片段顺序」。
function startSampler() {
  const seen = [];
  let lastKey = '';
  let lastT = -1;
  let frozenSince = 0;
  let maxFreeze = 0;
  let maxFreezeClip = '';
  const timer = setInterval(async () => {
    try {
      const h = await health();
      const p = h.player || {};
      const key = `${p.state || '?'}|${p.clip || '?'}`;
      if (key !== lastKey) {
        seen.push({ state: p.state, clip: p.clip, at: Date.now() });
        lastKey = key;
        frozenSince = Date.now();
        lastT = p.t;
      } else if (typeof p.t === 'number') {
        // 画面真的在动就不会冻结；同一片段 t 不动超过 3 秒就是卡了。
        if (Math.abs(p.t - lastT) > 0.01) { lastT = p.t; frozenSince = Date.now(); }
        else if (frozenSince && Date.now() - frozenSince > maxFreeze) {
          maxFreeze = Date.now() - frozenSince;
          maxFreezeClip = p.clip;
        }
      }
    } catch { /* 服务短暂不可用，忽略这一拍 */ }
  }, 200);
  return {
    stop() { clearInterval(timer); },
    result() { return { seen, maxFreeze, maxFreezeClip }; },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等落到目标状态，并稳定 holdMs（片段不再变）。 */
async function waitArrive(target, holdMs = 2500, timeoutMs = 45000) {
  const t0 = Date.now();
  let stableSince = 0;
  let lastKey = '';
  while (Date.now() - t0 < timeoutMs) {
    const h = await health();
    const p = h.player || {};
    const key = `${p.state}|${p.clip}`;
    if (p.state === target && key === lastKey) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= holdMs) return { ok: true, player: p, at: Date.now() };
    } else if (p.state === target) {
      lastKey = key;
      stableSince = Date.now();
    } else {
      stableSince = 0;
      lastKey = '';
    }
    await sleep(200);
  }
  const h = await health();
  return { ok: false, player: h.player || {}, at: Date.now() };
}

function seqText(seen) {
  const out = [];
  for (const s of seen) {
    const k = `${s.state}/${s.clip}`;
    if (out[out.length - 1] !== k) out.push(k);
  }
  return out;
}

// ── 用例：每条就是「他对她说的一句话」+ 演示页里对应的落点与路线 ──────────────
// path 允许写成数组的数组：多个可能分支里命中一个即算对（看电脑分开心/犹豫）。
const CASES = [
  {
    name: 'idle->window 去窗边',
    from: 'idle',
    say: '去窗边看看外面',
    target: 'window',
    paths: [[...(DEMO.paths['idle->window'] || [])]],
  },
  {
    name: 'window->idle 从窗边回来',
    from: 'window',
    say: '回来吧，回床上躺着',
    target: 'idle',
    paths: [['window_out']],
  },
  {
    name: 'idle->read 去看书',
    from: 'idle',
    say: '我想看书，去书架拿一本',
    target: 'read',
    paths: [['read_in']],
  },
  {
    name: 'read->idle 合书回床',
    from: 'read',
    say: '不看了，回床上躺会儿',
    target: 'idle',
    paths: [['read_out']],
  },
  {
    name: 'idle->draw 去画画',
    from: 'idle',
    say: '去画板前画一张',
    target: 'draw',
    paths: [['draw_in']],
  },
  {
    name: 'draw->idle 收笔回床',
    from: 'draw',
    say: '画完了，收笔回床',
    target: 'idle',
    paths: [['draw_out']],
  },
  {
    name: 'idle->desk 去电脑前（开心或犹豫）',
    from: 'idle',
    say: '坐到电脑前开机吧',
    target: 'desk',
    paths: [
      [...(DEMO.paths['idle->desk@happy'] || [])],
      [...(DEMO.paths['idle->desk@reluctant'] || [])],
    ],
  },
  {
    name: 'desk->idle 离开电脑回床',
    from: 'desk',
    say: '不看了，回床上去',
    target: 'idle',
    paths: [['desk_out']],
  },
  {
    name: 'idle->phone 看手机',
    from: 'idle',
    say: '看看手机有没有消息',
    target: 'phone',
    paths: [['grab']],
  },
  {
    name: 'phone->idle 放下手机',
    from: 'phone',
    say: '手机放下了，回床上吧',
    target: 'idle',
    paths: [['grab_rev']],
  },
  {
    name: 'idle->sleep 断开意识（睡）',
    from: 'idle',
    // 演示页这个按钮不是「她说一句话」，是「他把意识断掉」：真实服务对应 /api/link 总闸。
    kind: 'link',
    patch: { mode: 'manual', linked: false },
    target: 'sleep',
    paths: [[...(DEMO.paths['idle->sleep'] || [])]],
  },
  {
    name: 'sleep->idle 重新连上（叫醒）',
    from: 'sleep',
    kind: 'link',
    patch: { mode: 'manual', linked: true },
    target: 'idle',
    paths: [['sleep_out']],
  },
];

async function linkPatch(patch) {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/api/link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  return { flow: 'link', linked: j.linked, tookMs: Date.now() - t0 };
}

// 把她送到用例要求的起点。不在起点就先用一句话走过去 —— 这一步本身也会被后面的
// 采样吃掉，所以到位的判断只要 800ms 稳定就够，不必等太久（等太久她可能自己回床）。
const GO_TEXT = {
  idle: '回床上躺着',
  window: '去窗边看看外面',
  read: '我想看书，去书架拿一本',
  draw: '去画板前画一张',
  desk: '坐到电脑前开机吧',
  phone: '看看手机有没有消息',
  sleep: '我关掉你了，睡吧',
};

async function ensureAt(state) {
  for (let i = 0; i < 3; i += 1) {
    const h = await health();
    if (h.player?.state === state) return true;
    // 睡着 / 叫醒只能靠总闸，说话叫不动（引擎在 linked=false 时不收任何意图，这是设计）。
    if (state === 'sleep') await linkPatch({ mode: 'manual', linked: false });
    else if (h.player?.state === 'sleep') await linkPatch({ mode: 'manual', linked: true });
    else if (GO_TEXT[state]) await say(GO_TEXT[state]);
    else return false;
    const r = await waitArrive(state, 900, 40000);
    if (r.ok) return true;
  }
  return false;
}

const pick = ONLY ? CASES.filter((c) => c.name.includes(ONLY) || (c.say || '').includes(ONLY)) : CASES;
if (!pick.length) { console.log('没有匹配的用例：' + ONLY); process.exit(1); }

const h0 = await health();
console.log(`房间 ${h0.version} · pages=${h0.pages} · carrier.at=${h0.carrier?.at} · state=${h0.player?.state}`);
if (!h0.pages) {
  console.log('\n[!] 没有演出页连着，状态不会被播出来。先打开 player-v9.html 再跑。');
  process.exit(2);
}

let pass = 0, fail = 0;
const rows = [];
for (const c of pick) {
  const atStart = await ensureAt(c.from);
  if (!atStart) {
    fail += 1;
    console.log(`\n  FAIL ${c.name}\n       起点没到位：应该先到 ${c.from}`);
    rows.push({ name: c.name, say: c.say, actual: [], expected: c.paths, state: '-', ok: false });
    continue;
  }
  const s = startSampler();
  const r = c.kind === 'link' ? await linkPatch(c.patch) : await say(c.say);
  const arrived = await waitArrive(c.target, 2500, 45000);
  await sleep(200);
  const smp = s.result();
  s.stop();

  // 采样第一拍是她「站着的地方」的循环片段（比如 idle），不是这次移动的一段，去掉。
  let actual = seqText(smp.seen).map((k) => k.split('/')[1]);
  if (actual.length && actual[0] === STATES[c.from]?.clip) actual = actual.slice(1);
  // 演示页走完路线会停在目标状态的循环上，所以期望 = 路线 + 目标循环。
  const expectedList = c.paths.map((p) => [...p, STATES[c.target]?.clip]);
  const hit = expectedList.some((p) => p.length === actual.length && p.every((v, i) => v === actual[i]));
  const stateOk = arrived.ok && arrived.player.state === c.target;
  const frozen = smp.maxFreeze > 3000;
  const ok = hit && stateOk && !frozen;
  if (ok) pass += 1; else fail += 1;
  const expText = expectedList.map((p) => p.join('>')).join(' 或 ');
  console.log(`\n${ok ? '  ok ' : '  FAIL'} ${c.name}`);
  console.log(`       说：${c.say || `（总闸 ${JSON.stringify(c.patch)}）`}`);
  console.log(`       实际：${actual.join(' > ') || '(没动)'}   落点=${arrived.player.state}${arrived.ok ? '' : '（未落到）'}`);
  console.log(`       期望：${expText}   回执=${r.flow || r.error || '-'} ${r.tookMs}ms`);
  if (frozen) console.log(`       画面冻结 ${(smp.maxFreeze / 1000).toFixed(1)}s @ ${smp.maxFreezeClip}`);
  rows.push({ name: c.name, say: c.say, actual, expected: expectedList, state: arrived.player.state, ok, frozen });
}

// 总闸是手工拨的，跑完必须还原，不然她会一直按 manual 走（真实链路全通也白搭）。
await linkPatch({ mode: 'auto', manualLinked: true });

console.log(`\n合计 ${pass + fail} 条 / ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
