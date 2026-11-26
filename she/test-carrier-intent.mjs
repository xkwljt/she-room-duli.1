// carrier-intent.mjs 的回归测试：只测「这句话是不是在换身体」。
//
// 这里最容易出错的不是漏认，而是**认错**：
//   · 她在屋里说「回床上」，不能被判成回屋（她本来就在屋里）；
//   · 她在屋里说「桌面上玩啥」（问句），不能被判成出门又出门；
//   · 她说「回屋睡觉」要带 settle=sleep，回来才有得选那条躺下的镜头。
import { carrierIntent, carrierTodo } from './carrier-intent.mjs';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
};

console.log('# 1. 出门');
{
  const cases = [
    '我出门了',
    '我先出去一下',
    '去桌面上玩',
    '到你屏幕上的桌宠里',
    '钻进屏幕里看看',
    '去你那边玩',
    '我想变成桌宠'
  ];
  for (const text of cases) {
    const r = carrierIntent(text);
    ok(text + ' → desk', r && r.to === 'desk', JSON.stringify(r));
  }
}

console.log('\n# 2. 回屋');
{
  const r1 = carrierIntent('我回屋了');
  ok('回屋 → room / idle', r1 && r1.to === 'room' && r1.settle === 'idle', JSON.stringify(r1));
  const r2 = carrierIntent('回去睡一会儿');
  ok('回去睡 → room / sleep', r2 && r2.to === 'room' && r2.settle === 'sleep', JSON.stringify(r2));
  const r3 = carrierIntent('回床上躺着');
  ok('回床上 → room / idle', r3 && r3.to === 'room' && r3.settle === 'idle', JSON.stringify(r3));
}

console.log('\n# 3. 不该认的');
{
  const none = [
    '我去书架翻两页书',
    '坐到画板前画一张',
    '窗边站会儿',
    '桌面上玩啥，你指个地方我怕乱点',   // 她在问，不是决定；而且「桌面上玩」在问句里
    '今天有点困'
  ];
  for (const text of none) {
    const r = carrierIntent(text);
    ok(text + ' → null', r === null, JSON.stringify(r));
  }
  ok('问句里的「桌面上玩」不算决定', carrierIntent('桌面上玩啥，你指个地方我怕乱点') === null);
  ok('有主语的意愿照样认', carrierIntent('我想出门了')?.to === 'desk');
  ok('空串 → null', carrierIntent('') === null);
  ok('null → null', carrierIntent(null) === null);
}

console.log('\n# 4. 已经在目标身体里就不切');
{
  const out = carrierIntent('我出门了');
  ok('屋里 + 出门 → 要切', carrierTodo(out, 'room') === out);
  ok('桌面上 + 出门 → 不切', carrierTodo(out, 'desk') === null);
  const home = carrierIntent('我回屋了');
  ok('桌面上 + 回屋 → 要切', carrierTodo(home, 'desk') === home);
  ok('屋里 + 回屋 → 不切', carrierTodo(home, 'room') === null);
  ok('认不出 → 不切', carrierTodo(null, 'room') === null);
}

console.log('\n# 5. 结构化意图');
{
  ok('{want:"出门"} 也认', carrierIntent({ want: '出门' })?.to === 'desk');
  ok('{want:"回屋"} 也认', carrierIntent({ want: '回屋' })?.to === 'room');
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
