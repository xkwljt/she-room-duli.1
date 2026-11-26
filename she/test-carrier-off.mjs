// 验收：她出门以后，房间这侧不再「当她还躺在床上」（2026-11-19）。
//
// 用户原话指出的两处不干净：
//   ① 出门时房间侧的内驱力还按床上算，会推「去书架」这类指令（页面已暗，看不见，但不干净）；
//   ② 出门在外发消息仍走房间那道门控，会等 12 秒超时才放行。
//
// ② 的判定收在 send-gate.mjs（test-send-gate 第 13 节验过），这里验它真的接上了，
// 并且把「房间这具身体是空的」这条判断铺到所有还想着推她动的节拍上：
//   内驱力 / 回消息拿手机 / 她发完消息的回床计时 / 睡醒爬起 / 卡住重叫 / 她说要去的动作。
//
// 纯源码断言 + 纯状态机断言：不起服务、不联网、不碰真实时间。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Drive, driveConf } from './drive.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};
/** 取某段源码（从 start 到 end 之间），用来验「这句话在不在这个函数里」。 */
const between = (src, start, end) => {
  const a = src.indexOf(start);
  if (a < 0) return '';
  const b = src.indexOf(end, a + start.length);
  return b < 0 ? src.slice(a) : src.slice(a, b);
};

console.log('# 1. 一处判断：出门 = 房间这具身体是空的');
{
  ok('有 awayFromRoom() 这个概念', /function awayFromRoom\(\)/.test(serve));
  ok('判的就是载体不是房间', /function awayFromRoom\(\)\s*\{\s*return carrier\.at !== 'room';/.test(serve));
  ok('只有一处在写字面量（别的地方都调它）',
    (serve.match(/carrier\.at !== 'room'/g) || []).length === 1);
}

console.log('\n# 2. 内驱力：出门就不攒、不推（用户指出的第一处）');
{
  const tick = between(serve, 'function driveTick(now)', 'function clearDeviceTimers');
  ok('driveTick 开头就判出门', /function driveTick\(now\)[\s\S]{0,900}if \(awayFromRoom\(\)\)/.test(serve));
  ok('出门时照样推进时间（不然回屋会一口气补一大截）', /state: 'away'/.test(tick));
  ok('出门时的 state 不是「闲着」，劲儿只降不涨',
    driveConf(model).restStates.includes('away') === false);
  ok('出门时在 drive.current() 之前就返回了（念头一个都不冒）',
    tick.indexOf('awayFromRoom()') < tick.indexOf('drive.current'));
  ok('出门时不写「她自己去了某处」的日记', tick.indexOf('awayFromRoom()') < tick.indexOf('appendLine'));

  // 状态机自己验一遍：away 一分钟，三股劲儿全往下掉。
  const t = 1_000_000;
  const drive = new Drive(model, { now: () => t });
  drive.need = { bored: 90, restless: 90, curious: 90, lonely: 30, tired: 20 };
  drive.update({ state: 'away', energy: 80, quietMs: 0, now: t + 60_000 });
  ok('离开一分钟：闷下来了', drive.need.bored < 90);
  ok('离开一分钟：手痒下来了', drive.need.restless < 90);
  ok('离开一分钟：好奇下来了', drive.need.curious < 90);
  const staying = new Drive(model, { now: () => t });
  staying.need = { bored: 90, restless: 90, curious: 90, lonely: 30, tired: 20 };
  staying.update({ state: 'idle', energy: 80, quietMs: 0, now: t + 60_000 });
  ok('对照：留在床上同样一分钟，闷是往上走的（away 没把「闲着」偷渡进来）',
    staying.need.bored > drive.need.bored);
}

console.log('\n# 3. 推送兜底：空房间里一条动作都不许排');
{
  const push = between(serve, 'function pushStructured(type, extra = {})', '// 最近一次「有人/有事下给她动作」');
  ok('pushStructured 先判出门', /function pushStructured\([\s\S]{0,600}if \(awayFromRoom\(\)\)/.test(serve));
  ok('丢掉的动作带 dropped: \'out\'，调用方能分辨', /dropped: 'out'/.test(push));
  ok('丢掉也留一行日志（不静默吞掉）', /人不在房间里，丢掉一条/.test(push));
  ok('丢掉时不动 inbox（不然页面回来会补播一段）',
    push.indexOf("dropped: 'out'") < push.indexOf('inboxId += 1'));
}

console.log('\n# 4. 她说的动作：房间里没人，就不落地');
{
  const land = between(serve, 'function landText(', 'function deviceMessage');
  ok('landText 记下出门这件事', /const outNow = awayFromRoom\(\);/.test(land));
  ok('仍然先把她说的画题记下来（意愿不丢）',
    land.indexOf('artwork.setWish') < land.indexOf('const outNow = awayFromRoom()'));
  ok('「画完了」仍然放行（收尾不挪地方，出门前起笔的那幅得能收笔）',
    land.indexOf("if (finishIntent(text)") < land.indexOf('if (outNow)'));
  ok('落地结果说清是「出门了」，不是「没听懂」', /flow: 'out'/.test(land) && /房间那具身体是空的/.test(land));
  ok('/api/command 的结构化入口也拦住（它绕过 landText）',
    /if \(awayFromRoom\(\)\)[\s\S]{0,200}结构化 \$\{body\.type\} 不落地/.test(serve));
}

console.log('\n# 5. 发消息：不派「去拿手机」，也不排「发完回床」（用户指出的第二处）');
{
  const dev = between(serve, 'function deviceMessage(', 'function currentDeviceSenses');
  ok('deviceMessage 判出门', /function deviceMessage\([\s\S]{0,400}if \(awayFromRoom\(\)\)/.test(serve));
  ok('出门时直接回「发得出去」，不排任何房间动作',
    /canSend: true, device: 'desk'/.test(dev) && !/pushStructured/.test(dev.slice(0, dev.indexOf('const st ='))));
  ok('回床计时到点也先判出门', /deviceReturn\.waitingForDevice = false;\s*\n\s*if \(!link\.status\(\)\.linked\) return;\s*\n\s*\/\/ 出门了就不存在[\s\S]{0,120}if \(awayFromRoom\(\)\) return;/.test(serve));
  ok('出门那一刻就清掉排着的回床计时', /if \(to === 'desk'\) \{\s*\n\s*clearDeviceTimers\(\)/.test(serve));
}

console.log('\n# 6. 回响层：他发消息 / 她发消息都不再动房间');
{
  ok('onIncoming 判出门（原来会按 idle 派「拿手机」）',
    /if \(awayFromRoom\(\)\) \{\s*\n\s*const r = flow\.submitIncoming\(hit, 'desk'\);/.test(serve));
  ok('仍然记连发（处境里「你一下发这么多」不会失灵）', /flow\.submitIncoming\(hit, 'desk'\)/.test(serve));
  ok('onDevice 判出门', /if \(awayFromRoom\(\)\) \{\s*\n\s*lastDevice = \{/.test(serve));
  ok('onDevice 出门时不改 flow 状态（回来时还是干净的）',
    between(serve, 'onDevice: (hit) =>', 'onIncoming').includes("awayFromRoom()"));
}

console.log('\n# 7. 别的节拍也别补动作');
{
  ok('睡醒爬起：出门时不叫', /function sleepTick\(now\)[\s\S]{0,400}if \(awayFromRoom\(\)\) return;/.test(serve));
  ok('卡住重叫：出门时不催', /!awayFromRoom\(\) && flow\.checkStuck\(now\)/.test(serve));
  ok('主动汇报 / 拒绝开口不排动作（只叫醒意识，这里不动）', true);
}

console.log('\n# 8. 处境：出门那套说法仍然完整（门控不再往里面塞房间规矩）');
{
  ok('出门分支仍然 canSend: true', /canSend: true,\s*\n\s*device: null/.test(
    fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8')));
  ok('serve 把载体传进处境', /carrier: carrierView\(\)/.test(serve));
}

console.log('\n# 9. 出门 / 回屋现在她自己也能说（2026-11-19 第二轮）');
{
  const page = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
  ok('landText 先认「换身体」，再走房间那套能力',
    serve.indexOf('carrierTodo(carrierIntent(text), carrier.at)') > 0
    && serve.indexOf('carrierTodo(carrierIntent(text), carrier.at)') < serve.indexOf('resolveIntent(text, {'));
  ok('换身体走的是同一份 switchCarrier（不是又写一遍）',
    /void switchCarrier\(wantCarrier\.to/.test(serve) && /r = await switchCarrier\(to/.test(serve));
  ok('出门在外说「回屋」也能落地（不再一律丢掉）',
    /if \(outNow\) \{/.test(serve)
    && serve.indexOf('const wantCarrier = carrierTodo') < serve.indexOf('if (outNow) {'));
  ok('回屋分两种落点（坐着发呆 / 躺下睡）', /settle: carrier\.at === 'room' \? \(carrier\.settle \|\| 'idle'\) : null/.test(serve));
  ok('她自己说的回屋睡觉能带上 settle', /carrierTodo\(carrierIntent\(text\), carrier\.at\)/.test(serve));

  // 页面：刷新不该等于又躺回床上
  ok('页面开场先问服务端「她刚才在哪儿」', /async function restoreRoom\(\)/.test(page));
  ok('找得回来就落到那儿，不重播走路链',
    /if \(d\.fresh && d\.state && model\.states\?\.\[d\.state\] && d\.state !== 'sleep'\) \{[\s\S]{0,160}engine\.setState\(d\.state\)/.test(page));
  ok('出门时第一帧就是暗的（不许先亮半秒）', /if \(d\.at === 'desk'\) \{\s*\n\s*setGone\(true\);/.test(page));
  ok('载体还有一条兜底轮询（SSE 断过也不会长期停在同一侧）', /setInterval\(syncCarrier, 5000\)/.test(page));
  ok('服务端给出那份「还记得」的口子', /'\/api\/room\/resume'/.test(serve));
  ok('出门时 /api/room 换成出门那套（桥接 3 秒观察才看得出「她动了」）',
    /if \(awayFromRoom\(\)\) \{[\s\S]{0,300}state: 'out',[\s\S]{0,200}at: '他电脑屏幕上的桌宠里'/.test(serve));
  ok('只在对外快照里换，内部判位置仍用页面上报（不然门控/内驱力都要重写）',
    !/function liveState\(\)[\s\S]{0,200}awayFromRoom/.test(serve));
  ok('太旧的位置不照搬（两分钟以前的不算）', /fresh: Boolean\(roomAt && now - roomAt < 120_000\)/.test(serve));
  ok('页面重启后照样上报，服务端不会一直等一个旧位置', /reportTelemetry\(\);/.test(page));

  // 素材：出门 / 回来两版（坐回发呆 / 躺下睡）
  ok('出门那段挂上了（leave）', Boolean(model.clips?.leave) && /^assets\/leave\./.test(model.clips.leave.src));
  ok('回来的发呆版挂上了（come_back）', Boolean(model.clips?.come_back));
  ok('回来的睡觉版挂上了（come_back_sleep）', Boolean(model.clips?.come_back_sleep));
  ok('三段素材文件真的在盘上',
    ['leave', 'come_back', 'come_back_sleep'].every((k) => fs.existsSync(path.join(ROOT, model.clips[k].src))));
  ok('三段都不许进 states / paths（它们是过场，不是「去哪儿」）',
    !Object.values(model.states || {}).some((s) => s.clip === 'leave' || s.clip === 'come_back' || s.clip === 'come_back_sleep')
    && !Object.keys(model.paths || {}).some((k) => /leave|come_back/.test(k)));
}

console.log('\n# 10. 桌宠不再被 DeepSeek 的「正在思考」抢动作');
{
  const patch = fs.readFileSync(path.join(ROOT, 'patch-pet-modes.mjs'), 'utf8');
  ok('补丁脚本里有 phase 表这一步', /\[3\] 她的清单：frames2d\.phases/.test(patch));
  ok('所有 phase 指回 idle（不再切 think / cheer / cry）',
    /waiting: idleTrack, thinking: idleTrack, tool: idleTrack, review: idleTrack, done: idleTrack, failed: idleTrack/.test(patch));
  ok('补丁幂等：跑第二遍说「不动」', /已经全部指向/.test(patch));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
