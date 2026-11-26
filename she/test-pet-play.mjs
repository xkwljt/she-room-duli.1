// 桌面三个玩法（赖在图标上 / 躲起来 / 擦屏幕）的闸门。
//
// 为什么单独一个脚本：这三个不是「多加一条动画」，是「走过去 + 坐下 + 一句如实话」。
// 它们出错的方式也跟动作不一样 —— 不是做不出来，而是**没走到就说坐下了**。
// 项目史上最难查的几个 bug 全是这一类（报「走了 4 步 0 像素」、报「到边了」停在半路）。
// 所以这里盯三件事：落点算得对不对、走和坐的顺序、没到落点时那句回执敢不敢说「坐下了」。
//
// 纯静态 + 纯函数，不联网、不碰桌宠。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { petIntent } from './pet-intent.mjs';
import { outCapabilityLines } from './awareness.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')); }
};

console.log('\n# 1. 落点配置');
{
  const spots = model?.petLink?.spots || {};
  const edge = Number(model?.petLink?.walk?.edgeX) || 0.06;
  ok('有 spots 这一组（两个玩法都靠它定落点）', !!spots.iconX);
  ok('图标区落点在边界之内（比 edgeX 小会被夹住，她根本站不到那儿）',
    Number(spots.iconX) > edge && Number(spots.iconX) < 0.5,
    'iconX=' + spots.iconX + ' edgeX=' + edge);
  ok('赖着有时长（太短像敷衍，太长占屏）',
    Number(spots.holdMs) >= 5000 && Number(spots.holdMs) <= 120000, String(spots.holdMs));
  ok('坐下/蹲下用的是两条不同的素材（坐着和缩成一团不是一回事）',
    spots.perchAnim && spots.hideAnim && spots.perchAnim !== spots.hideAnim,
    spots.perchAnim + ' / ' + spots.hideAnim);
  ok('躲藏落点有自己的边距，且不小于走路边界', Number(spots.hideEdgeX) >= edge);
}

console.log('\n# 2. 三句口令真的翻得出意图');
{
  const perch = petIntent('我赖在你图标上');
  ok('「赖在你图标上」→ perch', perch?.kind === 'perch', JSON.stringify(perch));
  const hide = petIntent('我躲起来');
  ok('「我躲起来」→ hide', hide?.kind === 'hide', JSON.stringify(hide));
  const wipe = petIntent('我给你擦擦屏幕');
  ok('「擦屏幕」→ act/wipe', wipe?.kind === 'act' && wipe.mode === 'wipe', JSON.stringify(wipe));
  ok('wipe 在 actMap 里指向一条真素材', !!model?.petLink?.actMap?.wipe);
  ok('wipe 在 catalog 里有含义说明（否则她做了不知道自己在做什么）',
    (model?.petLink?.act?.catalog || []).some((c) => c.mode === 'wipe' && c.does && c.means));
}

console.log('\n# 3. serve：先走，到了才坐');
{
  const a = serve.indexOf("intent.kind === 'perch' || intent.kind === 'hide'");
  const b = serve.indexOf("if (intent.kind === 'act') {");
  ok('切得出这支分支（源码结构改了这里要同步改）', a > 0 && b > a);
  const block = a > 0 && b > a ? serve.slice(a, b) : '';

  ok('先 walk 到落点，再 act 坐下（顺序反了就是原地演完再瞬移过去）',
    block.indexOf('petLink.walk({ toX })') > 0
    && block.indexOf('petLink.walk({ toX })') < block.indexOf('petLink.act('));

  const missStart = block.indexOf('if (walked.arrived !== true)');
  const afterMiss = block.indexOf('const anim =', missStart);
  ok('「没到落点」有单独一支，且不往下走', missStart > 0 && afterMiss > missStart);
  const missBranch = missStart > 0 && afterMiss > missStart ? block.slice(missStart, afterMiss) : '';
  ok('没到落点那一支里一个字都不许提「坐下了」', !/坐下|蹲/.test(missBranch.replace(/没走到那块地方/, '')),
    missBranch.slice(0, 120));
  ok('没到落点要如实说跑了多少像素', /movedPx/.test(missBranch));

  ok('躲起来按她此刻在哪边挑近的那条边（不横穿整屏）', /hx >= 0\.5/.test(block));
  ok('走失败和坐失败分开报（不能混成一句「没做成」）',
    /没躲成|没坐成/.test(block) && /走位成功、动作没成/.test(block));
  ok('坐下之后不会一直占着队列（playingMs 有上限）',
    /playingMs:\s*Math\.min\(holdMs,\s*\d+\)/.test(block), block.match(/playingMs:[^,\n]+/)?.[0]);
}

console.log('\n# 4. 她读到的能力清单里有这两件事');
{
  const cando = outCapabilityLines(model).join('\n');
  ok('清单里说了「赖你图标上」', /赖你图标上/.test(cando));
  ok('清单里说了「躲起来」，且交代了还剩半个在外头（不是「你找不到我」）',
    /躲起来/.test(cando) && /半个/.test(cando));
  ok('清单里没有把「坐下」写成「走过去」（那是两个动作）',
    /坐下=/.test(cando) && !/坐下=.*走到/.test(cando));
}

console.log('\n# 5. 「别躲了」不是让她躲得更好');
{
  const stop = petIntent('别躲了');
  ok('「别躲了」→ stop', stop?.kind === 'stop', JSON.stringify(stop));
  ok('serve 里 stop 分支对「躲 / 赖」有两句不同的说法（不是统一回「回默认的样子」）',
    /不躲了/.test(serve) && /地方还给你/.test(serve));
}

console.log('\n# 6. 走到落点立刻坐下，不能被「回待机」闹钟拽起来');
{
  // 2026-11-21 实机踩到的真 bug：位置到了 0.06，人却站着（anim=待机呼吸休闲）。
  // walk 返回时挂了个「500ms 后回待机」，serve 紧接着 act 起了「蹲下」，
  // 500ms 后那个闹钟照样 rest()，把刚起的动作拽回站姿 —— 可她会说「我躲好了」。
  const src = fs.readFileSync(path.join(ROOT, 'pet-link.mjs'), 'utf8');
  ok('走路收尾闹钟有变量管着（不然外面取消不了）', /let walkSettleTimer/.test(src));
  const clear = src.slice(src.indexOf('const clearActTimer'), src.indexOf('const clearActTimer') + 900);
  ok('换动作时会把走路收尾闹钟一起清掉', /clearTimeout\(walkSettleTimer\)/.test(clear));
  ok('walk 结束时那个定时器存进同一个变量（不是本地 const，外面够不着）',
    /walkSettleTimer = setTimeout/.test(src) && !/const settleTimer = setTimeout/.test(src));
}

console.log('\n# 7. B 档 / C 档：真的动他的窗口和图标（2026-11-21）');
{
  const deskConf = model?.petLink?.desk || {};
  const iconConf = model?.petLink?.icons || {};
  ok('desk 配置在（限制都写在这儿）', Number(deskConf.autoRestoreMs) > 0);
  ok('收起来的窗口会自己放回（收完你没法跟她说话，她得自己留条回路）',
    Number(deskConf.autoRestoreMs) >= 5000, String(deskConf.autoRestoreMs));
  ok('窗口和图标用的都是已有素材（没让她凭空多出六只手）',
    !!deskConf.anim?.minimize && !!iconConf.anim, JSON.stringify(deskConf.anim));

  const ops = fs.readFileSync(path.join(ROOT, 'desk-ops.mjs'), 'utf8');
  ok('保护名单是代码里的常量，不读配置（配置写坏了也不能把她自己关掉）',
    /export const PROTECT_PROCS/.test(ops) && !/PROTECT_PROCS\s*=\s*(model|conf)/.test(ops));
  ok('她自己的肉身在名单里（electron / msedge）',
    /'electron'/.test(ops) && /'msedge'/.test(ops));
  ok('房间服务也在名单里（node / cmd / powershell）',
    /'node'/.test(ops) && /'cmd'/.test(ops) && /'powershell'/.test(ops));
  ok('用户明写「不要关闭」的窗口也拦（保护不只看进程名）', /不要关闭/.test(ops));

  const deskStart = serve.indexOf('async function runDeskIntent');
  const petStart = serve.indexOf('async function runPetIntent');
  const desk = deskStart > 0 && petStart > deskStart ? serve.slice(deskStart, petStart) : '';
  ok('runDeskIntent 切得出来', desk.length > 800, String(desk.length));
  ok('「收起来」的回执里说清了不是关掉', /不是关掉/.test(desk));
  ok('本来就收着的窗口不冒充是自己收的', /r\.already/.test(desk));
  ok('放出来时对「不肯回来的窗口」说实话', /不肯回来/.test(desk));
  ok('收完自动放回的闹钟挂在执行层（不是等她记得）',
    /scheduleAutoRestore\(/.test(serve) && /function scheduleAutoRestore/.test(serve));
  ok('推窗口是「晃一下」，几秒后自己推回去', /scheduleUndoNudge/.test(serve));
  ok('点了名却没开，说「没看到它开着」，不顺手挑个别的交差', /没看到那个窗口开着/.test(desk));

  const iconStart = serve.indexOf('async function runIconIntent');
  const icon = iconStart > 0 && deskStart > iconStart ? serve.slice(iconStart, deskStart) : '';
  ok('runIconIntent 切得出来', icon.length > 500, String(icon.length));
  const moveAt = icon.indexOf('deskOps.moveIcon(');
  const afterAt = icon.indexOf('deskOps.listIcons()', moveAt);
  ok('搬完回去看一眼它到底在哪（发出指令和真的动了是两件事）',
    moveAt > 0 && afterAt > moveAt);
  ok('没搬动时如实说「自己弹回去了」，不冒充搬成功', /弹回原位/.test(icon));
  ok('回执里说得出是哪个图标（名字，不是序号）', /picked\.name/.test(icon));
  ok('自动排列被关掉时告诉他（那是他的桌面设置，不能偷偷改）', /自动排列/.test(icon));

  // 2026-11-21 实机踩到：搬走 1 个，撤销时报「都放回去了（114 个）」——
  // 因为把「本来就在原位的 113 个」也数成了「放回去了」。数字错就是撒谎。
  const restoreFn = ops.slice(ops.indexOf('export async function restoreIcons'));
  ok('撤销只搬真的偏了的图标（114 个全搬一遍既慢又容易被 explorer 吞）',
    /const need = now\.ok/.test(restoreFn));
  ok('回执数的是「真的回去了几个」，不是「发出去几个」',
    /const back = after\.ok/.test(restoreFn) && /need\.filter\(/.test(restoreFn)
    && !/back = rec\.items\.filter/.test(restoreFn));
  ok('桌面图标数变了就不硬按旧位置放（他自己重排过）',
    /desktop-changed/.test(restoreFn));
  ok('图标撤销记录落盘（重启后还能放回去）',
    /ICON_UNDO_FILE/.test(ops) && /saveIconUndo\(\)/.test(restoreFn));

  const cando = outCapabilityLines(model).join('\n');
  ok('能力清单里说了碰窗口', /收起来/.test(cando) && /放出来/.test(cando));
  ok('能力清单里说了搬图标', /图标/.test(cando) && /搬/.test(cando));
  ok('能力清单里写了「动手之前先问一句」', /先问一句/.test(cando));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
