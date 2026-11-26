// 桌面操作那层的「判断」部分（B 档 / C 档）。
//
// 这里只测纯函数：保护名单、挑窗口、挑图标。**不启动 PowerShell 桥** ——
// 单测不该依赖「这台机器上正好开着什么窗口」，否则换台机器就红。
// 真接线（能不能收、收完什么状态）由实机验收，不在这儿假装。

import {
  guardWindow, playableWindows, findWindow,
  pickWindowByText, pickIconByText, pickIconForFun, PROTECT_PROCS
} from './desk-ops.mjs';

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

const W = (proc, title, extra = {}) => ({
  hwnd: 1000 + Math.round(Math.random() * 90000), proc, title,
  cls: 'Chrome_WidgetWin_1', min: false, x: 100, y: 100, w: 800, h: 600, ...extra
});

// ── 保护名单 ────────────────────────────────────────────────────────────
console.log('\n保护名单：');
for (const p of ['electron', 'msedge', 'node', 'cmd', 'powershell', 'python', 'explorer']) {
  ok(`不许碰 ${p}`, guardWindow(W(p, '随便什么标题')) !== null);
}
ok('大小写和 .exe 尾巴不影响判断', PROTECT_PROCS.includes('explorer')
  && guardWindow(W('EXPLORER.EXE', 'x')) !== null);
ok('标题写着「不要关闭」的也不许碰', guardWindow(W('cmd', '她的房间服务-不要关闭')) !== null);
ok('「画板服务」同样不许碰', guardWindow(W('unknown', 'python 画板服务-请勿关闭')) !== null);
ok('DeepSeek Harness 不许碰', guardWindow(W('DeepSeek Harness', 'anything')) !== null);
ok('Taskmgr 不许碰', guardWindow(W('Taskmgr', '任务管理器')) !== null);

ok('QQ 可以碰', guardWindow(W('QQ', 'QQ')) === null);
ok('夸克网盘可以碰', guardWindow(W('QuarkCloudDrive', '夸克网盘')) === null);
ok('没有标题的窗口不碰（认不出是什么）', guardWindow(W('weird', '   ')) !== null);
ok('null 不碰', guardWindow(null) !== null);

// ── 可玩的窗口 ──────────────────────────────────────────────────────────
console.log('\n可玩的窗口：');
const desktop = [
  W('electron', 'dsh-pet 桌宠（桌面模式）'),
  W('msedge', '她 · 她的房间'),
  W('QQ', 'QQ', { min: true, w: 159, h: 27 }),
  W('chrome', '哔哩哔哩 首页', { w: 1200, h: 800 })
];
const play = playableWindows(desktop);
ok('只留下真的能碰的', play.length === 2, JSON.stringify(play.map((p) => p.proc)));
ok('她更想碰的（哔哩哔哩）排在前面', play[0].proc === 'chrome');
ok('playable 标出来了', play[0].playful === true);
ok('尺寸为 0 的窗口不算（那是隐藏窗口）',
  playableWindows([W('QQ', 'QQ', { w: 0, h: 0 })]).length === 0);

// ── 找窗口 ──────────────────────────────────────────────────────────────
console.log('\n找窗口：');
const one = W('QQ', 'QQ');
ok('按 hwnd 精确找', findWindow([one, W('chrome', 'x')], { hwnd: one.hwnd }).win?.hwnd === one.hwnd);
ok('hwnd 找不到就报 no-such-window', findWindow([one], { hwnd: 42 }).error === 'no-such-window');
ok('进程名能带版本尾巴（nahimic → Nahimic3）',
  findWindow([W('Nahimic3', 'Nahimic')], { proc: 'nahimic' }).win?.proc === 'Nahimic3');
ok('精确优先：有 qq 也有 qqmusic 时，说 qq 就只给 qq',
  findWindow([W('qqmusic', 'QQ音乐'), W('qq', 'QQ')], { proc: 'qq' }).win?.proc === 'qq');
ok('按标题片段找', findWindow([W('chrome', '哔哩哔哩 首页')], { title: '哔哩' }).win?.proc === 'chrome');
ok('找不到就报 no-match', findWindow([one], { proc: 'zzz' }).error === 'no-match');

// ── 从一句话里挑窗口 ────────────────────────────────────────────────────
console.log('\n从一句话里挑窗口：');
const ws = [W('QQ', 'QQ'), W('chrome', '哔哩哔哩 首页'), W('electron', 'dsh-pet')];

const qq = pickWindowByText(ws, '把QQ的窗口收起来');
ok('「把QQ的窗口收起来」挑到 QQ', qq.win?.proc === 'QQ' && qq.named === true, JSON.stringify(qq.win?.proc));

const none = pickWindowByText(ws, '把窗口收起来吧');
ok('没点名时 named=false（由调用方决定要不要自己挑）', none.named === false, JSON.stringify(none));
ok('没点名时不硬塞一个', none.win === null);

const onlyProtected = pickWindowByText([W('electron', 'dsh-pet')], '把窗口收起来');
ok('只剩受保护的窗口时，挑不出来（不拿保护窗口交差）', onlyProtected.win === null);

const bili = pickWindowByText(ws, '把哔哩收起来');
ok('说「哔哩」能认到「哔哩哔哩 首页」', bili.win?.proc === 'chrome', JSON.stringify(bili.win?.title));

// ── 从一句话里挑图标 ────────────────────────────────────────────────────
console.log('\n从一句话里挑图标：');
const icons = [
  { index: 0, name: 'WORD', x: 21, y: 40 },
  { index: 1, name: '新建文件夹', x: 92, y: 208 },
  { index: 2, name: '回收站', x: 890, y: 700 }
];
ok('说「WORD」就挑 WORD', pickIconByText(icons, '把WORD搬走')?.index === 0);
ok('说「文件夹」挑得到', pickIconByText(icons, '搬个新建文件夹')?.index === 1);
ok('没说名字就是 null', pickIconByText(icons, '搬一个图标走') === null);
ok('名字太短（一个字）不算点名', pickIconByText([{ index: 9, name: 'x', x: 0, y: 0 }], '搬走 x 图标') === null);

const fun = pickIconForFun(icons);
ok('自己挑的时候避开回收站', fun?.name !== '回收站', JSON.stringify(fun));
ok('自己挑的时候挑离左上最远的（右下那个文件夹）', fun?.index === 1, JSON.stringify(fun));
ok('只有回收站时返回 null', pickIconForFun([{ index: 2, name: '回收站', x: 0, y: 0 }]) === null);

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
