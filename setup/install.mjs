#!/usr/bin/env node
// 「她的房间」安装器 —— 双击根目录的「安装.bat」就是它。
//
// 它做的事很少，而且每一步都先说清楚：
//   1. 体检：这台机器上 Node、DeepSeek Harness、桌宠插件、角色包、ffmpeg、QQ 桥接各是什么状态。
//   2. 把这台机器的实际路径记到 she/local-paths.json（只此一个文件，删掉就还原）。
//   3. 如果 QQ 桥接已经有 config.json 而里面还没有「房间」这一段：先备份，再补上。
//   4. 只在明确加了 --patch-pet 时，才去改桌宠插件和角色包（见下）。
//
// 不带参数 = 体检 + 第 2、3 步；--check = 只体检，一个字节都不写；
// --patch-pet = 额外执行 she/patch-pet-modes.mjs（这一步会改 %USERPROFILE%\.dsh 里的
//               桌宠插件文件和角色包的 pet.json，脚本自己会先备份，随时可回退）。
//
// 它不会做：装 Node、装 DeepSeek Harness、登录 QQ、启动任何服务、联网下载东西。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bridgeDir, petPluginDir, petPluginLib, petJsonPath, projectRoot, SHE_DIR } from '../she/paths.mjs';

const args = process.argv.slice(2);
const CHECK_ONLY = args.includes('--check');
const PATCH_PET = args.includes('--patch-pet');
const PET_ARG = (args.find((a) => a.startsWith('--pet=')) || '').slice('--pet='.length);
const ROOT = projectRoot();
const DSH = path.join(os.homedir(), '.dsh');
const DEFAULT_BRIDGE = path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace', 'qq-bridge');
const BUNDLED_BRIDGE = path.join(ROOT, 'qq-bridge');

let bad = 0;
let warn = 0;
const ok = (msg) => console.log('  [OK]   ' + msg);
const warn_ = (msg, hint) => { warn += 1; console.log('  [..]   ' + msg + (hint ? '\n         → ' + hint : '')); };
const fail = (msg, hint) => { bad += 1; console.log('  [X]    ' + msg + (hint ? '\n         → ' + hint : '')); };
const line = (t = '') => console.log(t);
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const onPath = (exe) => {
  const r = process.platform === 'win32' ? spawnSync('where', [exe], { shell: true }) : spawnSync('which', [exe]);
  return r.status === 0 && String(r.stdout || '').trim().length > 0;
};
const listening = (port) => new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1' });
  const done = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(600, () => done(false));
  s.on('connect', () => done(true));
  s.on('error', () => done(false));
});

line();
line('  她的房间 · 安装器' + (CHECK_ONLY ? '（只检查，不改动）' : ''));
line('  ' + '-'.repeat(46));
line('  仓库位置：' + ROOT);
line();
// 一键脚本（.bat）是 GBK 编码、由中文 cmd 逐字节读的：路径里有中文、空格或特殊符号时，
// node 输出的路径会被读成乱码（BRIDGE 找不到）、带引号的命令也会出怪毛病。这里直接拦住并说清楚。
if (/[^\x00-\x7f]/.test(ROOT)) {
  fail('仓库路径里有中文（或别的非英文字符）：' + ROOT, '把整个文件夹移到纯英文路径下再运行，例如 D:\\she-room。');
} else if (/[ &!%^()=;,]/.test(ROOT)) {
  warn_('仓库路径里有空格或特殊符号（& ! % ^ 等）：' + ROOT, '最好移到只用「英文、数字、下划线、短横线」的路径下，例如 D:\\she-room。');
} else {
  ok('仓库路径是纯英文、没有特殊符号');
}
line();

// ── 1. 基础环境 ──────────────────────────────────────────────
line('[1] 基础环境');
if (process.platform !== 'win32') {
  warn_('这不是 Windows：一键脚本（.bat）和桌面操作（鼠标钩子、窗口）用不了，房间页面本身可以跑。');
} else {
  ok('Windows');
}
const nv = process.versions.node.split('.').map(Number);
if (nv[0] > 22 || (nv[0] === 22 && nv[1] >= 13)) ok('Node.js ' + process.versions.node);
else fail('Node.js ' + process.versions.node + ' 太旧（需要 22.13 以上）', '打开一次 DeepSeek Harness 桌面端，或到 nodejs.org 装 LTS 版。');
// Harness 自带的运行时只有 node.exe、没有 npm：装桥接依赖（npm install）会失败，所以要单独看一眼。
if (onPath('npm')) ok('npm（装桥接依赖要用）');
else fail('PATH 里找不到 npm', 'DeepSeek Harness 自带的 Node 只有 node.exe。装一份完整 Node.js 22.13+（自带 npm）：winget install OpenJS.NodeJS.LTS，或到 nodejs.org 装 LTS 版，装完重开一次窗口再运行。');
if (onPath('ffmpeg') && onPath('ffprobe')) ok('ffmpeg（她「抬眼看屏幕」「给房间拍照」要用）');
else warn_('PATH 里找不到 ffmpeg / ffprobe', '不装也能养，只是「看屏幕」「看房间」这两个功能会如实说做不到。装法：winget install Gyan.FFmpeg，或问 DeepSeek「帮我装 ffmpeg」。');

// ── 2. 素材 ──────────────────────────────────────────────────
line();
line('[2] 房间视频');
const clipsDir = path.join(ROOT, 'clips');
let clipCount = 0;
try { clipCount = fs.readdirSync(clipsDir, { recursive: true }).filter((f) => String(f).endsWith('.mp4')).length; } catch { clipCount = 0; }
const model = readJson(path.join(SHE_DIR, 'model-v9.json'));
const need = model ? Object.values(model.clips || {}).filter((c) => c && typeof c.src === 'string' && c.src.startsWith('clips/')).length : 0;
if (need && clipCount >= need) ok(clipCount + ' 段视频都在（配置里登记 ' + need + ' 段）');
else fail('clips/ 里只找到 ' + clipCount + ' 段，配置要 ' + need + ' 段', '重新下载完整发布包（别只下一部分），或确认解压软件没有漏文件。');
if (fs.existsSync(path.join(SHE_DIR, 'serve.mjs')) && fs.existsSync(path.join(SHE_DIR, 'player-v9.html'))) ok('房间内核文件齐全');
else fail('she/ 里缺文件', '重新下载完整发布包。');

// ── 3. DeepSeek Harness 与桌宠 ──────────────────────────────
line();
line('[3] DeepSeek Harness 与桌宠');
if (fs.existsSync(DSH)) ok('找到 ' + DSH);
else fail('找不到 ' + DSH, '先安装并打开一次 DeepSeek Harness 桌面端。');
const pluginDir = petPluginDir();
if (fs.existsSync(path.join(pluginDir, 'package.json'))) {
  const pkg = readJson(path.join(pluginDir, 'package.json'));
  ok('桌宠插件 dsh-pet ' + (pkg?.version || '?') + '（' + pluginDir + '）');
} else {
  fail('没装桌宠插件 dsh-pet', '在 DeepSeek Harness 的「插件管理」里安装框填 dsh-pet，装完重开 Harness。');
}
let pets = [];
try { pets = fs.readdirSync(path.join(DSH, 'pets')).filter((d) => fs.existsSync(path.join(DSH, 'pets', d, 'pet.json'))); } catch { pets = []; }
if (pets.length) ok('角色包：' + pets.join('、'));
else warn_('~/.dsh/pets/ 下没有角色包', '桌面上那只角色要玩家自己装（皮肤中心或自制），发布包不带任何角色包。');
const petJson = PET_ARG ? path.join(DSH, 'pets', PET_ARG, 'pet.json') : petJsonPath();
const petId = path.basename(path.dirname(petJson));
if (PET_ARG && !fs.existsSync(petJson)) fail('没有名为 ' + PET_ARG + ' 的角色包', '现有：' + (pets.join('、') || '无'));
else ok('房间会操纵的角色包：' + petId);
if (!PET_ARG && pets.length > 1) warn_('装了多个角色包，默认用第一个（' + petId + '）', '想指定别的：安装.bat 之后运行  node setup\\install.mjs --pet=<包名>。');
const lib = petPluginLib();
if (fs.existsSync(lib)) {
  const patched = fs.readFileSync(path.join(path.dirname(lib), 'client.js'), 'utf8').includes('const POLL_MS = 250;');
  ok(patched ? '桌宠插件已改造过（动作口子 + 走路不瞬移）' : '桌宠插件还没改造（可选，见下方说明）');
} else {
  warn_('找不到桌宠插件的 lib/index.js，改造脚本用不了', 'dsh-pet 版本可能不同；桌面上那一百多个小动作点播会受影响，房间本身不受影响。');
}

// ── 4. QQ 桥接 ───────────────────────────────────────────────
line();
line('[4] QQ 桥接');
let bridge = '';
let bridgeHow = '';
if (process.env.QQ_BRIDGE_DIR && fs.existsSync(path.join(process.env.QQ_BRIDGE_DIR, 'package.json'))) {
  bridge = path.resolve(process.env.QQ_BRIDGE_DIR); bridgeHow = '环境变量 QQ_BRIDGE_DIR';
}
const saved = readJson(path.join(SHE_DIR, 'local-paths.json'))?.bridgeDir;
if (!bridge && saved && fs.existsSync(path.join(saved, 'package.json'))) { bridge = path.resolve(saved); bridgeHow = '上次安装记下的路径'; }
if (!bridge && fs.existsSync(path.join(DEFAULT_BRIDGE, 'package.json'))) { bridge = DEFAULT_BRIDGE; bridgeHow = '官方默认安装位置'; }
if (!bridge && fs.existsSync(path.join(BUNDLED_BRIDGE, 'package.json'))) { bridge = BUNDLED_BRIDGE; bridgeHow = '发布包自带的这份（qq-bridge/）'; }
if (bridge) ok('桥接目录：' + bridge + '（' + bridgeHow + '）');
else fail('没找到 QQ 桥接', '发布包里自带一份改好的（qq-bridge/），按 README 第 3 步把它装起来。');
const cfgPath = bridge ? path.join(bridge, 'config.json') : '';
const cfg = cfgPath ? readJson(cfgPath) : null;
if (bridge && cfg) {
  if (cfg.socialV2?.sheRoom?.url) ok('桥接配置里已经有「房间」这一段（指向 ' + cfg.socialV2.sheRoom.url + '）');
  else if (CHECK_ONLY) warn_('桥接配置里还没有「房间」这一段', '运行一次「安装.bat」会先备份再补上。');
  else warn_('桥接配置里还没有「房间」这一段', '下面第 [6] 步会先备份再补上。');
} else if (bridge) {
  warn_('桥接还没有 config.json', '到 ' + bridge + ' 里把 config.example.json 复制一份改名为 config.json，按里面的注释填 QQ 相关的三项。');
}
if (bridge && !fs.existsSync(path.join(bridge, 'node_modules'))) warn_('桥接依赖还没装', '到 ' + bridge + ' 里运行  npm install');
// 桥接要登记在玩家真正在用的那个 DSH profile 里（桌面端通常是 desktop）。
// 挨个 profile 找：任何一个的 cordis.patch.yml 里有 mcp-snowluma 就算挂上了。
const profilesDir = path.join(DSH, 'profiles');
let profiles = [];
try { profiles = fs.readdirSync(profilesDir).filter((d) => fs.existsSync(path.join(profilesDir, d))); } catch { profiles = []; }
const registeredIn = profiles.filter((d) => {
  const y = path.join(profilesDir, d, 'cordis.patch.yml');
  try { return fs.readFileSync(y, 'utf8').includes('mcp-snowluma'); } catch { return false; }
});
if (registeredIn.length) ok('桥接已经挂进 DeepSeek Harness（profile：' + registeredIn.join('、') + '）');
else warn_('桥接还没挂进 DeepSeek Harness',
  '到桥接目录运行  node scripts/setup-dsh.mjs ' + (profiles[0] || 'desktop')
  + '  （最后那个词是 profile 名：看 ' + profilesDir + ' 下有哪个文件夹就填哪个，桌面端一般是 desktop；'
  + '不带参数会装进没人用的 web）。装完重启 DeepSeek Harness。她要靠这一步才有 she_room 这个工具。');
if (await listening(3100)) ok('桥接正在运行（3100）');
else warn_('桥接没在运行', '房间可以单独先开；要她在 QQ 上有反应，得把桥接启动起来。');

// ── 5. 端口 ──────────────────────────────────────────────────
line();
line('[5] 端口');
for (const [port, who] of [[8790, '房间主口'], [8780, '房间只读镜像（桥接读处境用）'], [7340, '桌宠'], [3100, 'QQ 桥接']]) {
  const busy = await listening(port);
  if (port === 7340 || port === 3100) { if (busy) ok(who + ' ' + port + ' 在线'); else warn_(who + ' ' + port + ' 没开'); continue; }
  if (busy) {
    let ours = false;
    try {
      const health = await fetch('http://127.0.0.1:' + port + '/api/health', { signal: AbortSignal.timeout(1500) }).then((r) => r.json());
      ours = health?.ok === true && String(health?.clipsRoot || '') === path.resolve(clipsDir);
      if (ours) ok(who + ' ' + port + ' 已经是这份房间在用');
    } catch { ours = false; }
    if (!ours) fail(who + ' ' + port + ' 被别的程序占着', '多半是另一份房间还开着：到那份里双击「5 停止房间服务.bat」，或关掉占用端口的程序。');
  } else ok(who + ' ' + port + ' 空闲');
}

// ── 6. 写入本机路径 ──────────────────────────────────────────
line();
line('[6] 写入本机路径');
const local = {
  bridgeDir: bridge || path.join(BUNDLED_BRIDGE),
  petId,
  note: '这台机器的实际路径，由 setup/install.mjs 生成。删掉这个文件就回到默认值。',
  installedAt: new Date().toISOString(),
};
if (CHECK_ONLY) {
  line('  （只检查，没写）将要记录的是：');
} else {
  if (bridge === BUNDLED_BRIDGE && !fs.existsSync(path.join(bridge, 'config.json'))) {
    warn_('用的是发布包自带的桥接，但它还没有 config.json', '先按 README 第 3 步把桥接装好，再运行一次「安装.bat」。');
  }
  fs.writeFileSync(path.join(SHE_DIR, 'local-paths.json'), JSON.stringify(local, null, 2) + '\n', 'utf8');
  ok('已写入 she/local-paths.json');
}
line('         桥接目录：' + local.bridgeDir);
line('         角色包：' + local.petId);

// 桥接配置里补「房间」一段（先备份）
if (!CHECK_ONLY && cfg && !cfg.socialV2?.sheRoom) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const bak = cfgPath + '.bak-she-room-' + stamp;
  try {
    fs.copyFileSync(cfgPath, bak);
    cfg.socialV2 = cfg.socialV2 || {};
    cfg.socialV2.sheRoom = {
      enabled: true, includeInPrompt: true, maxAgeMs: 15000,
      url: 'http://127.0.0.1:8790', pollMs: 2000, maxRequests: 30, v2: true,
      sendGate: { waitMs: 26000 },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
    ok('桥接配置已补上「房间」一段（原文件备份在 ' + path.basename(bak) + '）');
  } catch (e) {
    fail('补桥接配置失败：' + (e?.message || e), '手动把 config.example.json 里 socialV2.sheRoom 那一段抄进 config.json。');
  }
}

// ── 7. 角色包改造（可选，显式要求才做） ──────────────────────
line();
line('[7] 桌宠改造（可选）');
const wantPatch = PATCH_PET;
if (!wantPatch) {
  line('  没要求做，跳过。');
  line('  这一步会改两处：① 桌宠插件 dsh-pet 的两个文件（放开动作数量上限、走路不瞬移、');
  line('  不再跟着 DeepSeek 的状态乱动）；② 角色包 ' + petId + ' 的 pet.json（登记 26 个动作口子）。');
  line('  脚本自己会先备份，随时能还原。想要的话运行：  node setup\\install.mjs --patch-pet');
} else if (CHECK_ONLY) {
  const r = spawnSync(process.execPath, [path.join(SHE_DIR, 'patch-pet-modes.mjs'), '--check', '--pet=' + petId], { stdio: 'inherit' });
  if (r.status === 0) ok('角色包改造自检通过'); else warn_('角色包改造自检有未通过项（见上）', '去掉 --check 运行  node setup\\install.mjs --patch-pet  执行一次。');
} else {
  const r = spawnSync(process.execPath, [path.join(SHE_DIR, 'patch-pet-modes.mjs'), '--pet=' + petId], { stdio: 'inherit' });
  if (r.status === 0) ok('桌宠改造完成'); else fail('桌宠改造有未通过项（见上）', '多半是 dsh-pet 版本不同；不做也行，只是桌面上部分小动作点播不了。');
}

// ── 收尾 ─────────────────────────────────────────────────────
line();
line('  ' + '-'.repeat(46));
const city = model?.weather?.city;
if (city) line('  别忘了：she/model-v9.json 里的 weather 现在写的是「' + city + '」。');
if (city) line('            换成你自己的城市：改 city / lat / lon 三项（搜「城市名 经纬度」就有）。');
line();
if (bad) {
  line('  有 ' + bad + ' 项必须先处理（上面标 [X] 的），处理完再运行一次「安装.bat」。');
} else if (CHECK_ONLY) {
  line('  检查完了：没有拦路的问题' + (warn ? '，有 ' + warn + ' 项可选' : '') + '。');
} else {
  line('  装好了。接下来：');
  line('    1. 双击「1 一键启动全部.bat」');
  line('    2. 浏览器会自己打开那间屋；在 QQ 上跟她说句话试试。');
  line('    3. 哪儿不对就双击「3 检查连接状态.bat」，或再运行一次「安装.bat」。');
  if (warn) line('  （上面标 [..] 的是可选项，不影响先把房间开起来。）');
}
line();
process.exit(bad ? 1 : 0);
