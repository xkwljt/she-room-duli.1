// 从 model-v9.json 生成离线演示页用的自包含数据 clips-v9.js。
// 用普通 script（非 module）引入，这样 file:// 双击打开也能读，不受 ESM 的 CORS 限制。
// 素材路径：clips/xxx.mp4 → ../../xxx.mp4（HTML 在 镜头/其他内容/she/，../.. 就是 镜头/）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));

const offlineSrc = (src) => {
  if (typeof src !== 'string') return src;
  return src.startsWith('clips/') ? '../..' + src.slice(5) : src;
};

const clips = {};
for (const [name, clip] of Object.entries(model.clips || {})) {
  if (!clip?.src) continue;
  clips[name] = {
    src: offlineSrc(clip.src),
    label: clip.label || name,
    role: clip.role || null,
    dur: Array.isArray(clip.at) ? clip.at[1] : null,
    fps: clip.fps || 24
  };
}

const states = {};
for (const [name, state] of Object.entries(model.states || {})) {
  if (!state?.clip) continue;
  states[name] = { clip: state.clip, label: state.label || name };
}

const paths = {};
for (const [name, chain] of Object.entries(model.paths || {})) {
  if (Array.isArray(chain)) paths[name] = chain;
}

const data = { clips, states, paths };
const js = 'window.SHE_V9 = ' + JSON.stringify(data, null, 2) + ';\n';
fs.writeFileSync(path.join(ROOT, 'clips-v9.js'),
  '// 由 make-offline.mjs 生成，请勿手改。源：model-v9.json\n' + js, 'utf8');

// 离线页做成**单文件自包含**：数据内联，不依赖同目录的 clips-v9.js，
// 这样被复制到别处 / 被静态托管时也不会因为找不到外部 js 而白屏。
// 手改版式请改 她-离线演示.src.html，再跑一次本脚本。
const TEMPLATE = path.join(ROOT, '她-离线演示.src.html');
const MARKER = '/*__SHE_V9_INLINE__*/';
const tpl = fs.readFileSync(TEMPLATE, 'utf8');
if (!tpl.includes(MARKER)) throw new Error('模板缺少占位符 ' + MARKER);
fs.writeFileSync(path.join(ROOT, '她-离线演示.html'), tpl.replace(MARKER, js), 'utf8');
console.log(`clips-v9.js + 她-离线演示.html: ${Object.keys(clips).length} clips / ${Object.keys(states).length} states / ${Object.keys(paths).length} paths`);
