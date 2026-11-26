// 验证本机抖音插件的手动看放行补丁（core.mjs 的 manualViewBypass）：
// 总开关（允许观看＝插件自己刷）关着时，她自己主动看要放行、且不该被暂停；
// 时段/时长/次数闸门与起自主回合的工具仍然拦。缺插件目录时跳过（不算通过）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = process.env.DOUYIN_PLUGIN_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-douyin-browser-local');
const coreFile = path.join(dir, 'core.mjs');
if (!fs.existsSync(coreFile)) {
  console.log('SKIP 找不到本机抖音插件（设置 DOUYIN_PLUGIN_DIR 可指定）：' + coreFile);
  process.exit(0);
}

const { BrowserController } = await import(pathToFileURL(coreFile).href);
const failures = [];
const ok = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) failures.push(name); };

const limitsWith = (reasonCode, reason, extra = {}) => ({
  state: () => ({ allowed: false, reason, reasonCode }),
  beforeAction: () => ({ allowed: false, reason, state: { reasonCode } }),
  watch: () => () => {},
  settleWatching: () => {},
  ...extra,
});
const controllerFor = (reasonCode, reason, source = 'dsh', extra = {}) => new BrowserController({ source, videoLimits: limitsWith(reasonCode, reason, extra) });
const caught = async (controller, name, options) => { try { await controller.checkVideoLimits(name, options); return null; } catch (error) { return error; } };

const source = fs.readFileSync(coreFile, 'utf8');
ok('补丁在位：manualViewBypass 存在', source.includes('manualViewBypass(name)'));
ok('补丁在位：工具路径带 interactive', source.includes('await this.checkVideoLimits(name, { interactive: true });'));
ok('补丁在位：没有遗留的无参调用', !source.includes('await this.checkVideoLimits(name);'));
const callSites = (source.match(/this\.checkVideoLimits\(/g) || []).length;
const interactiveSites = (source.match(/, \{ interactive: true \}\)/g) || []).length;
ok('补丁在位：每个手动看调用点都带 interactive（含 observe/listen 的内层闸门）', callSites >= 5 && callSites === interactiveSites);

const off = controllerFor('disabled', '允许观看已关闭。');
ok('总开关关着时手动看放行（截图）', (await caught(off, 'douyin_screenshot', { interactive: true })) === null);
ok('总开关关着时手动看放行（观察）', (await caught(off, 'douyin_observe', { interactive: true })) === null);
ok('手动看放行只认本机入口', off.manualViewBypass('douyin_screenshot') === true && controllerFor('disabled', '允许观看已关闭。', 'api-chat').manualViewBypass('douyin_screenshot') === false);

const autonomous = await caught(off, 'douyin_screenshot');
ok('自主路径（无 interactive）在总开关关着时仍拒绝', autonomous?.message === '允许观看已关闭。');
const watchStart = await caught(off, 'douyin_watch_start', { interactive: true });
ok('起自主回合的 douyin_watch_start 不放行', watchStart?.message === '允许观看已关闭。');

for (const [code, reason] of [
  ['outside-window', '当前不在允许刷视频的时间段。'],
  ['daily-time', '今天的观看时长已用完，等待上海时间次日恢复。'],
  ['daily-requests', '今天的观看模型请求次数已用完，等待上海时间次日恢复。'],
]) {
  const error = await caught(controllerFor(code, reason), 'douyin_observe', { interactive: true });
  ok(code + ' 时手动看仍拒绝', error?.message === reason);
}

let pausedOnDisabled = 0, pausedOutsideWindow = 0;
const quiet = controllerFor('disabled', '允许观看已关闭。', 'dsh', { watch: (options) => { options.pause('dsh', { reasonCode: 'disabled' }); return () => {}; } });
quiet.pauseForLimits = async () => { pausedOnDisabled += 1; };
quiet.watchVideoLimits();
const limitWatcher = controllerFor('outside-window', '当前不在允许刷视频的时间段。', 'dsh', { watch: (options) => { options.pause('dsh', { reasonCode: 'outside-window' }); return () => {}; } });
limitWatcher.pauseForLimits = async () => { pausedOutsideWindow += 1; };
limitWatcher.watchVideoLimits();
ok('总开关关着时暂停回调不暂停她的页面', pausedOnDisabled === 0);
ok('时段外时暂停回调仍然暂停页面', pausedOutsideWindow === 1);

console.log(failures.length ? 'FAILED ' + failures.length + '/' + (failures.length + 12 - 0) : 'ALL PASS');
process.exit(failures.length ? 1 : 0);
