// 验收：房间里「她自己想干什么」这一层（drive.mjs）。
//
// 覆盖 ① 量随真实时间推进，闲着涨、做事降；② 累了只剩「回床上」这一个念头；
// ③ 门槛与冷却（刚做过不会立刻再想）；④ 小事自己去 / 费神的事等她拍板；
// ⑤ 她自己说得出那句「心里有点闷，想去窗边站一会儿」，且不含数字与能力 id；
// ⑥ 安静型密度：模拟四小时，她一共自己动几次。
// 纯状态机单测：零网络、零文件、零真实时间。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Drive, driveConf, DRIVE_WISHES } from './drive.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

console.log('# 1. 配置：写漏一项不让整段失效');
{
  const conf = driveConf({});
  ok('没有 drive 段也能跑', conf.enabled === true && conf.threshold > 0);
  ok('缺 risePerMin 的部分字段时代回默认', driveConf({ drive: { risePerMin: { bored: 2 } } }).risePerMin.bored === 2);
  ok('同一对象里没写的量仍然是默认值',
    driveConf({ drive: { risePerMin: { bored: 2 } } }).risePerMin.curious === conf.risePerMin.curious);
  ok('enabled:false 能整体关掉', driveConf({ drive: { enabled: false } }).enabled === false);
}

console.log('\n# 2. 时间推进：闲着涨、做事降、有人说话归零');
{
  const T0 = 1_800_000_000_000;
  let now = T0;
  const d = new Drive(model, { now: () => now });
  d.update({ state: 'idle', energy: 80, quietMs: 0, now });
  const b0 = d.need.bored;
  // 一拍最多推进一分钟（服务被挂起、电脑休眠回来时不跳变），所以按拍走十分钟。
  for (let i = 0; i < 20; i += 1) {
    now += 30_000;
    d.update({ state: 'idle', energy: 80, quietMs: 0, now });
  }
  ok('床上发呆十分钟，闷起来了', d.need.bored > b0 + 5);

  const b1 = d.need.bored;
  for (let i = 0; i < 10; i += 1) {
    now += 30_000;
    d.update({ state: 'desk', energy: 70, quietMs: 0, now });
  }
  ok('在电脑前忙着，闷往下掉', d.need.bored < b1);

  d.need.lonely = 60;
  now += 30_000;
  d.update({ state: 'desk', energy: 70, quietMs: 3000, now });
  ok('有人说话，想说话的劲儿往回掉', d.need.lonely < 60);
}

console.log('\n# 3. 累：只剩「回床上」，费神的事一个都不冒');
{
  const T0 = 1_800_100_000_000;
  let now = T0;
  const d = new Drive(model, { now: () => now });
  d.update({ state: 'idle', energy: 40, quietMs: 0, now });   // tired = 60：乏，但没困透
  ok('精力 40 → 有点乏', d.need.tired === 60);
  ok('乏成这样，念头只剩回床上', d.current(now)?.action === 'idle');
  ok('这时不会说想去画画', d.current(now)?.action !== 'draw');

  d.need.restless = 100;
  d.need.curious = 100;
  ok('再手痒也不会冒画画/刷抖音', ['idle'].includes(d.current(now)?.action));

  // 困透了（精力 20 → tired 80）：直接睡，不再是「回床上歪着」。
  const out = new Drive(model, { now: () => now });
  out.update({ state: 'idle', energy: 20, quietMs: 0, now });
  ok('精力见底就直接睡下', out.current(now)?.action === 'sleep');
  ok('这时候不会再叫他去窗边/画画', !['window', 'draw', 'read', 'desk'].includes(out.current(now)?.action));
}

console.log('\n# 4. 门槛与冷却');
{
  const T0 = 1_800_200_000_000;
  let now = T0;
  const d = new Drive(model, { now: () => now });
  d.need.bored = 30;
  ok('闷到 30 还不到门槛，不冒念头', d.current(now) === null);

  d.need.bored = 70;
  const w = d.current(now);
  ok('过了门槛就想出去（窗边这种小事）', w?.action === 'window' && w.tier === 'small');
  ok('强度是个整数，不打小算盘', Number.isInteger(w.strength));

  d.markActed('window', now);
  ok('去过一次，闷劲儿卸掉', d.need.bored < 30);
  ok('同一件事开始冷，不会连着去', d.current(now) === null);

  now += 3 * 60_000;
  d.need.bored = 70;
  ok('冷却期没过，还是不再冒', d.current(now) === null);
  now += 10 * 60_000;
  ok('冷够了才会再想', d.current(now)?.action === 'window');
}

console.log('\n# 5. 分档：费神的事门槛更高，且到点才交给她拍板');
{
  const T0 = 1_800_300_000_000;
  const now = T0;
  const d = new Drive(model, { now: () => now });
  d.need.restless = 66;   // 过了 threshold(65)，但没到 askThreshold(85)
  d.need.bored = 0;
  ok('手有点痒，但还没痒到值得叫她自己想', d.current(now) === null);
  d.need.restless = 88;
  const w = d.current(now);
  ok('痒到 88，这个念头该她自己拍板', w?.tier === 'big' && ['draw', 'read'].includes(w.action));
  d.markAsked(now);
  ok('刚问过就不重复打扰她', d.current(now) === null);
  ok('问她之前记了时间', d.askedAt === now);
}

console.log('\n# 6. 她自己那句话：第一人称、不含数字和能力 id');
{
  const T0 = 1_800_400_000_000;
  const now = T0;
  const d = new Drive(model, { now: () => now });
  d.need.bored = 70;
  const line = d.line(now);
  ok('说得出心里想去哪', line.includes('想去窗边站一会') || line.includes('想回床上'));
  ok('带一句为什么', line.includes('（') && line.includes('）'));
  ok('不含裸数字', !/\d/.test(line));
  ok('不点能力 id / 片段名', !['window', 'idle', 'draw', 'desk', 'phone', 'read'].some((k) => line.includes(k)));
  ok('说的是「想」，不提前宣布自己已经去了', line.includes('想') && !line.includes('已经'));

  const quiet = new Drive(model, { now: () => now });
  ok('没什么想的时候一个字都不加', quiet.line(now) === '');
}

console.log('\n# 7. 安静型密度：四小时里她自己动几次');
{
  const T0 = 1_800_500_000_000;
  let now = T0;
  let energy = 72;
  const d = new Drive(model, { now: () => now });
  const acts = [];
  const asks = [];
  // 每 30 秒一拍，四个小时。她一直躺在床上发呆，没人说话。
  for (let i = 0; i < 480; i += 1) {
    now += 30_000;
    energy = Math.min(100, energy + 3 * 0.5);     // 躺着回精力
    const quietMs = now - T0;
    d.update({ state: 'idle', energy, quietMs, now });
    const w = d.current(now);
    if (!w) continue;
    if (w.tier === 'small') {
      acts.push({ at: now, action: w.action });
      d.markActed(w.action, now);
    } else if (now - d.askedAt > d.conf.askCooldownMs) {
      asks.push({ at: now, action: w.action });
      d.markAsked(now);
    }
  }
  const span = (now - T0) / 3600_000;
  console.log(`      四小时里：自己动 ${acts.length} 次，叫她拍板 ${asks.length} 次`);
  console.log('      ' + acts.map((a) => `${((a.at - T0) / 60000).toFixed(0)}分:${a.action}`).join('  '));
  ok('四小时里自己动了 2~6 次（安静型，不是乱窜）', acts.length >= 2 && acts.length <= 6);
  ok('叫她自己拿主意不超过 6 次（不轰炸）', asks.length <= 6);
  ok('没有连着一分钟内动两次', acts.every((a, i) => i === 0 || a.at - acts[i - 1].at >= 60_000));
  ok('动过的事都是那六件里的一件', acts.every((a) => DRIVE_WISHES[a.action]));
}

console.log('\n# 8. 她说不去：这股劲儿压回去，过一阵再说');
{
  const T0 = 1_800_600_000_000;
  const now = T0;
  const d = new Drive(model, { now: () => now });
  d.need.restless = 90;
  const w = d.current(now);
  ok('先有个念头', w?.tier === 'big');
  d.markDeclined(now, w.need);
  ok('她说不去，手痒的劲儿压下去', d.need.restless < 45);
  ok('短时间内不再提', d.current(now) === null);
}

console.log('\n# 9. 接进处境：多一句话，不多一行 tag');
{
  const awareSrc = fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8');
  ok('处境里接了 drive 这个入参', /drive = ''/.test(awareSrc) && /driveNote/.test(awareSrc));
  ok('挂在已有那一行末尾（桥接白名单零改动）', !/tag: 'drive'/.test(awareSrc));
  const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('服务里每拍推一次内驱力', /driveTick\(now\)/.test(serveSrc));
  ok('小事直接下给身体，不等任何人', /pushStructured\(wish\.action/.test(serveSrc) && /source: 'self'/.test(serveSrc));
  ok('费神的事叫醒她自己拍板', /reflection\.force\(now\)/.test(serveSrc));
  ok('真去做了就把劲儿卸掉', /drive\.markActed\(intent\.action/.test(serveSrc));
  ok('健康接口能看到她此刻想什么', /drive: drive\.snapshot\(\)/.test(serveSrc));
}

console.log('\n# 10. 睡觉是她自己的一件小事：困了就睡，偷懒也能睡，不困不睡');
{
  const T0 = 1_800_700_000_000;
  const now = T0;

  // ① 精力见底：只剩「睡下」这一件，连「回床上歪着」都不必了。
  const dead = new Drive(model, { now: () => now });
  dead.update({ state: 'idle', energy: 8, quietMs: 0, now });
  ok('精力 8 → 困透了', dead.need.tired >= dead.conf.sleepAt);
  ok('困透了就自己睡下', dead.current(now)?.action === 'sleep');
  ok('不是「回床上发呆」', dead.current(now)?.action !== 'idle');
  ok('也不会还想出去逛', dead.current(now)?.action !== 'window');

  // ② 偷懒：有点乏 + 闷得慌 —— 睡一觉跟「回床上躺着」并列可选，她挑了睡。
  const lazy = new Drive(model, { now: () => now });
  lazy.update({ state: 'idle', energy: 35, quietMs: 0, now });   // tired = 65：乏，还没困透
  lazy.need.bored = 70;
  ok('乏且闷时，睡也是一个选项', lazy.current(now)?.action === 'sleep');

  // ③ 只是有点累、并不闷：那还是回床上歪着，不拿睡觉搪塞。
  const mild = new Drive(model, { now: () => now });
  mild.update({ state: 'idle', energy: 35, quietMs: 0, now });
  mild.need.bored = 20;
  ok('只是有点乏就回床歪着', mild.current(now)?.action === 'idle');
  ok('不会一累就睡过去', mild.current(now)?.action !== 'sleep');

  // ④ 精神好的时候，睡觉这个念头根本不出现。
  const fresh = new Drive(model, { now: () => now });
  fresh.update({ state: 'idle', energy: 90, quietMs: 0, now });
  fresh.need.bored = 90;
  ok('精神好就不睡', fresh.current(now)?.action !== 'sleep');

  // ⑤ 睡着之后（tired 还高）不该一直重复冒「想睡」：刚做过就冷着。
  const slept = new Drive(model, { now: () => now });
  slept.update({ state: 'idle', energy: 8, quietMs: 0, now });
  const w = slept.current(now);
  slept.markActed(w.action, now);
  ok('刚睡下不会再冒第二个念头', slept.current(now) === null);

  // ⑥ 她得知道自己刚做了什么 —— 主动汇报要靠这句开口。
  ok('记得自己刚做了什么', slept.doneLine(now).includes('我自己'));
  ok('睡醒也能记一句', (() => {
    const d2 = new Drive(model, { now: () => now });
    d2.noteSelf('我自己睡醒了（睡了 30 分钟，精神回来了）', now);
    return d2.doneLine(now).includes('睡醒');
  })());
  ok('做过的事不会一直挂在嘴边', (() => {
    const d2 = new Drive(model, { now: () => now });
    d2.noteSelf('我自己走到窗边站了会儿', now);
    return d2.doneLine(now + 20 * 60_000) === '';
  })());
}

console.log('\n# 11. 自己睡 ≠ 被关掉：睡够了能自己醒，断链的睡不能');
{
  const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('服务里有睡眠节拍', /function sleepTick\(now\)/.test(serveSrc) && /sleepTick\(now\)/.test(serveSrc));
  ok('自己睡下时单独记一笔', /selfSleep = \{ at: now, why: wish\.urge/.test(serveSrc));
  ok('断链的睡不归它管（闸门语义不变）', /if \(!link\.status\(\)\.linked\) \{ selfSleep = null; return; \}/.test(serveSrc));
  ok('睡够 / 睡久了自己醒', /pushStructured\('wake'/.test(serveSrc) && /source: 'self'/.test(serveSrc));
  ok('有最短睡眠时间，不会刚躺下就爬起来', /minMs: 12 \* 60_000/.test(serveSrc));
  ok('醒了也记一笔她知道的事', /noteSelf\(`我自己睡醒了/.test(serveSrc));
  ok('精力回升由真实时间算（睡着才真回血）', /sleep: 'sleep'/.test(fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8')));
}

console.log('\n# 12. 主动汇报：只叫醒她，说不说由她');
{
  const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('做完事情会排一次汇报', /function armSelfReport/.test(serveSrc) && /armSelfReport\(wish, now\)/.test(serveSrc));
  ok('只有真的换了地方做了点什么才值得说', /actions: \['window', 'read', 'draw', 'desk'\]/.test(serveSrc));
  ok('汇报走的是她自己的意识（同一个会话）', /wakeConsciousness\(\{ reason: 'selfreport' \}\)/.test(serveSrc));
  ok('他刚说过话就不必再专门汇报', /REPORT_CONF\.quietSkipMs/.test(serveSrc));
  ok('有每日上限，不会一直找他', /dailyCap: 4/.test(serveSrc));
  ok('睡觉那次不汇报（刚躺下没什么好说的）', /if \(wish\.action === 'sleep'\) \{[\s\S]{0,220}armSelfReport/.test(serveSrc));
  const bridge = fs.readFileSync(bridgeDir() + '/src/bridge.js', 'utf8');
  ok('桥接认得这个唤醒原因', bridge.includes("reason === 'selfreport'"));
  ok('明确写了「不想说就安静收尾」', bridge.includes('不想说、觉得没什么可说的'));
}

console.log('\n# 13. 她自己定下一步：定了不等于马上做，到点还得她点头');
{
  const T0 = 1_800_800_000_000;
  const now = T0;
  const d = new Drive(model, { now: () => now });
  d.need.bored = 0; d.need.restless = 0; d.need.curious = 0;
  ok('定得下计划', d.setPlan('read', now + 12 * 60_000, now, '等会儿想去翻两页书'));

  ok('还没到点就不催她', d.current(now) === null);
  ok('但她自己记得许过这件事', d.planLine(now).includes('翻两页书'));
  ok('这句里没有裸数字', !/\d/.test(d.planLine(now)));

  const due = now + 13 * 60_000;
  const w = d.current(due);
  ok('到点了，念头是「先前说好的那件事」', w?.action === 'read' && w.from === 'plan');
  ok('说得清这是她自己定的', String(w?.why).includes('我自己'));
  ok('处境里也认到点了', d.planLine(due).includes('待会儿'));

  d.markActed('read', due);
  ok('做到了，计划结清', d.plan === null);

  // 困透了：计划让路给睡觉。
  const tired = new Drive(model, { now: () => now });
  tired.need.bored = 0; tired.need.restless = 0;
  tired.update({ state: 'idle', energy: 6, quietMs: 0, now });
  tired.setPlan('read', now + 60_000, now);
  ok('困得睁不开眼时，计划让路', tired.current(now + 120_000)?.action !== 'read');

  // 拖了两个多小时还没轮上：作废，别硬塞。
  const stale = new Drive(model, { now: () => now });
  stale.setPlan('window', now + 5 * 60_000, now);
  ok('过时太久就不提了', stale.current(now + 3 * 3600_000) === null);

  // 服务侧：只有她自己说的才记成计划；他的指令走意愿审查（consent.mjs），可以被她拒。
  const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('服务里认得出「等会儿要干嘛」', /function planIntent/.test(serveSrc));
  ok('只认她自己说的', /if \(isHerSource\(source\)\)/.test(serveSrc));
  ok('他的指令不再「照旧立刻落地」', /judgeDirective\(\{/.test(serveSrc));
  ok('记成计划后不当场驱动身体', /flow: 'planned'/.test(serveSrc));
  ok('计划也进处境里', /drive\.planLine\(\) \+ drive\.line\(\)/.test(serveSrc));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
