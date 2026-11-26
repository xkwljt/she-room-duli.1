// 验收：指令串行队列（command-queue.mjs）—— 一次只跑一条，新指令不覆盖旧指令。
//
// 用户原话（2026-11-19）：
//   「避免一次性列出或触发大量任务，新指令不应直接覆盖旧指令，应保留、排队或明确结束状态，
//    确保每次完整完成一个指令后再处理下一条。」
//
// 这一节钉的就是这几句：顺序、不覆盖、每条都有收尾、串行、以及服务端真的接上了这条线。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCommandQueue, judgeSettled, sawMotion } from './command-queue.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}

const t0 = 1_700_000_000_000;
const makeClock = () => { let t = t0; const now = () => t; return { now, tick: (ms) => { t += ms; } }; };

console.log('\n# 1. 排队：先来的先做，后来的一条都不丢');
{
  const c = makeClock();
  const q = createCommandQueue({ max: 6, now: c.now });

  const a = q.push({ text: '去电脑前坐着' });
  ok('第一条直接当队首', a.ok === true && a.state === 'head' && a.position === 1);
  const b = q.push({ text: '去书架那儿翻两页' });
  ok('第二条排上了，不是被丢掉', b.ok === true && b.state === 'queued' && b.position === 2);
  ok('排队时告诉调用方「前面还有 1 件」', b.ahead === 1);
  const d = q.push({ text: '去窗边站会儿' });
  ok('第三条也排上了', d.ok === true && d.position === 3 && q.size() === 3);

  const first = q.take();
  ok('take 拿到的就是最早那条（不是最新的）', first && first.text === '去电脑前坐着');
  const rest = q.list().filter((i) => i.state === 'pending').map((i) => i.text).join('|');
  ok('拿走一条之后，剩下的还是原顺序', rest === '去书架那儿翻两页|去窗边站会儿');
  ok('正在跑的那条仍留在清单里（诊断能看见谁在跑）',
    q.list().some((i) => i.state === 'running' && i.text === '去电脑前坐着'));
}

console.log('\n# 2. 串行：一次只有一条在跑，新指令绝不顶掉正在跑的那条');
{
  const c = makeClock();
  const q = createCommandQueue({ max: 6, now: c.now });
  q.push({ text: '去电脑前坐着' });
  const running = q.take();
  ok('队首变成 running', q.isRunning() === true && q.status().running.id === running.id);
  const second = q.take();
  ok('已经有东西在跑时 take 返回 null（不并行）', second === null);

  // 她这时候又说了一件新事：必须排队，不能把正在做的顶掉
  const fresh = q.push({ text: '帮我把画发给你' });
  ok('新指令排到队尾（保留，不覆盖）', fresh.ok === true && fresh.state === 'queued' && fresh.position === 2);
  ok('正在跑的那条还在跑', q.status().running.text === '去电脑前坐着');

  q.finish(running.id, 'done');
  const next = q.take();
  ok('上一条做完之后才轮到下一条', next && next.text === '帮我把画发给你');
}

console.log('\n# 3. 重复：同一句话还在队里就并进来，不重复排');
{
  const c = makeClock();
  const q = createCommandQueue({ max: 6, now: c.now });
  q.push({ text: '去电脑前坐着' });
  const again = q.push({ text: ' 去电脑前坐着！ ' });      // 只差标点/空格 —— 同一件事
  ok('同一件事（标点/空格不同）算重复，不会再排一条', again.ok === true && again.duplicate === true && q.size() === 1);

  // 反过来也要钉住：不能因为「有点像」就吞掉真正的新指令。
  const other = q.push({ text: '去书架那儿坐着' });
  ok('换了地方的指令不算重复（不能乱合并）', other.ok === true && other.duplicate !== true && q.size() === 2);
  const verbose = q.push({ text: '去电脑前坐着，谢谢！' });
  ok('多带了客气话的也不算重复（只并入字面一致的）', verbose.duplicate !== true && q.size() === 3);
}

console.log('\n# 4. 满了：如实说「没接」，不静默丢也不无限堆');
{
  const c = makeClock();
  const q = createCommandQueue({ max: 2, now: c.now });
  q.push({ text: '一' });
  q.push({ text: '二' });
  const third = q.push({ text: '三' });
  ok('到上限就明确拒掉（reason=full）', third.ok === false && third.reason === 'full');
  ok('拒掉之后队列长度没变', q.size() === 2);
  ok('拒绝时带上「前面还有几件」，调用方能如实转述', third.ahead === 2);
}

console.log('\n# 5. 收尾：每条都有明确结局，不会永远挂着');
{
  const c = makeClock();
  const q = createCommandQueue({ max: 6, now: c.now });
  q.push({ text: '去电脑前坐着' });
  const item = q.take();
  c.tick(3200);
  const done = q.finish(item.id, 'done');
  ok('done 收尾带回这条花了多久', done.ok === true && done.tookMs === 3200);
  ok('收完就从队列里摘掉', q.size() === 0 && q.isRunning() === false);

  q.push({ text: '去画板' });
  const it2 = q.take();
  c.tick(50_000);
  q.finish(it2.id, 'timeout', { why: 'maxMs' });
  const recent = q.recent(4);
  const last = recent.at(-1);
  ok('超时也记进历史（带原因），不是悄悄消失',
    recent.length === 2 && last.state === 'timeout' && last.why === 'maxMs');
  ok('历史里留着原话，事后能查「她那句去哪了」', last.text === '去画板');
  ok('超时那条记下了实际熬了多久（不只是「挂了」）', last.tookMs === 50_000);
}

console.log('\n# 6. 改主意：清队要留痕（清了几条、什么原因），不做静默覆盖');
{
  const c = makeClock();
  const q = createCommandQueue({ max: 6, now: c.now });
  q.push({ text: '一' });
  q.push({ text: '二' });
  q.push({ text: '三' });
  const cleared = q.clear('她要回床了');
  ok('清掉的条数如实返回', cleared === 3 && q.size() === 0);
  ok('每一条都记成 dropped + 原因', q.recent(5).every((i) => i.state === 'dropped' && i.why === '她要回床了'));

  q.push({ text: '一' });
  q.push({ text: '二' });
  const running = q.take();
  const onlyPending = q.clearPending('不去了');
  ok('clearPending 只清没开始的', onlyPending === 1);
  ok('正在跑的那条不受影响（这站做完再说）', q.isRunning() === true && q.status().running.id === running.id);
}

console.log('\n# 7. 判「做完」：按播放器自报的事实，不靠猜');
{
  ok('忙的时候不算做完', judgeSettled({ diag: { busy: true, state: 'desk' }, startedAt: 0, now: 5000 }).settled === false);
  ok('还有排着的动作也不算', judgeSettled({ diag: { pending: 'read', state: 'desk' }, startedAt: 0, now: 5000 }).settled === false);
  ok('待拿手机也算没完', judgeSettled({ diag: { pendingPhone: true }, startedAt: 0, now: 5000 }).settled === false);
  ok('安静下来但还没到最短停留时间 → 再等等', judgeSettled({ diag: { state: 'idle' }, startedAt: 0, now: 300, minHoldMs: 900 }).settled === false);
  const arrived = judgeSettled({ diag: { state: 'idle' }, startedAt: 0, now: 1200, minHoldMs: 900 });
  ok('安静且过了停留时间 → 完成', arrived.settled === true && arrived.ok === true && arrived.why === 'arrived');
  const target = judgeSettled({ diag: { state: 'read' }, startedAt: 0, now: 5000, expected: 'desk' });
  ok('还不在目标状态就继续等', target.settled === false && target.waitingFor === 'desk');
  const late = judgeSettled({ diag: { busy: true }, startedAt: 0, now: 60_000, maxMs: 45_000 });
  ok('超时一定收尾（否则队列被一条卡死整晚）', late.settled === true && late.ok === false && late.why === 'timeout');
  const blind = judgeSettled({ diag: null, startedAt: 0, now: 3000, graceMs: 1500 });
  ok('页面没上报（她出门了）也要收尾，只是标明「没遥测」', blind.settled === true && blind.ok === false && blind.why === 'no-telemetry');
  const early = judgeSettled({ diag: null, startedAt: 0, now: 500, graceMs: 1500 });
  ok('没遥测时先给一小段宽限，别一条指令刚发就判死', early.settled === false);
}

console.log('\n# 8. 接线：服务端真的把指令塞进这条队列');
{
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('import 了这个模块', /from '\.\/command-queue\.mjs'/.test(serve));
  ok('/api/command 走 enqueueCommand（不再当场 landText）', /enqueueCommand\(\{ text: body\.text/.test(serve));
  ok('她自己说的话（回响那一路）也排队', /onIntent: \(text, source\) => \{[\s\S]{0,400}?enqueueCommand\(\{ text, source \}\)/.test(serve));
  ok('只有一个 pump 在推进（不会有第二条并行）', /if \(cmdPumpRunning\) return;/.test(serve));
  ok('每条收尾都会 broadcast（页面/宿主能看见进度）', /broadcast\('commands', cmdQueue\.status\(\)\)/.test(serve));
  ok('有 /api/queue 能查「现在做到第几条、后面排着什么」', /url\.pathname === '\/api\/queue'/.test(serve));
  ok('health 里也带上了队列实况', /queue: cmdQueue\.status\(\)/.test(serve));
  ok('排队时回 flow=waiting（桥接据此说「排上了」而不是「没听懂」）', /flow: 'waiting'/.test(serve));
  // 2026-11-19 实机：「往左试了三回、转圈、招手，回的全是『动身了』，一个都没真落地」
  // —— 动作其实全落地了，是排队以后只回「排上了」，做成了什么再没人告诉她。
  ok('队首那条等到收尾再回话（她要知道自己真走成了没有）',
    /const out = await awaitCommand\(r\.id, wantWait/.test(serve) && /return commandOutcome\(r, out\)/.test(serve));
  // 2026-11-20 实机：桥接的 she_room 工具 5 秒就断了，可演出页要等她走 4–20 秒 ——
  // 工具回她「话没送到，她那边什么都没变」，用户那边却看见她走到了书桌。
  ok('等的人自己超时了，回「还在做」，不冒充「没走完」',
    /settled: 'still-running'/.test(serve) && /她还在做，还没到/.test(serve));
  ok('调用方可以用 waitMs 说自己愿意等多久（0 = 收下就回）',
    /body\.waitMs/.test(serve) && /wantWait === 0/.test(serve) && /acceptedCommand/.test(serve));
  // 2026-11-19 第二轮：排队那几条当场回「前面还有 N 件」就断线了，
  // 她事后没有任何渠道知道结局 —— 所以后排也要等，只是给个上限。
  ok('排队的也等到自己的收尾（有界预算，不是当场断线）',
    /if \(r\.ahead > 0\) \{[\s\S]{0,400}?await awaitCommand\(r\.id, budget\)/.test(serve));
  ok('等超了如实说「还没轮到」，不冒充做成',
    /还没轮到/.test(serve) && /waiter-timeout/.test(serve));
  ok('收尾时把结局交给等它的人（不会没人叫）', /notifyCommand\(item\.id,/.test(serve));
  ok('万一没走到 finish 也有兜底（不把 HTTP 请求吊死）', /waiter-timeout/.test(serve));
  ok('waiting 不冒充失败：landed 仍是 true，另给 started:false', /started: false/.test(serve));
  ok('回话带具体那件事（「去窗边站一会儿」，不是「任务已完成」）', /res\.label/.test(serve));
  // 2026-11-20 实机：「回床上躺着」收到的回执是能力名「什么都不做」，她读起来像什么都没发生。
  ok('回床上不拿能力名当回执（改成「已经到床了」）',
    /res\.label !== '什么都不做'/.test(serve) && /已经到' \+ \(spotName\(res\.action\)/.test(serve));
  ok('收尾不是「静默」：日志里写明完成还是超时', /\[指令\] \$\{item\.id\} \$\{settle\.ok \? '完成'/.test(serve));
  // 桥接那一头：5 秒断线会把「她真的走了」说成「没送到」。
  const bridge = fs.readFileSync(
    bridgeDir() + '/src/she-room.js', 'utf8');
  const m = /SHE_ROOM_COMMAND_TIMEOUT_MS = (\d+)/.exec(bridge);
  const wait = /SHE_ROOM_COMMAND_WAIT_MS = (\d+)/.exec(bridge);
  ok('桥接的连接超时比演出页的预算长（不再 5 秒就断）', m && Number(m[1]) >= 10000);
  ok('桥接把自己的预算写给演出页（waitMs）',
    Boolean(wait) && /body: JSON\.stringify\(\{ text: say, waitMs/.test(bridge));
  // 2026-11-21：发布要等桥接把图排进 sendChain（常十几秒），预算得比「走两步」宽。
  ok('桥接发画时给更长的预算（26 秒等发布、32 秒连接超时）',
    /wantPublish \? 26_000/.test(bridge) && /wantPublish \? 32_000/.test(bridge));
  ok('「还在走」不再被说成「没动」', /ack\.settled === 'still-running'/.test(bridge));
  // 2026-11-20 第三个坑：房间服务没起（8790 没人听）时，桥接回「她那边什么都没变」，
  // 她读成「我明明动了它说没送到」，用户看到的却是她根本没收到话。两件事必须分开说。
  ok('服务没开着就直说「服务没开着」，不说成她没动',
    /房间服务没开着/.test(bridge) && /不是她没动/.test(bridge));
}

console.log('\n# 8b. held 不是「做完了」（2026-11-20 实机：说要画，回执 0 秒就说到了）');
{
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  const terminal = /const CMD_TERMINAL_FLOW = new Set\(\[([^\]]+)\]\)/.exec(serve);
  ok('CMD_TERMINAL_FLOW 里没有 held（held = 还没动身）',
    Boolean(terminal) && !/'held'/.test(terminal[1]), terminal ? terminal[1].trim() : '找不到定义');
  // 用户原话：「ta 说已经在画画那边了，可是她还躺在床上，卡了好久才出发」
  // 活动流那条路原来只回 flow，不带 action —— 等的人推不出目的地，只能靠「有没有动」瞎猜。
  ok('活动流派出去的也带 action / label（等的人才知道要等到哪）',
    /flow: flowResult\.result[\s\S]{0,300}?action: intent\.action, label: intent\.label/.test(serve));
  ok('held 的缓冲算进等待预算（不然 2.5 秒缓冲就被判成没动）',
    /const holdMs = Math\.max\(0, Number\(result\?\.settleMs\)/.test(serve) &&
    /CMD_SETTLE\.travelMs \+ holdMs/.test(serve));
  // 活动流自己派的 draw（held 到期 / waiting 排队）不经过 landTextAsync 那道冷却闸。
  ok('活动流兜底派 draw 时也看冷却（画完不会马上又画一张）',
    /type === 'draw' && extra\.replay !== true/.test(serve) && /dropped: 'cooldown'/.test(serve));
}

console.log('\n# 8c. 她自己按「发布」：不带一句话，也得当成一条真指令');
{
  const c = makeClock();
  const q = createCommandQueue({ max: 6, now: c.now });
  // 2026-11-21：发布这个动作本来就没有「话」，「text 为空」不该被当成空指令踢掉。
  const p = q.push({ text: '', source: 'she', publish: true });
  ok('空 text 的发布也排得上队', p.ok === true && p.state === 'head');
  const again = q.push({ text: '', source: 'she', publish: true });
  ok('连着按两次会并成一条（不会重复发同一张）', again.ok === true && again.duplicate === true && q.size() === 1);
  const item = q.take();
  ok('条目上带着 publish 标记（landTextAsync 据此只做这一件事）', item && item.publish === true && item.text === '');
  const empty = q.push({ text: '   ' });
  ok('但真正什么都没有的条目还是被拒（empty）', empty.ok === false && empty.reason === 'empty');

  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('/api/command 接受 {publish:true}', /body\.publish !== true/.test(serve) && /source: 'she', publish: true/.test(serve));
  ok('发布回执用自己的那句话，不被模板压成「画发给你了」',
    /if \(res\.sayText\) return String\(res\.sayText\)/.test(serve));
  ok('发布走进同一个队列（不插队、不和说话抢身体）',
    /enqueueCommand\(\{ text: '', source: 'she', publish: true \}/.test(serve));
}

console.log('\n# 9. 开工判据：不能只看 busy，也不能只看时间');
{
  // 2026-11-19 实机踩到的：pageDiag 的字段是**摊平在顶层**的，服务端却读 `pageDiag.diag`，
  // 永远拿到 undefined —— 每条指令一秒八就按「没有遥测」收尾。队列看着串行，其实没等她做完。
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  const settleBody = serve.slice(
    serve.indexOf('async function waitCommandSettled'),
    serve.indexOf('async function pumpCommands')
  );
  ok('服务端从 pageDiag 自己身上读（不再取 .diag 那个永远空的字段）',
    settleBody.includes('freshPageDiag') && !settleBody.includes('pageDiag?.diag'),
    settleBody ? '' : '找不到 waitCommandSettled');
  ok('过期诊断不采信（页面关了不能拿老数据判「做完了」）',
    /function freshPageDiag[\s\S]{0,400}?SEND_GATE_DIAG_MS/.test(serve));
  ok('交下去半天没动静会明确收尾（no-motion），不堵住后面的', /'no-motion'/.test(serve));

  ok('忙起来了 → 算开工', sawMotion(null, { busy: true }) === true);
  ok('手上有排着的动作 → 算开工', sawMotion(null, { pending: 'read' }) === true);
  ok('待拿手机 → 算开工', sawMotion(null, { pendingPhone: true }) === true);
  const base = { state: 'idle', clip: '发呆循环-1.mp4', busy: false };
  ok('状态换了（从发呆走到书桌）→ 算开工', sawMotion(base, { state: 'read', clip: '发呆循环-1.mp4' }) === true);
  ok('片段换了（同一状态下换了动作）→ 算开工', sawMotion(base, { state: 'idle', clip: '读书-1.mp4' }) === true);
  ok('一模一样 → 还没开工（别抢跑）', sawMotion(base, { ...base }) === false);
  ok('页面没上报 → 不算开工（交给 no-motion / no-telemetry 收尾）', sawMotion(base, null) === false);
  ok('下发时就没有基线 → 只能等 busy（不瞎猜）', sawMotion(null, { state: 'idle', clip: 'x.mp4' }) === false);
}

// ── 10. 「到了没到」：不忙 ≠ 到了（2026-11-19 用户报「她说做了，我没看见她做」）──
{
  const t0 = 1_000_000;
  const d0 = { state: 'idle', clip: '发呆循环-1.mp4', busy: false };

  // 指令交下去 2.5 秒，她还在床上等这一轮循环播完。以前只判「不忙」→ 立刻回「做完了」，
  // 而画面要再过五秒才动身。现在 expected 对不上就一直等。
  const early = judgeSettled({ diag: d0, expected: 'window', startedAt: t0, now: t0 + 2500, minHoldMs: 900 });
  ok('人还在床上（state≠目的地）→ 不算做完，继续等', early.settled === false, JSON.stringify(early));
  ok('并且明确说出在等哪个状态', early.waitingFor === 'window');

  // 真的站到窗边了，且不忙了 → 这才算做完。
  const arrived = judgeSettled({
    diag: { state: 'window', clip: '窗户循环.mp4', busy: false },
    expected: 'window', startedAt: t0, now: t0 + 8000, minHoldMs: 900
  });
  ok('站到窗边了 → 判 arrived', arrived.settled === true && arrived.ok === true && arrived.why === 'arrived');

  // 还在走（busy）→ 不算。走位链跑完之前不能被下一条顶掉。
  const walking = judgeSettled({
    diag: { state: 'idle', clip: '去看窗.mp4', busy: true },
    expected: 'window', startedAt: t0, now: t0 + 6000, minHoldMs: 900
  });
  ok('走位链还在跑 → 不算，接着等', walking.settled === false);

  // 到了但页面没给目标（老指令 / 桌宠动作）→ 退回老行为，不因此永久卡住。
  const noExpect = judgeSettled({ diag: d0, expected: null, startedAt: t0, now: t0 + 1500, minHoldMs: 900 });
  ok('没有目的地（老路径）→ 仍然按「不忙就算完」收尾', noExpect.settled === true && noExpect.why === 'arrived');

  // 服务端真的把 expected 传下去了，而不是继续写 null。
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  const body = serve.slice(
    serve.indexOf('async function waitCommandSettled'),
    serve.indexOf('async function pumpCommands')
  );
  ok('服务端把目的地算出来了（expectStateOf 读 model.actions）',
    /function expectStateOf/.test(serve) && /modelV9\?\.actions\?\.\[action\]\?\.target/.test(serve));
  // 只看 judgeSettled 那一次调用：别的分支（例如桌宠 playingMs 那条）本来就不看位置。
  ok('收尾判定真的传了 expected（不再恒为 null）',
    /judgeSettled\(\{[\s\S]{0,200}?expected,/.test(body)
    && !/judgeSettled\(\{[\s\S]{0,200}?expected:\s*null/.test(body));
  ok('停在别处会如实说「没走到」，不拿目的地当结果',
    /elsewhere:/.test(serve) && /没走到/.test(serve));
  ok('没走到时不能先说目的地（label 要让位给失败原因）',
    /if \(out\.ok === false\) \{[\s\S]{0,400}?\}\s*\/\/ 房间这条路/.test(serve));
}

// ── 11. 桌宠动作：不能被上一条腰斩，屋里也得听得懂 ────────────────────────
// 2026-11-19 用户原话：「我只看见了他触发了 3 段跑……然后就没了。」
// 转圈刚转半圈就被下一条 act 顶掉，因为 /act 几十毫秒就返回 ok，队列以为做完了。
{
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  // 2026-11-21：演动作这件事收进了 playOneAction（mode 和「没有 mode 的素材名」共用一支）。
  // 断言跟着走 —— 盯的仍是「起手陪 1.2 秒、playingMs 交回队列」这两件事。
  const actBody = serve.slice(
    serve.indexOf('async function playOneAction'),
    serve.indexOf('async function runPetIntent')
  );
  // 2026-11-20 改口径：她的话要立刻回（起手 1.2 秒确认动起来就走），
  // 但**队列那一格**要按住整段动画 —— 否则下一句进来就把这一段腰斩。
  ok('act 起手就陪一小会儿（不至于几十毫秒就返回，也不干等一整段）',
    /await sleepMs\(Math\.min\(1200, holdMs\)\)/.test(actBody));
  ok('把「这段还要演多久」交回队列（playingMs）', /playingMs: holdMs/.test(actBody));
  const settledBody = serve.slice(
    serve.indexOf('async function waitCommandSettled'),
    serve.indexOf('async function pumpCommands')
  );
  ok('队列按 playingMs 按住这一段，不让下一句腰斩',
    /playingMs/.test(settledBody) && /pet-played/.test(settledBody));
  ok('回话和身体分两段：先通知「动起来了」，再等演完',
    /started: true, why: 'pet-playing'/.test(serve));
  ok('还在屋里说桌面上才做得成的事 → 明说「先出门」，不再回「没听懂」',
    /flow: 'not-out'/.test(serve) && /先出门吧/.test(serve));
  ok('not-out 是当场完结的状态（不用白等 1.8 秒遥测）',
    /CMD_TERMINAL_FLOW = new Set\(\[[^\]]*'not-out'/.test(serve));
}

// ── 12. 一直往左走：不是走两步就站住（2026-11-20）──────────────────────────
// 用户原话：「它往左走，走到一些时候会卡住，不能一直往左边走。」
// 根子是一句话只走 160px，走完就停、还回「走了两步（160 像素）」—— 看着就是卡住。
{
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('有「一直走到边」的后台循环（walkToEdge）',
    /async function walkToEdge/.test(serve) && /await petLink\.walk\(\{ direction, toEdge: true \}\)/.test(serve));
  ok('到边一次跑完（不再一段一段挪，那是「跑到一半卡一下」的根子）',
    /toEdge: true/.test(serve) && !/petLink\.walk\(\{ direction, steps: 4 \}\)/.test(serve));
  const walkBody = serve.slice(
    serve.indexOf("if (intent.kind === 'walk')"),
    serve.indexOf("if (intent.kind === 'act')")
  );
  ok('「走到最左边」走连续走那条路（untilEdge）', /intent\.untilEdge/.test(walkBody));
  ok('到边了就说「贴到屏幕最左边」，不编步数',
    /已经贴到屏幕最[^']*边了/.test(walkBody));
  ok('到边的判定先于「走了 N 步」（不会回一句「走了 4 步（0 像素）」）',
    walkBody.indexOf('r.atEdge === true') < walkBody.indexOf('走了 ${r.steps'));
  ok('/api/pet 读得到「还在走 / 到边没」', /walking: petWalkView\(\)/.test(serve));
  ok('新指令进来先收住连续走（不跟它抢身体）', /cancelPetWalk\('来了新指令：'/.test(serve));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
