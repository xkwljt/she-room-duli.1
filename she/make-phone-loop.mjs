// 看手机循环重建器。
//
// 原片 assets/phone-src 那段 2.4s 是「单向漂移」：开头和结尾的姿态差约 12 帧的运动量，
// 天然接不回去（全片搜过，最小接缝也有 5.7 倍单帧差）。
// 所以只有两种做法：
//
//   1) pingpong —— 正放一遍再倒放一遍。动作天生连续，但两个折返点速度瞬间反向，
//      眼睛看到的是「她突然反着动」。在折返点插一小段静帧（hold），把反向藏进停顿里。
//   2) dissolve —— 只正放，末尾把画面交叉淡化回开头。永远不倒放（雨一直往下落），
//      代价是淡化那零点几秒会有轻微重影、动作像「化」过去。
//
// 两种都由这里逐帧算出来，帧号是精确的：不依赖 xfade 的 offset 语义。
//
// 用法：
//   node make-phone-loop.mjs --mode pingpong --hold 0.15 --out x.mp4
//   node make-phone-loop.mjs --mode dissolve --fade 0.5 --speed 0.8 --out y.mp4
import { spawn } from 'node:child_process';
import { ffmpegBin } from './paths.mjs';
import fs from 'node:fs';
import path from 'node:path';

const FF = ffmpegBin('ffmpeg');

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};

const SRC = arg('src', '../clips/看手机动作循环/看手机动作循环-1.mp4');
const OUT = arg('out', 'phone-loop.mp4');
const MODE = arg('mode', 'pingpong');
const HOLD = Number(arg('hold', 0.15));       // pingpong：折返点静帧秒数
const FADE = Number(arg('fade', 0.5));        // dissolve：交叉淡化秒数
const SPEED = Number(arg('speed', 1));        // 整体放慢倍数（>1 更慢）
const FPS = Number(arg('fps', 60));
const W = Number(arg('w', 1892));
const H = Number(arg('h', 1080));

const FRAME = W * H * 3;

function run(cmd, argv, opts = {}) {
  const p = spawn(cmd, argv, { stdio: ['pipe', 'inherit', 'inherit'], ...opts });
  return p;
}

function decodeAll() {
  // 解码成 rgb24 原始帧，一次性读进内存（144 帧 × 6MB ≈ 880MB 太大，
  // 所以这里只按需保留，见 readFrames）。
  const dec = run(FF, [
    '-v', 'error', '-i', SRC,
    '-vf', `scale=${W}:${H}:flags=lanczos,format=rgb24`,
    '-f', 'rawvideo', '-'
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks = [];
  let total = 0;
  dec.stdout.on('data', (d) => { chunks.push(d); total += d.length; });
  return new Promise((resolve, reject) => {
    dec.on('close', (code) => {
      if (code !== 0) return reject(new Error('decode failed ' + code));
      const buf = Buffer.concat(chunks, total);
      const n = Math.floor(total / FRAME);
      const frames = [];
      for (let i = 0; i < n; i++) frames.push(buf.subarray(i * FRAME, (i + 1) * FRAME));
      resolve(frames);
    });
  });
}

function encode(frames, out) {
  const enc = run(FF, [
    '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(FPS), '-i', '-',
    '-an', '-c:v', 'libx264', '-crf', '16', '-preset', 'slow',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out
  ]);
  return new Promise((resolve, reject) => {
    enc.on('close', (code) => (code === 0 ? resolve() : reject(new Error('encode failed ' + code))));
    (async () => {
      for (const f of frames) {
        if (!enc.stdin.write(f)) await new Promise((r) => enc.stdin.once('drain', r));
      }
      enc.stdin.end();
    })().catch(reject);
  });
}

// 把 src 的一帧按 alpha 叠到 dst 上（alpha=1 全取 src）
function blendInto(dst, a, b, alpha) {
  if (alpha <= 0) return dst;
  if (alpha >= 1) { b.copy(dst); return dst; }
  const ia = 1 - alpha;
  for (let i = 0; i < FRAME; i++) {
    dst[i] = (a[i] * ia + b[i] * alpha + 0.5) | 0;
  }
  return dst;
}

const src = await decodeAll();
console.log(`源 ${src.length} 帧 @${FPS}fps  ${W}x${H}`);

const N = src.length;               // 144
const holdN = Math.round(HOLD * FPS); // 折返静帧帧数
const fadeN = Math.round(FADE * FPS); // 淡化帧数
const out = [];

if (MODE === 'pingpong') {
  // 正放 0..N-1
  for (let i = 0; i < N; i++) out.push(Buffer.from(src[i]));
  // 折返点停顿：重复末帧
  for (let k = 0; k < holdN; k++) out.push(Buffer.from(src[N - 1]));
  // 倒放 N-2..1（跳过 N-1，它已经由停顿代表；也跳过 0，它由下一轮的正放开头代表）
  for (let i = N - 2; i >= 1; i--) out.push(Buffer.from(src[i]));
  // 回到起点的停顿：重复首帧，正好接下一轮
  for (let k = 0; k < holdN; k++) out.push(Buffer.from(src[0]));
} else if (MODE === 'dissolve') {
  // 只正放：跑完 [S,E] 这一段，末段 F 帧把「起点之前那 F 帧」淡进来，
  // 最后一帧正好落在 src[S] 上 —— 与输出第一帧同一帧，接缝不可能跳。
  // 起点之前必须有 F 帧可借（pre-roll），否则退化为从头开始。
  const S = Number(arg('start', 0));
  const E = Math.min(Number(arg('end', N - 1)), N - 1);
  const F = Math.min(fadeN, Math.max(1, S));   // 借不到 pre-roll 就缩短淡化
  const total = E - S + 1;
  const tailFrom = total - F;
  for (let j = 0; j < total; j++) {
    const base = src[S + j];
    if (j < tailFrom) { out.push(Buffer.from(base)); continue; }
    const alpha = (j - tailFrom + 1) / F;       // 最后一帧 = 1
    const pre = src[S - F + (j - tailFrom + 1)];
    out.push(blendInto(Buffer.from(base), base, pre, alpha));
  }
} else {
  throw new Error('unknown mode ' + MODE);
}

console.log(`${MODE}: ${out.length} 帧 / ${(out.length / FPS).toFixed(3)}s  → ${path.basename(OUT)}`);
await encode(out, OUT);
const sz = fs.statSync(OUT).size;
console.log(`written ${(sz / 1024 / 1024).toFixed(2)} MB`);
