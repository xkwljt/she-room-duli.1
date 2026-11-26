// 验收：她的「眼睛」（screen-eye.mjs）—— 瞄一眼他的屏幕。
//
// 覆盖 ① 窗口表：系统进程 / GUID 标题要扔掉，人开的窗口要留下，标题里的逗号不能把 CSV 拆错；
// ② 一句话：几个窗口怎么说、认不出来怎么说、标签怎么用；
// ③ 一眼：截屏 + 数窗口 + 拼句子，全程假 IO，零真实截屏；
// ④ 限流：一分钟内看太多次就不看了；
// ⑤ 打标挂了不许影响「看见了」这件事；
// ⑥ 服务侧真接上了（源码级断言）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseAppWindows, parsePsWindows, composeLook, screenEyeConf, createScreenEye, SCREEN_EYE_DEFAULTS
} from './screen-eye.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};

// ── 一段真的 tasklist 输出（截过，含中文标题、系统窗口、GUID 标题） ──────
const TASKLIST = [
  '"dwm.exe","1236","Console","1","12,345 K","Running","USER\\x","0:01:20","DWM Notification Window"',
  '"svchost.exe","1132","Services","0","8,000 K","Unknown","NT AUTHORITY\\SYSTEM","0:00:03","Windows Push Notifications Platform"',
  '"WorkBuddy.exe","8844","Console","1","250,000 K","Running","USER\\x","0:12:00","WorkBuddy - 排查画面不动问题"',
  '"chrome.exe","9911","Console","1","300,000 K","Running","USER\\x","0:30:00","DeepSeek - Google Chrome"',
  '"nvcontainer.exe","5000","Console","1","20,000 K","Running","USER\\x","0:00:01","{2A335767-FC94-417F-ABC4-B4122ADBEE60}"',
  '"Code.exe","3322","Console","1","400,000 K","Running","USER\\x","0:40:00","serve.mjs - 其他内容 - Visual Studio Code"',
  '"explorer.exe","4444","Console","1","90,000 K","Running","USER\\x","0:02:00","Program Manager"',
  '"QQ.exe","7777","Console","1","180,000 K","Running","USER\\x","0:05:00","大肥鱼, 和小鱼"'
].join('\r\n');

/** 实际走的那条通道（PowerShell）的输出，同一批窗口。 */
const PS_TEXT = [
  'WorkBuddy|WorkBuddy - 排查画面不动问题',
  'Code|serve.mjs - 其他内容 - Visual Studio Code',
  'firefox|她 · 她的房间（第二版） — Mozilla Firefox',
  'QQ|大肥鱼, 和小鱼',
  'dwm|DWM Notification Window',
  'explorer|Program Manager'
].join('\r\n');

console.log('\n[1] 窗口表：谁算人开的窗口');
{
  const apps = parseAppWindows(TASKLIST);
  const names = apps.map((a) => a.name.toLowerCase());
  ok('留下 WorkBuddy', names.includes('workbuddy.exe'));
  ok('留下 Code', names.includes('code.exe'));
  ok('留下 QQ（标题里有逗号也没拆坏）', apps.some((a) => a.title === '大肥鱼, 和小鱼'));
  ok('扔掉 dwm', !names.includes('dwm.exe'));
  ok('扔掉 svchost', !names.includes('svchost.exe'));
  ok('扔掉 GUID 标题的 nvcontainer', !names.includes('nvcontainer.exe'));
  ok('扔掉 Program Manager（不是他在用的东西）', !names.includes('explorer.exe'));
  ok('按标题长度排，信息最多的在前', apps[0].title.length >= apps[apps.length - 1].title.length);
  const only2 = parseAppWindows(TASKLIST, { limit: 2 });
  ok('limit 生效', only2.length === 2);
  ok('空输入不炸', parseAppWindows('').length === 0);
  ok('乱输入不炸', parseAppWindows('hello,world\n\n,,,').length === 0);
}

console.log('\n[1b] PowerShell 那一路：进程名|标题');
{
  // 实际输出长这样（Get-Process 的 ProcessName 不带 .exe）
  const PS = [
    'dwm|DWM Notification Window',
    'svchost|Windows Push Notifications Platform',
    'WorkBuddy|WorkBuddy - 排查画面不动问题',
    'Code|serve.mjs - 其他内容 - Visual Studio Code',
    'QQ|大肥鱼, 和小鱼',
    'ApplicationFrameHost|Nahimic',
    'explorer|Program Manager',
    'firefox|她 · 她的房间（第二版） — Mozilla Firefox'
  ].join('\r\n');
  const apps = parsePsWindows(PS);
  const names = apps.map((a) => a.name);
  ok('留下 WorkBuddy', names.includes('WorkBuddy'));
  ok('留下 Code', names.includes('Code'));
  ok('留下 Firefox（标题带破折号也不拆坏）', apps.some((a) => a.title.includes('她的房间')));
  ok('标题里带逗号也完整', apps.some((a) => a.title === '大肥鱼, 和小鱼'));
  ok('扔掉 dwm / svchost', !names.includes('dwm') && !names.includes('svchost'));
  ok('扔掉 Program Manager', !names.includes('explorer'));
  ok('扔掉 ApplicationFrameHost 的杂窗', !apps.some((a) => a.title === 'Nahimic'));
  ok('坏行不炸（没有竖线的行直接忽略）', parsePsWindows('garbage-line\n\n|x').length === 0);
  ok('空输入不炸', parsePsWindows('').length === 0);
  ok('limit 生效', parsePsWindows(PS, { limit: 2 }).length === 2);
}

console.log('\n[2] 一句话：只陈述，不推断');
{
  const one = composeLook({ apps: [{ name: 'Code.exe', title: 'serve.mjs - Visual Studio Code' }] });
  ok('单个窗口说得出名字', one.includes('serve.mjs'));
  ok('结尾是句号', one.endsWith('。'));

  const multi = composeLook({
    apps: [
      { name: 'WorkBuddy.exe', title: 'WorkBuddy - 排查画面不动问题' },
      { name: 'chrome.exe', title: 'DeepSeek - Google Chrome' }
    ]
  });
  ok('两个窗口都提到', multi.includes('WorkBuddy') && multi.includes('DeepSeek'));

  const none = composeLook({ apps: [] });
  ok('没数到窗口就说认不出来', none.includes('认不出来'));
  ok('认不出来也不编内容', !none.includes('他正在'));

  const ui = composeLook({ apps: [{ name: 'a', title: '某应用 - 标题' }], tags: ['user_interface', 'english_text'] });
  ok('有界面+文字 → 说画面上大半是界面和字', ui.includes('界面和字'));

  const noTag = composeLook({ apps: [{ name: 'a', title: '某应用 - 标题' }], tags: [] });
  ok('没标签就不提画面内容', !noTag.includes('画面上'));
}

console.log('\n[3] 一眼：假 IO 走完整条路');
{
  let ffmpegArgs = '';
  let tasklistCalled = 0;
  const fakeExec = async (cmd, args) => {
    if (cmd === 'ffmpeg') { ffmpegArgs = args.join(' '); return ''; }
    tasklistCalled += 1;
    return PS_TEXT;
  };
  const fakeFs = {
    mkdir: async () => {},
    stat: async () => ({ size: 52_000 }),
    readFile: async () => Buffer.from('fake-jpeg')
  };
  let t = 1_000_000;
  const eye = createScreenEye({
    conf: { ...screenEyeConf({}), tag: false },
    root: ROOT,
    execFile: fakeExec,
    fsImpl: fakeFs,
    now: () => (t += 10)
  });

  const r = await eye.look();
  ok('看一眼成功', r.ok === true);
  ok('拿到了窗口表', Array.isArray(r.apps) && r.apps.length > 0);
  ok('一句话里有窗口名', /WorkBuddy|serve\.mjs|DeepSeek/.test(r.line));
  ok('截屏真的调了 ffmpeg 的 gdigrab', /gdigrab/.test(ffmpegArgs) && /desktop/.test(ffmpegArgs));
  ok('截图缩到配置宽度', ffmpegArgs.includes('scale=' + SCREEN_EYE_DEFAULTS.width));
  ok('没要标签时不打标', Array.isArray(r.tags) && r.tags.length === 0);
  ok('数窗口只调了一次', tasklistCalled === 1);

  const last = eye.last();
  ok('last() 记得上一眼', last.line === r.line && last.path === r.path);
  ok('status() 同步可读', eye.status().lastLine === r.line);

  // 截屏失败：文件小得像没写成功
  const blindEye = createScreenEye({
    conf: { ...screenEyeConf({}), tag: false },
    root: ROOT,
    execFile: async () => '',
    fsImpl: { mkdir: async () => {}, stat: async () => ({ size: 12 }), readFile: async () => Buffer.alloc(0) },
    now: () => 2_000_000
  });
  const blind = await blindEye.look();
  ok('截不到图就如实说 capture-empty', blind.ok === false && blind.error === 'capture-empty');
}

console.log('\n[4] 限流：别一分钟盯几十眼');
{
  let t = 5_000_000;
  const eye = createScreenEye({
    conf: { ...screenEyeConf({ eye: { maxPerMin: 3 } }), tag: false },
    root: ROOT,
    execFile: async (cmd) => (cmd === 'ffmpeg' ? '' : PS_TEXT),
    fsImpl: { mkdir: async () => {}, stat: async () => ({ size: 52_000 }), readFile: async () => Buffer.alloc(0) },
    now: () => t
  });
  const a = await eye.look();
  const b = await eye.look();
  const c = await eye.look();
  const d = await eye.look();
  ok('前三眼都看得到', a.ok && b.ok && c.ok);
  ok('第四眼被拦下', d.ok === false && d.error === 'too-many-looks');
  ok('被拦时还带回上一眼的句子', typeof d.line === 'string' && d.line.length > 0);

  t += 61_000;
  const e = await eye.look();
  ok('过一分钟又能看', e.ok === true);
}

console.log('\n[5] 打标挂了不影响「看见了」');
{
  const eye = createScreenEye({
    conf: { ...screenEyeConf({}), tag: true, comfy: 'http://127.0.0.1:1' },
    root: ROOT,
    execFile: async (cmd) => (cmd === 'ffmpeg' ? '' : PS_TEXT),
    fsImpl: { mkdir: async () => {}, stat: async () => ({ size: 52_000 }), readFile: async () => Buffer.from('x') },
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    now: () => 9_000_000
  });
  const r = await eye.look({ withTags: true });
  ok('图还是看到了', r.ok === true);
  ok('标签是空的而不是报错', Array.isArray(r.tags) && r.tags.length === 0);
  ok('句子照样给出来', r.line.length > 0);
}

console.log('\n[6] 配置：关掉就是关掉');
{
  const off = screenEyeConf({ eye: { enabled: false } });
  ok('enabled:false 读得出', off.enabled === false);
  const eye = createScreenEye({ conf: off, root: ROOT, execFile: async () => '', fsImpl: { mkdir: async () => {} } });
  const r = await eye.look();
  ok('关掉后看一眼直接拒绝', r.ok === false && r.error === 'disabled');
  ok('配置缺字段有兜底', screenEyeConf({}).width === SCREEN_EYE_DEFAULTS.width);
  ok('model-v9.json 里有 eye 段', model.eye && typeof model.eye === 'object');
  ok('eye 段默认开着', model.eye.enabled !== false);
}

console.log('\n[7] 处境里那句「刚才看见」：第一人称、会过期、不编');
{
  let t = 20_000_000;
  const eye = createScreenEye({
    conf: { ...screenEyeConf({}), tag: false },
    root: ROOT,
    execFile: async (cmd) => (cmd === 'ffmpeg' ? '' : PS_TEXT),
    fsImpl: { mkdir: async () => {}, stat: async () => ({ size: 52_000 }), readFile: async () => Buffer.alloc(0) },
    now: () => t
  });
  ok('没看过就不说话', eye.sense() === '');
  await eye.look();
  const line = eye.sense();
  ok('看过就说一句', line.length > 0);
  ok('是「你」不是「他」（不能让她读到另一个她）', /^你/.test(line) && !/他屏幕上/.test(line));
  ok('只复述窗口名，不替她编画面里在做什么', /只看清了窗口/.test(line));
  t += 11 * 60_000;
  ok('过了十分钟就不算「刚才」了', eye.sense() === '');
  // 一个窗口都数不出来时，也得照实说「认不出」，不能顺着猜。
  const blindEye = createScreenEye({
    conf: { ...screenEyeConf({}), tag: false }, root: ROOT,
    execFile: async (cmd) => (cmd === 'ffmpeg' ? '' : ''),
    fsImpl: { mkdir: async () => {}, stat: async () => ({ size: 52_000 }), readFile: async () => Buffer.alloc(0) },
    now: () => 30_000_000
  });
  await blindEye.look();
  ok('窗口名认不出时也有话说，不装看得见', /认不出/.test(blindEye.sense()));
}

console.log('\n[8] 服务侧接线');
{
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('import 了 screen-eye', /from '\.\/screen-eye\.mjs'/.test(serve));
  ok('建了 eye 实例', /createScreenEye\(/.test(serve));
  ok('有 /api/eye 接口', /'\/api\/eye'|"\/api\/eye"/.test(serve));
  ok('health 里看得见眼睛', /eye: eye\.status\(\)/.test(serve));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
