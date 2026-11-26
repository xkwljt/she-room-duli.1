// P5「文档生成式」：接口清单从源码里抽，不手抄。
// 方案 §12 早就写过「文档内嵌全量源码会漂移」，所以这里只生成接口约定：路由、
// 方法、控制台频道、遥测字段、SSE 事件、人工开关、守护参数，全部读当前文件得出。
//
//   node gen-docs.mjs            重新生成 接口清单.md
//   node gen-docs.mjs --check    只核对有没有漂移（过期退出码 1，可挂进全套回归）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const read = (f, enc = 'utf8') => fs.readFileSync(path.join(ROOT, f), enc);
const serveSrc = read('serve.mjs');
const pageSrc = read('player-v9.html');
const superSrc = read('supervise.mjs');
const logSrc = read('log.mjs');
const batSrc = read('_launch-room.bat', 'latin1');
const model = JSON.parse(read('model-v9.json'));
const lines = serveSrc.split('\n');
const first = (re, src = serveSrc) => { const m = re.exec(src); return m ? m[1] : ''; };
const unique = (a) => [...new Set(a)].sort();

const version = first(/const VERSION = '([^']+)'/);
const mainPort = first(/set "SHE_PORT=(\d+)"/, batSrc) || '8790';
const mirrorPort = first(/set "SHE_MIRROR_PORT=(\d+)"/, batSrc) || '8780';
const bridge = first(/const BRIDGE = process\.env\.QQ_BRIDGE_URL \|\| '([^']+)'/);
const clipsEnv = 'SHE_CLIPS_DIR';

// ── 路由：路径 + 方法 + 源码里最近的一行注释当说明 ─────────────────────────
const getSet = new Set();
const postSet = new Set();
const notes = new Map();
lines.forEach((line, i) => {
  // 用 matchAll：一行里可能同时判两个路径（/api/room 与 /api/room/telemetry）。
  const hits = [...line.matchAll(/url\.pathname === '(\/api\/[^']+)'/g)].map(m => m[1]);
  for (const p of hits) {
    if (/req\.method === 'POST'/.test(line)) postSet.add(p);
    else {
      getSet.add(p);
      // 另一种写法：if (url.pathname === X) { if (req.method === 'POST') ... } else GET
      if (/req\.method === 'POST'/.test(lines.slice(i + 1, i + 3).join('\n'))) postSet.add(p);
    }
    if (!notes.has(p)) {
      for (let j = i - 1; j >= Math.max(0, i - 5); j -= 1) {
        const t = lines[j].trim();
        if (!t) continue;
        if (t.startsWith('//')) notes.set(p, t.replace(/^\/\/\s*/, '').replace(/[`|]/g, ''));
        break;
      }
    }
  }
});
// 补一类：`if (url.pathname === X) { ... if (req.method === 'POST') ... }` 里 POST 判断离得较远。
lines.forEach((line, i) => {
  if (!/req\.method === 'POST'/.test(line) || /url\.pathname ===/.test(line)) return;
  for (let j = i - 1; j >= Math.max(0, i - 12); j -= 1) {
    const hits = [...lines[j].matchAll(/url\.pathname === '(\/api\/[^']+)'/g)].map(m => m[1]);
    if (hits.length) { hits.forEach(p => postSet.add(p)); break; }
  }
});
const routes = new Map([...new Set([...getSet, ...postSet])].sort().map(p => [p, {
  method: postSet.has(p) ? (getSet.has(p) ? 'GET / POST' : 'POST') : 'GET',
  note: notes.get(p) || ''
}]));

// ── 控制台频道 / SSE 事件 / 遥测字段 ───────────────────────────────────────
const channelBlock = /const CONSOLE_CHANNELS = new Set\(\[([\s\S]*?)\]\);/.exec(serveSrc)?.[1] || '';
const channels = unique([...channelBlock.matchAll(/'(\/api\/[^']+)'/g)].map(m => m[1]));
const sseEvents = unique([
  // 事件名允许大写：2026-11-21 的 petTouch 就是驼峰，写成 [a-z]+ 会让它整个从文档里消失
  // （页面照旧能收到，文档里却查不到 —— 这种「文档比实现少一条」最难在排查时想到）。
  ...[...serveSrc.matchAll(/sseWrite\(res, '([A-Za-z]+)'/g)].map(m => m[1]),
  ...[...serveSrc.matchAll(/broadcast\('([A-Za-z]+)'/g)].map(m => m[1])
]);
const telemetryBlock = /fetch\('\/api\/room\/telemetry'[\s\S]{0,700}?body: JSON\.stringify\(\{([\s\S]*?)\}\)/.exec(pageSrc)?.[1] || '';
const telemetryKeys = unique([...telemetryBlock.matchAll(/^\s*([a-zA-Z]+):/gm)].map(m => m[1]));
const termKeys = unique([...pageSrc.matchAll(/data-term="([a-zA-Z]+)"/g)].map(m => m[1]));
const enabled = model?.terminal?.enabled || {};
const rotateMax = first(/maxBytes:\s*([\d\s*]+)/, logSrc).trim() || '512 * 1024';
const healthInterval = first(/SHE_HEALTH_INTERVAL_MS \|\|\s*([\d_]+)/, superSrc) || '15_000';
const failLimit = first(/SHE_HEALTH_FAIL_LIMIT \|\|\s*([\d_]+)/, superSrc) || '3';
const testFiles = fs.readdirSync(ROOT).filter(f => /^test-.*\.mjs$/.test(f)).sort();

const md = [];
const push = (...s) => md.push(...s);
push('# 她的房间 · 接口清单（自动生成）', '');
push('> 由 `gen-docs.mjs` 从当前源码抽取，**不要手改**。改了源码就跑 `node gen-docs.mjs` 重新生成；');
push('> `node gen-docs.mjs --check` 用来核对有没有漂移（清单过期时退出码 1）。', '');
push('## 1. 版本与端口', '');
push('| 项 | 值 | 来源 |', '| --- | --- | --- |');
push(`| 代码版本 | ${version} | serve.mjs VERSION / status.mjs / _launch-room.bat 三处一致 |`);
push(`| 主口（页面 / SSE / 控制台） | ${mainPort} | _launch-room.bat SHE_PORT |`);
push(`| 只读镜像（qq-bridge 用） | ${mirrorPort} | _launch-room.bat SHE_MIRROR_PORT |`);
push(`| 桥接 | ${bridge} | serve.mjs BRIDGE |`);
push(`| 三段素材根目录 | 环境变量 \`${clipsEnv}\`，其次是 she/local-paths.json，缺省是仓库里的 clips/ | serve.mjs CLIPS_ROOT（解析在 she/paths.mjs） |`);
push(`| 控制台令牌 | 服务端从 qq-bridge/state/console-token 读，页面永远拿不到 | serve.mjs consoleToken() |`);
push('');
push('## 2. HTTP 接口', '');
push('| 路径 | 方法 | 源码注释 |', '| --- | --- | --- |');
for (const p of [...routes.keys()].sort()) {
  const r = routes.get(p);
  push(`| \`${p}\` | ${r.method} | ${r.note || '—'} |`);
}
push('');
push('方法列从源码静态推断；GET/POST 共用同一个 `if` 的接口会合并标成 `GET / POST`，以源码为准。');
push('说明：`/api/room` 的 POST 是老页面/外部工具的兼容入口，`/api/room/telemetry` 是新宿主的遥测口，');
push('两条路都在服务端合成权威处境；`/api/console` 是人工操作的统一网关。');
push('静态资源（`/player-v9.html`、`/model-v9.json`、`/clips/*`、`/api/artwork/file`）由 `sendFile()` 提供，');
push('支持 Range / 206；JSON、SSE、静态资源共用同一组跨源头。', '');
push('## 3. 控制台网关（人工操作，页面唯一写入口）', '');
push('页面所有开关只发 `POST /api/console {channel, payload}`，服务端按白名单改道到老接口。', '');
push('| 频道 | 用途 |', '| --- | --- |');
const channelUse = {
  '/api/link': '三段链路 / 手工总闸',
  '/api/awareness': '处境注入总闸',
  '/api/terminal': '五个末端能力开关',
  '/api/reading': '换书',
  '/api/reading/import': '导入 txt/md/epub 到书架',
  '/api/artwork/setting': '发画给我总闸'
};
for (const c of channels) push(`| \`${c}\` | ${channelUse[c] || '—'} |`);
push('');
push('## 4. 播放器 → 服务端：最小遥测', '');
push('`POST /api/room/telemetry`，页面只报这几件播放引擎才知道的事实；其余（位置名、灯光、');
push('亮着哪几块、任务名、房间记忆）由服务端从 `model-v9.json` 推，页面**不写权威处境**。', '');
push('| 字段 | 含义 |', '| --- | --- |');
const telemetryUse = {
  clientId: '页面身份（sessionStorage，刷新沿用、不同标签页独立）',
  state: '身体现在处于哪个状态', goingTo: '正在往哪走（过渡中）',
  task: '手上挂着的末端任务', awareness: '屏幕那句第三人称字幕',
  sinceMs: '在当前位置待了多久', quietMs: '多久没人说话'
};
for (const k of telemetryKeys) push(`| \`${k}\` | ${telemetryUse[k] || '—'} |`);
push('');
push('## 5. 服务端 → 播放器：SSE `/api/room/stream`', '');
push('| 事件 | 内容 |', '| --- | --- |');
const sseUse = {
  hello: '连上时报版本与命令游标 lastId，页面按它补拉、不重放老命令',
  commands: '命令一入队就推，不受后台标签页定时器节流影响',
  heartbeat: '20 秒一次；页面 60 秒收不到就主动重连',
  room: '服务端合成的权威处境（state / atName / doing / goingTo / task / source），页面只读',
  petTouch: '他戳/拎/扔她之后推一条（同一次打扰已合并，带次数），不用轮询就知道刚发生过什么'
};
for (const e of sseEvents) push(`| \`${e}\` | ${sseUse[e] || '—'} |`);
push('');
push('页面侧另有 `/api/commands?since=` 轮询兜底（1.5 秒）、`pagehide` 主动注销长连接、');
push('`pageshow`/前台焦点恢复立刻补拍。换宿主时照这一节接即可，不用动内核。', '');
push('## 6. 人工开关（默认保守，关键操作不自动）', '');
push('| 开关 | 当前默认 | 位置 |', '| --- | --- | --- |');
for (const k of Object.keys(enabled)) {
  push(`| 末端·${k} | ${enabled[k] ? '开' : '关'} | model-v9.json terminal.enabled / 页面高级区 |`);
}
if (termKeys.length) push(`| 页面高级区开关 | ${termKeys.length} 个 | data-term：${termKeys.map(k => '`' + k + '`').join('、')} |`);
push(`| 小说总开关 reading.enabled | ${model?.reading?.enabled ? '开' : '关'} | model-v9.json reading |`);
push(`| 链路判定 link.mode | ${model?.link?.mode || 'auto'} | model-v9.json link |`);
push('| 发画给我 | 页面「发画给我」按钮 | POST /api/console → /api/artwork/setting |');
push('| 强制睡 / 醒 | 页面链路区 | /api/link forceSleep / forceWake |');
push('| 守护「只报不重启」 | 放一个 `.room-no-auto-restart` 空文件 | supervise.mjs |');
push('| 彻底停服 | 根目录「5 停止房间服务.bat」写 `.room-stop` | supervise.mjs |');
push('');
push('## 7. 稳定性', '');
push(`- 日志按大小轮转：日记/错误日志/守护日志，阈值 ${rotateMax} 字节，最多留 .1/.2/.3 三份（log.mjs）。`);
const healthSeconds = Number(String(healthInterval).replace(/_/g, '')) / 1000;
push(`- 守护每 ${healthSeconds} 秒探一次 \`/api/health\`，连续 ${failLimit} 次不回话判定卡死并拉起；进程退出 3 秒拉起。`);
push('- 页面：rAF 主驱动 + `setInterval` 兜底 + 挂钟补时 + 前台 flush；SSE 退避重连 + 心跳超时重连。');
push('- 第一版 `model.json` / `player.html` / 所有 mp4 素材零改动，随时能回退。');
push('');
push('## 8. 测试与入口', '');
push(`- 全套回归：\`cd 桌面/镜头/其他内容/she && node run-all-tests.mjs\`（当前 ${testFiles.length} 个 \`test-*.mjs\`）。`);
push('- 根目录「8 跑全套测试.bat」是同一个入口的双击版。');
push('- `verify-p1.mjs` 会把真机留在调试态、`verify-timeline.mjs` 引用的 baseline 已不存在，两个都不进全套。');
push('');
push('## 9. 换宿主（网络壁纸 / 桌面外壳）接入顺序', '');
push('1. 新宿主打开 `http://127.0.0.1:' + mainPort + '/player-v9.html`（或自己实现播放器），静态资源已带跨源头。');
push('2. 订阅 `/api/room/stream` 的 `commands` / `room` 事件；按 `hello.lastId` 补拉 `/api/commands`。');
push('3. 只上报 §4 那一份最小遥测；**不要**自己拼一份处境快照写回来。');
push('4. 人工开关一律走 `POST /api/console`（§3 白名单），不要直连老接口。');
push('5. 素材根目录用 `SHE_CLIPS_DIR` / 服务端 `/clips/` 白名单，别把 mp4 路径写死在宿主里。');
push('6. 播放时序（fps / 冻帧 / 不跳帧）仍在页面侧，替换宿主时照 §7 保留那四层补偿。');
push('');

const output = md.join('\n');
const target = path.join(ROOT, '接口清单.md');
if (process.argv.includes('--check')) {
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').trimEnd() : '';
  if (current !== output.trimEnd()) {
    console.error('接口清单已过期：请跑 node gen-docs.mjs 重新生成');
    process.exit(1);
  }
  console.log(`接口清单已同步：${routes.size} 个 API / ${channels.length} 个控制台频道 / ${sseEvents.length} 个 SSE 事件`);
  process.exit(0);
}
fs.writeFileSync(target, output, 'utf8');
console.log(`已生成 接口清单.md：${routes.size} 个 API / ${channels.length} 个控制台频道 / ${sseEvents.length} 个 SSE 事件`);
