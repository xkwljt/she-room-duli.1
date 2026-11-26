// 把一段新素材挂进房间：量时长、读帧率、写进 model-v9.json、重生成 clips-v9.js。
//
// 为什么要有这个脚本：片段表里 dur 写错一个数，engine 就会拿它当结束时刻 ——
// 短了半秒就被打断，长了半秒她就在末帧上干等。人肉填时长迟早填错，让 ffprobe 说。
//
// 用法：
//   node add-clip.mjs --name leave --file "D:\...\出门.mp4" --label "往右走出门"
//   node add-clip.mjs --name come_back --file "D:\...\回来.mp4" --label "从外面走回来"
//   node add-clip.mjs --check            # 只看现状，不写
//
// 三个名字是载体重放专用的（见 player-v9.html 的 playCarrierClip / applyCarrier）：
//   leave            —— 从床边起身往右走出画面。播完房间压暗，桌宠亮起来。
//   come_back        —— 从右边走回床边，坐回发呆循环（回屋 settle=idle）。
//   come_back_sleep  —— 从右边走回床边，直接侧躺睡下（回屋 settle=sleep）。
// 它们不进 states / paths：不是「去哪儿」，是「离开这具身体 / 回来」，由载体切换直接播。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MODEL = path.join(ROOT, 'model-v9.json');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue; }
    out[key] = next;
    i++;
  }
  return out;
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      resolve({ ok: !err, text: (stdout || '').toString('utf8') });
    });
  });
}

/** ffprobe 量一段视频：时长（秒，三位小数）和帧率。量不出来就是 null，别猜。 */
async function probe(file) {
  const r = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate',
    '-show_entries', 'format=duration',
    '-of', 'json', file
  ]);
  if (!r.ok) return null;
  let d = null;
  try { d = JSON.parse(r.text); } catch { return null; }
  const st = (d.streams || [])[0] || {};
  const dur = Number(d.format?.duration);
  const [num, den] = String(st.r_frame_rate || '').split('/').map(Number);
  const fps = den > 0 ? num / den : 0;
  if (!Number.isFinite(dur) || dur <= 0) return null;
  return {
    dur: Math.round(dur * 1000) / 1000,
    fps: fps > 0 ? Math.round(fps) : null,
    width: st.width || null,
    height: st.height || null
  };
}

/**
 * 片段里的 src 有两种写法（和 make-offline.mjs 的 offlineSrc 是同一个规矩）：
 *   clips/xxx.mp4 → 素材库在 镜头/ 下，项目在 镜头/其他内容/she/，所以是 ../../xxx.mp4
 *   assets/xxx.mp4 → 就在项目自己目录里
 * 写成绝对路径会把房间绑死在这台机器上，不收。
 */
function resolveAsset(src) {
  if (typeof src !== 'string' || !src) return '';
  return src.startsWith('clips/')
    ? path.join(ROOT, '..', '..', src.slice('clips/'.length))
    : path.join(ROOT, src);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const model = JSON.parse(fs.readFileSync(MODEL, 'utf8'));

  if (args.check) {
    const rows = Object.entries(model.clips || {})
      .filter(([k]) => k !== '_note')
      .map(([k, c]) => ({ k, src: c.src, dur: Array.isArray(c.at) ? c.at[1] : null, fps: c.fps, exists: Boolean(resolveAsset(c.src)) && fs.existsSync(resolveAsset(c.src)) }));
    console.log('片段        时长     fps  文件');
    for (const r of rows) {
      console.log(
        String(r.k).padEnd(12),
        String(r.dur ?? '-').padStart(7),
        String(r.fps ?? '-').padStart(4),
        r.exists ? '✅' : '❌ 缺文件'
      );
    }
    const missing = rows.filter((r) => !r.exists);
    console.log(`\n共 ${rows.length} 段，缺文件 ${missing.length} 段。`);
    return missing.length ? 1 : 0;
  }

  const name = String(args.name || '').trim();
  const file = String(args.file || '').trim();
  if (!name || !file) {
    console.error('用法：node add-clip.mjs --name leave --file "D:\\...\\出门.mp4" [--label 往右走出门] [--role in] [--no-copy]');
    return 2;
  }
  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    console.error('片段名只收小写字母数字下划线（路由和状态都用它当键）：' + name);
    return 2;
  }
  if (!fs.existsSync(file)) {
    console.error('找不到文件：' + file);
    return 2;
  }

  const info = await probe(file);
  if (!info) {
    console.error('ffprobe 量不出时长，这段不能用（可能不是视频，或者没装 ffmpeg）：' + file);
    return 2;
  }

  // 落在项目里，别把房间绑到桌面某个临时目录上。默认拷进 assets/<name>.mp4，
  // 和已有的 grab.mp4 一个规矩；--no-copy 时按给定路径原样登记。
  let src;
  if (args['no-copy']) {
    const rel = path.relative(ROOT, path.resolve(file)).split(path.sep).join('/');
    if (rel.startsWith('..')) {
      console.error('--no-copy 只收项目目录内的文件（否则换台机器就找不到）：' + file);
      return 2;
    }
    src = rel;
  } else {
    src = `assets/${name}${path.extname(file).toLowerCase() || '.mp4'}`;
    const dest = path.join(ROOT, src);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (path.resolve(dest) !== path.resolve(file)) fs.copyFileSync(file, dest);
  }

  const clip = {
    src,
    loop: false,
    at: [0, info.dur],
    fps: info.fps || 24,
    role: String(args.role || 'in'),
    label: String(args.label || name)
  };
  if (args.note) clip.note = String(args.note);

  model.clips = model.clips || {};
  const replaced = Boolean(model.clips[name]);
  model.clips[name] = clip;
  fs.writeFileSync(MODEL, JSON.stringify(model, null, 2) + '\n', 'utf8');

  // clips-v9.js 是离线页的数据源，改了配置必须重出一份，否则线上和离线看到两套。
  const regen = await run(process.execPath, [path.join(ROOT, 'make-offline.mjs')]);

  console.log(`${replaced ? '替换' : '新增'}片段 ${name}`);
  console.log(`  文件 ${src}`);
  console.log(`  时长 ${info.dur}s  ${info.fps || '?'}fps  ${info.width || '?'}x${info.height || '?'}`);
  console.log(`  角色 ${clip.role}  标签 ${clip.label}`);
  console.log(regen.ok ? '  已重生成 clips-v9.js' : '  ⚠️ clips-v9.js 没重生成成功，检查 make-offline.mjs');

  if (name === 'leave' || name === 'come_back' || name === 'come_back_sleep') {
    console.log(`\n载体重放会自动用这一段（player-v9.html 的 playCarrierClip），不用再改别处。`);
    if (name === 'come_back_sleep') console.log('回屋时带 settle=sleep 才会播这一段（POST /api/carrier {to:"room", settle:"sleep"}）。');
    console.log('页面不用刷新：POST /api/reload-page 会叫它自己重载。');
  }
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error('出错：' + (e?.message || e));
  process.exit(1);
});
