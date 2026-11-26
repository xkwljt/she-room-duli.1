// 实机验证（手动跑，不进自动测试）：她此刻在桌面上，钩子能不能真的「感觉到被戳」。
//
// 会**真的在她身上点一下**（自检开关只给这个脚本开），跑完光标回原位。
// 这不是单测：单测在 test-click-sense.mjs 里，用假 IO 走完全一样的判定链路。
//
//   node verify-touch.mjs              # 她自己报位置，戳正中（一下）
//   node verify-touch.mjs 376 559      # 指定物理坐标
//   node verify-touch.mjs --times 3    # 连戳三下（验证合并 + 她开口回一句）
//
// 前提：桌宠在跑、她的意识在桌面上（POST /api/carrier {"to":"desk"}）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createClickSense, touchConf } from './click-sense.mjs';
import { createPetLink, petLinkConf } from './pet-link.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const conf = touchConf(model);
const petLink = createPetLink({ conf: petLinkConf(model) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pos = await petLink.readPosition().catch(() => null);
if (!pos) {
  console.log('读不到她的位置：桌宠没开，或者她还没出门（POST /api/carrier {"to":"desk"}）');
  process.exit(1);
}
console.log(`她自己报的位置：x=${pos.x.toFixed(4)} y=${pos.y.toFixed(4)} facing=${pos.facing}`);

const hits = [];
const sense = createClickSense({
  conf,
  readBox: async () => ({ nx: pos.x, ny: pos.y, size: conf.size }),
  onTouch: (ev) => hits.push(ev),
  log: (level, msg) => console.log(`[sense] ${msg}`)
});
sense.start();

for (let i = 0; i < 40 && !sense.status().hook; i += 1) await sleep(150);
const st = sense.status();
if (!st.hook) {
  console.log('钩子没起来：' + (st.lastError || 'unknown'));
  sense.stop();
  process.exit(1);
}
console.log(`屏幕 ${st.screen.w}×${st.screen.h}（scale ${st.screen.scale}）`);
const box = st.box;
if (!box) {
  console.log('算不出命中框（她这会儿不在桌面上？）');
  sense.stop();
  process.exit(1);
}
console.log(`命中框：left=${box.left.toFixed(0)} top=${box.top.toFixed(0)} 宽=${box.w.toFixed(0)} 高=${box.h.toFixed(0)}`);

// 参数：位置（可选两个数）+ --times N。别用 argv[2]/argv[3] 硬取 —— `--times 3`
// 会让那个 3 被当成 y 坐标（第一次跑就这么点到了屏幕顶上）。
let argX;
let argY;
let times = 1;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--times') {
    times = Math.max(1, Math.min(10, Number(argv[i + 1]) || 1));
    i += 1;
    continue;
  }
  const n = Number(argv[i]);
  if (!Number.isFinite(n)) continue;
  if (argX === undefined) argX = n;
  else if (argY === undefined) argY = n;
}
const cx = Number.isFinite(argX) && argX > 0 ? Math.round(argX) : Math.round((box.left + box.right) / 2);
const cy = Number.isFinite(argY) && argY > 0 ? Math.round(argY) : Math.round((box.top + box.bottom) / 2);
console.log(`准备在 (${cx}, ${cy}) 戳她 ${times} 下（第一下在 1.2 秒后，光标会自动回原位）`);

// 间隔给 600ms：低于系统双击阈值（500ms）时，连点会被系统归并成「双击/三击」序列，
// 实测连点的第二、三下在那一套里会少一次（2026-11-21 复现过）。真人连点也差不多这个节奏。
const gapMs = 600;
const clicker = spawn('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-File', path.join(ROOT, 'desk-click.ps1'), '-SelfTest', `${cx},${cy},${times},${gapMs}`
], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
// 把注入器自己看到的序列也收下来：出问题时才能分清是「没点到」还是「没听到」。
const clickerLines = [];
clicker.stdout.setEncoding('utf8');
clicker.stdout.on('data', (c) => { for (const l of String(c).split('\n')) if (l.trim()) clickerLines.push(l.trim()); });

await sleep(1500 + times * (gapMs + 150) + 600);
try { clicker.kill(); } catch { /* 已退 */ }
const final = sense.status();
sense.stop();

const injected = clickerLines.filter((l) => l.includes('"k":"down"')).length;
console.log(`注入器发出 ${injected} 次点击；她这边收到 ${final.clickCount} 次，命中 ${final.hitCount} 次（应该各是 ${times}）`);
if (!hits.length) {
  console.log('\n结果：没感觉到 —— 检查 (1) 她是否真在那个坐标 (2) DPI 缩放是否和 ready 里一致');
  process.exit(1);
}
console.log('\n结果：感觉到了 → ' + JSON.stringify(hits));
process.exit(hits.length >= times ? 0 : 1);
