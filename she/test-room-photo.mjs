// 验收：她要「看屋子」时，拿到的是一张真图，不是一句转述（2026-11-21）。
//
// 她的原话：「屋子本身还看不见，就给一句话」「窗和画板上的画是真能看见的，屋子得等它也给我张图」
// 「画板那张倒每次都跟着回来，屋子还是个暗的」。
// 根因两条：① 演出页没有「屋子」这个口子，位置只有文字；② 「看」这个字一律被当成「看那张纸」。
//
// 这个脚本盯住新加的那条链路：room-photo.mjs（抽帧）+ serve 的 POST /api/room/photo +
// 桥接的 readRoomPhoto / asksToSeeRoom。全部注入假 IO，不跑真 ffmpeg、不动素材。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoomPhoto, ROOM_PHOTO_DEFAULTS } from './room-photo.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
const bridgeSrc = fs.readFileSync(
  bridgeDir() + '/src/she-room.js', 'utf8');
const mcpSrc = fs.readFileSync(
  bridgeDir() + '/src/mcp-snowluma-safe.js', 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

// 一张「够大」的假 JPEG：只关心字节数和是否走了缓存，不解析像素。
const FAKE = Buffer.alloc(4096, 7);
const rig = (over = {}) => createRoomPhoto({
  model,
  clipsRoot: 'C:/clips',
  exists: () => true,
  execFile: async () => FAKE,
  now: () => 1000,
  ...over
});

console.log('# 1. 每个状态都能指到一段片子：抽帧不会「看错屋」');
{
  const p = rig();
  for (const state of ['idle', 'phone', 'desk', 'read', 'draw', 'window', 'sleep']) {
    const r = await p.shot(state);
    const want = model.states[state].clip;
    ok(`${state} → ${want}`, r.ok && r.clip === want && r.state === state);
  }
  const r = await p.shot('不存在的状态');
  ok('认不出的状态退回 idle（她总得看见点什么，而不是报错）', r.ok && r.clip === model.states.idle.clip);
}

console.log('# 2. 时间点：落在片段里，不抽到片头过渡/尾巴外面');
{
  const p = rig();
  const r = await p.shot('idle');
  const at = model.clips[model.states.idle.clip].at;
  ok('从 at[0] 往后挪一点（避开片头过渡）', r.at === Math.round((at[0] + ROOM_PHOTO_DEFAULTS.skipSec) * 1000) / 1000);
  ok('不会越过 at[1]', r.at < at[1]);

  // 极短片段：往后挪会越界，得退回中点。
  const tiny = {
    states: { x: { clip: 'x', label: '蹲着', spot: 'bed' } },
    clips: { x: { src: 'clips/x/x.mp4', at: [0, 1.0] } },
    room: { spots: { bed: { label: '床', light: '手机屏' } } }
  };
  const pt = createRoomPhoto({ model: tiny, clipsRoot: 'C:/clips', exists: () => true, execFile: async () => FAKE });
  const rt = await pt.shot('x');
  ok('超短片段退回中点，不越界', rt.ok && rt.at > 0 && rt.at < 1.0);
}

console.log('# 3. 取不到就老实报，不拿旧图充数');
{
  const missing = rig({ exists: () => false });
  const r1 = await missing.shot('idle');
  ok('片段不在盘上 → clip-missing', r1.ok === false && r1.error === 'clip-missing');

  const broken = rig({ execFile: async () => { throw new Error('ffmpeg 不在'); } });
  const r2 = await broken.shot('idle');
  ok('ffmpeg 失败 → 不返回图', r2.ok === false && /ffmpeg-failed/.test(r2.error));

  const empty = rig({ execFile: async () => Buffer.alloc(10) });
  const r3 = await empty.shot('idle');
  ok('ffmpeg 吐了个空壳 → 不当成一张图', r3.ok === false && r3.error === 'png-empty');
}

console.log('# 4. 缓存：她连问两遍不重抽，换状态必须重抽');
{
  let calls = 0;
  const p = rig({ execFile: async () => { calls += 1; return FAKE; } });
  await p.shot('idle');
  await p.shot('idle');
  ok('同一状态同一秒只跑一次 ffmpeg', calls === 1);
  await p.shot('desk');
  ok('换了地方必须重抽（不然她看着旧屋子说新位置）', calls === 2);
}

console.log('# 5. 图是 JPEG 且不太大（进她的上下文要轻）');
{
  const p = rig();
  const r = await p.shot('idle');
  ok('mime 是 image/jpeg', r.mime === 'image/jpeg');
  ok('宽度按配置缩放（scale=1280:-2）', ROOM_PHOTO_DEFAULTS.width === 1280);
  ok('base64 能还原成原始字节', Buffer.from(r.base64, 'base64').length === r.bytes);
}

console.log('# 6. 第一人称那句话：有位置、有灯，不出现「我躺着发呆，在床」这种半句');
{
  const p = rig();
  const bed = await p.shot('idle');
  ok('床不用再加「在床」', /我现在躺着发呆/.test(bed.text) && !/，在床/.test(bed.text));
  ok('说出亮着哪盏灯', /屋里亮着手机屏那一小块光/.test(bed.text));
  const desk = await p.shot('desk');
  ok('换到书桌就提台灯', /电脑前面/.test(desk.text) && /台灯/.test(desk.text));
  const win = await p.shot('window');
  ok('标签里已有「窗边」就不重复括号', !/窗边那边/.test(win.text));
}

console.log('# 7. 演出页那个口子：只认 POST，不跟轮询抢');
{
  ok('serve 开了 /api/room/photo', serveSrc.includes("url.pathname === '/api/room/photo'"));
  ok('非 POST 直接 405（抽一帧要跑 ffmpeg）', /api\/room\/photo'\)\s*\{[^}]*req\.method !== 'POST'/.test(serveSrc));
  ok('按她现在的状态取（不是取一个固定的房间图）', /roomPhoto\.shot\(want\)/.test(serveSrc));
  ok('路由在 /api/room 之前拦掉（不许被前缀匹配吃掉）',
    serveSrc.indexOf("/api/room/photo") < serveSrc.indexOf("url.pathname === '/api/room')"));
}

console.log('# 8. 桥接：「看屋子」和「看那张纸」是两件事');
{
  ok('有 readRoomPhoto', /export async function readRoomPhoto/.test(bridgeSrc));
  ok('「屋子」+「要看」两个都得有才算要看图', /const ROOM_NOUN_RE = \/屋子\|房间\|屋里/.test(bridgeSrc)
    && /const ROOM_SEE_RE = \/看\|瞧\|瞅/.test(bridgeSrc)
    && /ROOM_NOUN_RE\.test\(s\) && ROOM_SEE_RE\.test\(s\)/.test(bridgeSrc));
  ok('问屋子时不再把画板那张硬塞回来', /!asksRoom && \(view\?\.unseen === true/.test(bridgeSrc));
  ok('返回多张图（屋子 + 纸）', /const images = \[roomShot, shot\]\.filter\(Boolean\)/.test(bridgeSrc));
  ok('换地方/太久没看才自动带屋子', /askRoomNeeded\(say, before\?\.state\)/.test(bridgeSrc));
  ok('room:true 单独也能用（不带 say）', /options\.room === true/ .test(bridgeSrc));
}

console.log('# 9. 工具说明把「屋子」写给她看（不然她永远只会传 look）');
{
  ok('MCP 有 room 参数', /room: z\.boolean\(\)\.optional\(\)/.test(mcpSrc));
  ok('说明里写清屋子那张是什么', /只看屋子（整间）/.test(mcpSrc));
  ok('多张图都塞进上下文', /Array\.isArray\(result\.images\)/.test(mcpSrc));
}

console.log('');
console.log(pass + ' 通过 / ' + fail + ' 失败');
if (fail) process.exit(1);
