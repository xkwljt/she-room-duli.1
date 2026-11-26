// 打开房间页面：显式挑浏览器，不走系统默认。
//
// 为什么要有这个：系统默认浏览器被改成夸克以后，`start "" URL` 一律进夸克，
// 而她的房间是 h264/yuv420p 的本地素材 + SSE 长连接，换个内核就可能黑屏或卡住。
// 这里固定优先 Edge（Chromium 内核，和素材转码时验证过的那个一致），
// 其次火狐；两个都没装才退回系统默认（并明确说一句，不静默）。
//
// 用法：
//   node open-page.mjs http://127.0.0.1:8790/player-v9.html
//   node open-page.mjs "C:\...\她-离线演示.html"
//   node open-page.mjs --dry <目标>    只打印会用哪个浏览器，不真的打开
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const dry = argv.includes('--dry');
const target = argv.find((a) => !a.startsWith('--')) || 'http://127.0.0.1:8790/player-v9.html';

const env = process.env;
const PF = env.ProgramFiles || 'C:\\Program Files';
const PF86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
const LOCAL = env.LOCALAPPDATA || path.join(env.USERPROFILE || '', 'AppData', 'Local');
const HOME = env.USERPROFILE || 'C:\\Users\\Public';

// 顺序就是偏好顺序：Edge 在前（素材转码只按 Chromium 验过），火狐在后。
const BROWSERS = [
  {
    name: 'Edge',
    exe: [
      path.join(PF86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(PF, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(LOCAL, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ],
    args: (url) => ['--new-window', url],
  },
  {
    name: 'Firefox',
    exe: [
      path.join(PF, 'Mozilla Firefox', 'firefox.exe'),
      path.join(PF86, 'Mozilla Firefox', 'firefox.exe'),
      path.join(LOCAL, 'Mozilla Firefox', 'firefox.exe'),
      path.join(HOME, 'scoop', 'apps', 'firefox', 'current', 'firefox.exe'),
    ],
    args: (url) => ['-new-window', url],
  },
];

function pick() {
  for (const b of BROWSERS) {
    for (const p of b.exe) {
      try { if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return { ...b, path: p }; } catch { /* 路径不可读，跳过 */ }
    }
  }
  return null;
}

function launch(exe, args) {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
}

const browser = pick();
if (dry) {
  console.log(browser ? `would open with ${browser.name}: ${browser.path}` : 'no Edge / Firefox found; would fall back to system default');
  process.exit(0);
}

if (browser) {
  launch(browser.path, browser.args(target));
  console.log(`[打开] ${browser.name} · ${target}`);
  process.exit(0);
}

// 退路：系统默认浏览器。这里只能如实说明，选不了。
console.log('[打开] 没找到 Edge / 火狐，退回系统默认浏览器（可能是夸克）');
const ps = spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true });
ps.unref();
process.exit(0);
