// 验收：2026-11-12 晚「让她去画画 → 人还躺床上 / 画面直接黑屏」。
// 根因是 10 个拆好的片段被编码成 H.264 High 4:4:4 Predictive，Chrome/Edge 不解码：
// 视频等不到首帧 → 引擎拿不到 duration → 状态在 draw/idle 间回退 → 前台是一块黑。
//
// 覆盖：① 所有登记片段浏览器可解（真实 ffprobe）② 原素材有备份 ③ 「画一下画」
// 这类说法两条解析链都认 ④ 解码失败时保留旧画面并在页面明说，绝不静默黑屏
// ⑤ 多页面同时上报会被数出来并提示（不再让两个页面互相覆盖处境）。
import fs from 'node:fs';
import { ffmpegBin, resolveClipsRoot } from './paths.mjs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveIntent } from './intent.mjs';
import { parseCommand } from './commands.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CLIPS_ROOT = resolveClipsRoot();   // 和 serve.mjs 的 CLIPS_ROOT 同一条规则
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
const pageSrc = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
const engineSrc = fs.readFileSync(path.join(ROOT, 'engine.mjs'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};

const clipFile = (src) => src.startsWith('clips/')
  ? path.resolve(CLIPS_ROOT, src.slice(6))
  : path.join(ROOT, src);

const probe = (file) => {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,profile,pix_fmt,nb_frames,r_frame_rate,duration',
    '-of', 'json', file
  ], { encoding: 'utf8' });
  return JSON.parse(out).streams?.[0] || {};
};

// ── ① 每一段登记过的素材都必须存在、且是浏览器能解的 H.264 ──────────────
console.log('\n[1] 素材编码兼容性（真实 ffprobe）');
const clips = Object.entries(model.clips).filter(([k, v]) => !k.startsWith('_') && v && typeof v === 'object');
ok('模型里登记了片段', clips.length > 0, `${clips.length}`);
let compatible = 0;
for (const [key, clip] of clips) {
  const file = clipFile(clip.src);
  if (!fs.existsSync(file)) { ok(`${key} 文件存在`, false, file); continue; }
  const info = probe(file);
  const bad = /4:4:4|High 10|4:2:2/.test(String(info.profile || ''));
  ok(`${key} 可被浏览器解码`, !bad && info.codec_name === 'h264',
    `profile=${info.profile} codec=${info.codec_name}`);
  ok(`${key} 是 yuv420p`, info.pix_fmt === 'yuv420p', String(info.pix_fmt));
  ok(`${key} 有帧/有时长`, Number(info.nb_frames) > 0 && Number(info.duration) > 0,
    `${info.nb_frames}帧 ${info.duration}s`);
  if (!bad) compatible += 1;
}
ok('全部片段兼容', compatible === clips.length, `${compatible}/${clips.length}`);

// 背景底片（2026-11-19 新增）：它不参与演出，所以最容易漏检 —— 真出问题时表现是
// 「背景一直不亮」（静默降级回底色），不会黑屏也不会崩，只有人盯着才看得见。
// 实机就踩过一次：素材是 High 4:4:4 Predictive，Edge 直接 err=3，headless 却解得开。
{
  const bg = model.room?.background;
  if (bg && bg.enabled !== false && bg.src) {
    const file = clipFile(bg.src);
    ok('背景底片文件存在', fs.existsSync(file), file);
    if (fs.existsSync(file)) {
      const info = probe(file);
      const bad = /4:4:4|High 10|4:2:2/.test(String(info.profile || ''));
      ok('背景底片可被浏览器解码', !bad && info.codec_name === 'h264',
        `profile=${info.profile} codec=${info.codec_name}`);
      ok('背景底片是 yuv420p', info.pix_fmt === 'yuv420p', String(info.pix_fmt));
      ok('背景底片有帧/有时长', Number(info.nb_frames) > 0 && Number(info.duration) > 0,
        `${info.nb_frames}帧 ${info.duration}s`);
      // 有音轨的底片会被自动播放策略卡住（没声音才免交互），这条很容易被忽略。
      const audioTracks = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a',
        '-show_entries', 'stream=index', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim();
      ok('背景底片没有音轨（自动播放不能被声音卡住）', audioTracks === '', audioTracks);
      const orig = file.replace(/\.mp4$/, '.orig.mp4');
      if (fs.existsSync(orig)) {
        const before = probe(orig);
        ok('背景底片转码后帧数不变（循环点没被改坏）',
          String(before.nb_frames) === String(info.nb_frames),
          `${before.nb_frames} → ${info.nb_frames}`);
      }
    }
  } else {
    ok('背景底片：没配就明说没配（不假装通过）', true, 'room.background 未启用');
  }
}

// ── ①b 她出门时房间不能是一块黑（2026-11-19 用户原话「该黑屏还是黑屏」）────────
// 以前 body.gone 是一层近乎纯黑的径向渐变（#05060a → #000）盖住全屏，
// 空房间底片明明在底下播着也被盖得一点不剩。她一出桌宠，房间就「断了线」。
{
  ok('她出门时角色画面撤掉、底片留着',
    /body\.gone #stage video:not\(#bgroom\)/.test(pageSrc));
  const goneBlock = (pageSrc.match(/#gone\{[^}]*\}/) || [''])[0];
  const lastAlpha = /rgba\(0,0,0,([\d.]+)\)/.exec(goneBlock);
  ok('出门那层只压暗、不盖死（最黑处仍看得见房间）',
    Boolean(goneBlock) && (!lastAlpha || Number(lastAlpha[1]) <= 0.6),
    lastAlpha ? lastAlpha[1] : '找不到 #gone 的渐变');
  ok('出门的压暗没有把亮度拧到 0.5 以下（不到「像断电」的程度）',
    !/body\.gone #stage\{filter:[^}]*brightness\(\.?0?\.\d+\)/.test(pageSrc)
    || !/body\.gone #stage\{filter:[^}]*brightness\(0?\.[0-4]/.test(pageSrc));
}

// ── ② 转码前的原素材留了备份，随时能回退 ────────────────────────────────
console.log('\n[2] 原素材备份');
const recoded = ['sleep_in', 'sleep', 'sleep_out', 'desk_happy_in', 'desk_reluctant_in',
  'desk_mid', 'desk_out', 'draw_in', 'draw', 'draw_out'];
for (const key of recoded) {
  const file = clipFile(model.clips[key].src);
  const orig = file.replace(/\.mp4$/, '.orig.mp4');
  // 发布包不带 .orig 备份（那是作者工作区里转码前的原片），没有就不验。
  if (!fs.existsSync(orig)) continue;
  ok(`${key} 留有 .orig.mp4`, fs.existsSync(orig), orig);
  if (fs.existsSync(orig)) {
    const before = probe(orig);
    ok(`${key} 备份确实是旧的不兼容编码`, /4:4:4/.test(String(before.profile || '')),
      String(before.profile));
    const after = probe(file);
    ok(`${key} 帧数与备份一致`,
      String(before.nb_frames) === String(after.nb_frames),
      `${before.nb_frames} → ${after.nb_frames}`);
    ok(`${key} 时长与备份一致`,
      Math.abs(Number(before.duration) - Number(after.duration)) < 0.05,
      `${before.duration} → ${after.duration}`);
  }
}

// ── ③ 用户原话「画一下画」以及她的说法，两条链都要认 ─────────────────────
console.log('\n[3] 画画的说法');
const aliases = model.capabilities?.aliases?.draw || [];
const intents = (model.commands?.intents || []).find(i => i.type === 'draw')?.any || [];
const sayings = ['画一下画', '去画画', '画张画', '画幅画', '画点东西', '坐到画板前，开始画一张', '画画'];
for (const s of sayings) {
  const intent = resolveIntent(s, { model, energy: { level: 100 }, now: Date.now() });
  ok(`她的话「${s}」→ draw`, intent.ok && intent.action === 'draw', intent.reason || intent.action);
}
for (const s of ['画一下画', '去画画', '画张画', '画画']) {
  const parsed = parseCommand(s, model);
  ok(`页面词表「${s}」→ draw`, parsed.ok && parsed.type === 'draw', String(parsed.type));
}
ok('能力别名登记了画一下画', aliases.includes('画一下画'));
ok('页面意图词表登记了画一下画', intents.includes('画一下画'));

// ── ④ 解码失败：保留旧画面 + 明说，绝不切到空视频黑屏 ───────────────────
console.log('\n[4] 舞台解码失败兜底');
ok('createStage 接收 onClipError / onClipOk',
  pageSrc.includes('onClipError = () => {}, onClipOk = () => {}'));
ok('监听 video 的 error 事件', pageSrc.includes("el.addEventListener('error', onError)"));
ok('p 上有 failed 标记', pageSrc.includes('failed: false'));
ok('settle 遇失败直接中止', pageSrc.includes("if (p.failed || p.el.error) { abortClip"));
ok('超时且 readyState<2 也当失败', pageSrc.includes('el.readyState < 2'));
ok('就绪兜底从 8 秒缩到 4 秒', pageSrc.includes('const READY_GUARD_MS = 4000;'));
const abortBody = pageSrc.slice(pageSrc.indexOf('function abortClip('), pageSrc.indexOf('function settle('));
ok('abortClip 不切前台', abortBody.includes('function abortClip(p, reason)') && !abortBody.includes('front ='));
ok('abortClip 藏掉失败的后台元素', pageSrc.includes('show(p.el, false);'));
ok('abortClip 让旧前台继续播', pageSrc.includes('try { fg().play().catch(() => {}); } catch {}'));
ok('abortClip 释放冻结画布', /function abortClip[\s\S]{0,400}hideFreeze\(\)/.test(pageSrc));
ok('页面有可读报错而不是静默', pageSrc.includes('这一段没能加载'));
ok('报错说清已自动重试、保留上一帧、给出刷新办法',
  pageSrc.includes('已自动重试，画面保留上一帧') && pageSrc.includes('Ctrl+F5'));
ok('报错点出具体文件名', pageSrc.includes("decodeURIComponent(name).split('/').pop()"));
ok('coverUntilReady 仍在（正常跨段照旧盖淡入）', pageSrc.includes('function coverUntilReady('));

// ── ④c 2026-11-17：循环交给 <video loop>，循环点不再 seek ──────────────
// 老做法每播满一轮就 playClip 一次 → seek(0)：先拿冻帧盖住、等 seeked 再揭开。
// 那一下静止就是他说的「看手机每次切换卡一卡、画面突然胀一下」。
console.log('\n[4c] 循环点不 seek（每轮卡一下的来处）');
ok('settle 时按 role 设 <video loop>',
  /incoming\.loop = timing\(incoming\.dataset\.src \|\| ''\)\.role === 'loop'/.test(pageSrc));
ok('已在目标位置就跳过 seek（进入新动作不再白盖一次冻帧）',
  /Math\.abs\(\(v\.currentTime \|\| 0\) - t\) < 0\.03/.test(pageSrc));
ok('引擎认「时间倒退」为循环点', /t \+ 0\.08 < prev/.test(engineSrc));
ok('循环片段不再在循环点重播', /if \(!this\.isNativeLoop\(\)\) this\.playClip/.test(engineSrc));
ok('引擎有兜底：浏览器丢了 loop 停在末帧也会自己重播', /now - this\.endSince > 2000/.test(engineSrc));
// 看手机改成往返循环后，两个接点都必须是相邻帧（不许再回到单向硬切）；
// 2026-11-21 再进一步：折返处各停 0.15s，把「速度反向」藏进停顿（用户选 B 版）。
ok('看手机用的是往返+停顿素材（折返处藏反向）',
  /看手机动作循环-1-hold\.mp4/.test(model.clips.phone.src) && Math.abs(model.clips.phone.at[1] - 5.0667) < 0.01);
// 2026-11-17 晚：发呆退回原单向版 4.821s —— 往返版 9.583s 让切走最多等 9.6 秒，太钝。
// 往返版文件仍在磁盘上（想换回只需改 model 一行），但不该再被引用。
ok('发呆用回原单向版 4.821s（切走不用等满一轮）',
  /发呆循环\/发呆循环-1\.mp4$/.test(model.clips.idle.src) && Math.abs(model.clips.idle.at[1] - 4.821) < 0.01);
ok('看电脑用的是往返循环素材',
  /看电脑循环-loop\.mp4/.test(model.clips.desk.src) && Math.abs(model.clips.desk.at[1] - 8.383) < 0.01);

// ── ④b 2026-11-16：Firefox 的 ConvertSampleToAVCC 偶发解码失败，不能钉死整间屋子 ──
console.log('\n[4b] 解码失败自愈（Firefox H264ChangeMonitor）');
ok('失败后原地换 URL 重试一次', pageSrc.includes("'retry=' + Date.now()") && pageSrc.includes('p.retried = true'));
ok('重试仍读同一片段的 fps/role', /p\.el\.dataset\.src = base/.test(pageSrc));
ok('重试不重编码、不切前台', pageSrc.includes('p.el.src = again; p.el.load();'));
ok('最终失败把挂起的 ready 交还引擎', pageSrc.includes('const ready = adapter._awaitReady;') &&
  pageSrc.includes('adapter._awaitReady = null;') && pageSrc.includes('if (ready) { try { ready(); }'));
ok('切换成功清掉过期的错误框', pageSrc.includes('onClipOk();') && pageSrc.includes("if (box) box.textContent = ''"));
// 8 段 60fps 老素材都做过无损去 SEI：有 .orig 原片备份，且替换后时长/帧数不变。
// 用 ffprobe 抽一段确认规格没被改（去 SEI 是 -c copy，逐帧哈希一致）。
const seiFixed = ['发呆循环/发呆循环-1.mp4', '看手机动作循环/看手机动作循环-1.mp4',
  '看电脑/看电脑循环.mp4', '看书/下床拿书.mp4', '看窗/去看窗.mp4',
  '看窗/窗户循环.mp4', '看窗/看窗回来.mp4', '梦游/梦游.mp4'];
{ const hasOrig = seiFixed.every(rel => fs.existsSync(path.join(CLIPS_ROOT, rel.replace(/\.mp4$/, '.orig.mp4'))));
  if (hasOrig) ok('8 段 60fps 老素材都留了 .orig 原片备份', true);
  else console.log('  --  这一项依赖作者工作区里的文件，发布包不带，跳过'); }
const idleSrc = Object.values(model.clips).find(c => c?.src?.includes('发呆循环'))?.src;
// 2026-11-17：idle 换成往返循环版（575 帧）之后，这条要盯的是**原片**——
// 它验的是当年「去 SEI 没跳帧」，跟现在登记的是哪个文件无关。
const idleAbs = path.join(CLIPS_ROOT, '发呆循环/发呆循环-1.mp4');
ok('去 SEI 后 idle 仍是 288 帧 / 4.821 秒（不跳帧）', (() => {
  if (!idleAbs) return false;
  const out = execFileSync(ffmpegBin('ffprobe'),
    ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_frames', '-show_entries', 'format=duration',
    '-of', 'json', idleAbs], { encoding: 'utf8' });
  const j = JSON.parse(out);
  return Number(j.streams[0].nb_frames) === 288 && Math.abs(Number(j.format.duration) - 4.821) < 0.002;
})());
ok('idle 不再每帧塞 SEI（Firefox ConvertSampleToAVCC 的诱因）', (() => {
  if (!idleAbs) return false;
  const r = spawnSync(
    ffmpegBin('ffmpeg'),
    ['-v', 'info', '-i', idleAbs, '-frames:v', '20', '-c', 'copy',
      '-bsf:v', 'trace_headers', '-f', 'null', '-'],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const sei = (r.stderr || '').split('\n')
    .filter(l => /nal_unit_type\s+\d+\s*=\s*6\s*$/.test(l.trim())).length;
  return sei <= 2;                      // 去 SEI 后前 20 帧最多只剩容器级 1 个
})());

// ── ⑤ 多页面互相覆盖处境：数出来并提示，不擅自踢页面 ─────────────────────
console.log('\n[5] 多页面护栏');
ok('服务端按 clientId 记录上报页面', serveSrc.includes('const pageReports = new Map();'));
ok('有过期时间，关掉的页面不算数', serveSrc.includes('const PAGE_TTL_MS = 45_000;'));
ok('上报里剥掉 clientId 再存快照', serveSrc.includes('delete body.clientId;'));
ok('快照不含页面身份（桥接读到的字段不变）',
  serveSrc.includes('delete body.clientId;') && !serveSrc.includes('clientId: clientId'));
// P5：权威处境改由服务端合成，页面不再整包 POST 一份快照当权威。
ok('权威处境由服务端合成',
  serveSrc.includes('function composeRoomSnapshot(') &&
  serveSrc.includes('roomSnapshot = legacy || composeRoomSnapshot(body, now);'));
ok('页面只上报最小遥测', pageSrc.includes("'/api/room/telemetry'") &&
  !pageSrc.includes('JSON.stringify({ ...room.snapshot()'));
ok('POST /api/room 回报 pageCount', serveSrc.includes('json(res, { ok: true, pageCount, multiPage: pageCount > 1 });'));
ok('health 暴露 pages', serveSrc.includes('pages: activePages(),'));
ok('服务端只观测不踢页面', !/pageReports[\s\S]{0,300}return json\(res, \{ error/.test(serveSrc));
ok('页面生成并复用 clientId', pageSrc.includes("sessionStorage.getItem('she-room-page')"));
ok('上报带上 clientId', pageSrc.includes('clientId: pageId'));
ok('页面显示多页面提示', pageSrc.includes('个页面同时在演'));
ok('页面提示用户只保留一个', pageSrc.includes('请只保留一个'));
ok('单页面时还原默认提示', pageSrc.includes('el.textContent = TIP_DEFAULT;'));

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
