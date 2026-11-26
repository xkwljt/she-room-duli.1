// 验收：房间里「他要我做的事，我接不接」这一层（consent.mjs）。
//
// 覆盖 ① 只审要她出力的事、只审「应他要求」的那种；② 累到什么程度会拒；
// ③ 刚做过 / 被支使太密 / 心里想着别的，加在一起才拒；
// ④ 她此刻正想做这件事时不算拒的理由，反而是乐得去；
// ⑤ 同一件事三分钟内再来沿用上次那句，不翻来覆去；
// ⑥ 连拒两次之后放行一次，别把他关在门外；
// ⑦ 台词是她说得出口的第一人称，不含数字、不含能力 id；
// ⑧ 服务侧真的把「不动」落到身体上，并且记进日记与处境。
// 纯函数单测：零网络、零文件、零真实时间。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeDirective, consentConf, looksAsked } from './consent.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const T0 = 1_800_000_000_000;

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};
const judge = (extra, m = model) => judgeDirective({
  action: 'draw', text: '你画一张吧', source: 'user_message',
  energy: 90, asks: 0, actedAt: 0, refusals: [], now: T0, rand: 0, ...extra
}, m);

console.log('# 1. 配置：写漏一项不让整段失效');
{
  const conf = consentConf({});
  ok('没有 consent 段也能跑', conf.enabled === true && conf.at > 0);
  ok('默认审这四件事', conf.judged.join(',') === 'draw,desk,read,window');
  ok('judged 可配', consentConf({ consent: { judged: ['draw'] } }).judged.join(',') === 'draw');
  ok('at 可配', consentConf({ consent: { at: 80 } }).at === 80);
  ok('score 缺一项时其余仍是默认',
    consentConf({ consent: { score: { sameAction: 40 } } }).score.sameAction === 40 &&
    consentConf({ consent: { score: { sameAction: 40 } } }).score.tiredMid === conf.score.tiredMid);
  ok('enabled:false 能整体关掉', consentConf({ consent: { enabled: false } }).enabled === false);
}

console.log('\n# 2. 什么不算「他指使我」');
{
  ok('她自己想去的，不问', judge({ text: '我去翻两页书', source: 'she_said' }).judged === false);
  ok('她自己想去的，默认就放行', judge({ text: '我去翻两页书', source: 'she_said' }).accept === true);
  ok('他发的消息一律算要求（哪怕句子里没主语）',
    judge({ text: '随便画点什么吧', source: 'user_message' }).judged === true);
  ok('她把「他要我做什么」写进 say 也算',
    judge({ text: '他要我画一张，我去画了', source: 'she_said' }).judged === true);
  ok('「你让我」也算', looksAsked('你让我去电脑前坐着') === true);
  ok('「他刚才叫我去窗边」也算', looksAsked('他刚才叫我去窗边') === true);
  ok('「等下我去窗边站会儿」不算他指使', looksAsked('等下我去窗边站会儿') === false);
}

console.log('\n# 3. 哪些事不归她拍板（接口语义，拒了就是断了）');
for (const action of ['phone', 'sleep', 'idle', 'rest', 'wake']) {
  const r = judge({ action, energy: 5, rand: 1 });
  ok(`${action} 不审`, r.judged === false && r.accept === true);
}
ok('enabled:false 时连 draw 也直接放行',
  judge({ energy: 5 }, { consent: { enabled: false } }).accept === true);

console.log('\n# 4. 累：最硬的一条，也是她说得出口的那条');
{
  const tired = judge({ energy: 28 });
  ok('精力 28 直接不去', tired.accept === false);
  ok('理由记成「累透了」', tired.why === '累透了');
  ok('台词是第一人称，说累', /眼睛|睁不开/.test(tired.line));
  ok('精力 90 时照样去', judge({ energy: 90 }).accept === true);
  ok('精力 40 但没人一直支使，还是愿意去', judge({ energy: 40 }).accept === true);
}

console.log('\n# 5. 加在一起才拒：刚做过 + 被支使太密');
{
  const rested = judge({ energy: 60, actedAt: T0 - 60_000 });
  ok('精力还好、刚做完一张 → 还愿意（画板自己也有冷却）', rested.accept === true);
  const tiredSame = judge({ energy: 40, actedAt: T0 - 60_000 });
  ok('有点累 + 刚做完 → 不去', tiredSame.accept === false);
  ok('说的是「刚做完」', /刚做完/.test(tiredSame.line));
  const both = judge({ energy: 40, actedAt: T0 - 60_000, asks: 5 });
  ok('刚画完 + 半小时被派五次 → 也不去', both.accept === false);
  const crowded = judge({ energy: 90, asks: 5 });
  ok('精力很好时被连番支使也不至于翻脸', crowded.accept === true);
}

console.log('\n# 6. 她此刻正想做这件事：乐得去，不算拒的理由');
{
  const keen = judge({ energy: 40, asks: 3, wish: { action: 'draw', strength: 90 } });
  ok('正想画的时候让她画，去', keen.accept === true);
  const conflict = judge({ energy: 40, asks: 3, wish: { action: 'read', strength: 80 } });
  ok('心里正想着看书，让她画 → 不去', conflict.accept === false);
  ok('说的是「本来想干点别的」', /本来想/.test(conflict.line));
}

console.log('\n# 7. 随机项单独永远不足以拒绝（不然叫抽风，不叫脾气）');
{
  ok('精力满 + 最坏运气 → 还是去', judge({ energy: 90, rand: 1 }).accept === true);
  ok('精力 60 + 最坏运气 → 还是去', judge({ energy: 60, rand: 1 }).accept === true);
}

console.log('\n# 8. 同一个要求又来一次：沿用上次那句，不翻来覆去');
{
  const refusals = [{ action: 'draw', at: T0 - 60_000, line: '这会儿真没力气画，让我再歪一会儿。', why: '没力气' }];
  const again = judge({ energy: 90, refusals });
  ok('三分钟内同一个要求 → 还是不去', again.accept === false);
  ok('标记成 repeat', again.mode === 'repeat');
  ok('台词和上次一模一样', again.line === refusals[0].line);
}

console.log('\n# 9. 连拒两次之后放行一次：她能说不，但不能把他关在门外');
{
  const refusals = [
    { action: 'draw', at: T0 - 4 * 60_000, line: 'a', why: '没力气' },
    { action: 'draw', at: T0 - 2 * 60_000, line: 'b', why: '没力气' }
  ];
  const third = judge({ energy: 90, refusals });
  ok('第三次不再拦', third.accept === true);
  ok('说明了为什么不拦', /连着拒了几次/.test(third.why));
}

console.log('\n# 10. 台词干净：第一人称、不带数字、不带能力 id');
{
  const samples = [
    judge({ energy: 20 }),                                          // 累透
    judge({ energy: 40, actedAt: T0 - 1000 }),                      // 刚做过
    judge({ energy: 60, asks: 5, actedAt: T0 - 1000 }),             // 被支使太密
    judge({ energy: 40, asks: 3, wish: { action: 'read', strength: 90 } })   // 心里想着别的
  ].map((r) => r.line).filter(Boolean);
  ok('四句都出得来', samples.length === 4);
  ok('至少三种不同说法', new Set(samples).size >= 3);
  ok('没有数字', samples.every((s) => !/\d/.test(s)));
  ok('没有能力 id', samples.every((s) => !/draw|desk|read|window|idle/.test(s)));
  ok('不以第三人称说自己', samples.every((s) => !/^她/.test(s)));
  for (const s of samples) console.log('       「' + s + '」');
}

console.log('\n# 11. 服务侧：拒绝真的落到身体上，并且她自己知道');
{
  const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('落地前先过意愿审查', /judgeDirective\(\{/.test(serveSrc));
  ok('拒了就不给动作（landed:false + refused）', /refused: true/.test(serveSrc));
  ok('拒了记进日记', /kind: 'refuse'/.test(serveSrc));
  ok('拒了她自己得知道（写进处境）', /drive\.noteSelf\(`刚才\$\{consent\.ask\}/.test(serveSrc));
  ok('他真派下来的活记一笔（判支使太密）', /if \(consent\.judged\) askLog\.push\(now\)/.test(serveSrc));
  ok('拒绝之后给她一次开口的机会', /function refusalTick/.test(serveSrc) && /reason: 'refuse'/.test(serveSrc));
  ok('bridge 有对应的唤醒文案', (() => {
    const bridge = path.join(bridgeDir(), 'src', 'bridge.js');
    try { return /reason === 'refuse'/.test(fs.readFileSync(bridge, 'utf8')); } catch { return false; }
  })());
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
