// 验收：发消息门控（send-gate.mjs）—— 用户 2026-11-18 定案的四条规则。
//
// 覆盖 ① 移动 / 赶路一律不发（最高优先级，含去床、去窗边、去任何动作点）；
// ② 床上必须 phone（看手机），idle / sleep / dreamwalk 都不行；
// ③ 看手机循环里还得等手机举到脸前（phoneFaceDelayMs）；
// ④ 其他动作循环（书桌 / 书架 / 画板 / 窗边）不强制用手机；
// ⑤ 规则冲突时按「移动中禁发 > 床上必须用手机」；
// ⑥ 措辞是她说得出口的第一人称，不含能力 id、clip 名、实现词；
// ⑦ 服务侧与桥接侧真的接上了这道闸门（源码级断言，不用起服务）。
// 纯函数单测：零网络、零文件写、零真实时间。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { judgeMessageGate, messageGateLine, sendGateConf, gateTag, SEND_GATE_DEFAULTS } from './send-gate.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const conf = sendGateConf(model);

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};
const spotOf = (state) => model.states?.[state]?.spot || null;
const judge = (state, extra = {}, c = conf) => judgeMessageGate({
  state, spot: spotOf(state), moving: false, movingTo: '', faceMs: 60_000, ...extra
}, c);

console.log('# 1. 配置：写漏一项不让整段失效');
{
  const c = sendGateConf({});
  ok('没有 sendGate 段也能跑', c.enabled === true && c.waitMs > 0);
  ok('默认床上的那个 spot 是 bed', c.bedSpot === 'bed');
  ok('默认床上必须用手机', c.bedMustUsePhone === true);
  ok('默认最多等 12 秒（够她走完 idle 剩余一轮 + grab）', c.waitMs === 12000);
  ok('waitMs 可配', sendGateConf({ sendGate: { waitMs: 3000 } }).waitMs === 3000);
  ok('phoneFaceDelayMs 可配', sendGateConf({ sendGate: { phoneFaceDelayMs: 0 } }).phoneFaceDelayMs === 0);
  ok('enabled:false 能整体关掉', sendGateConf({ sendGate: { enabled: false } }).enabled === false);
  ok('写了个负数的等时不会变成立刻超时', sendGateConf({ sendGate: { waitMs: -5 } }).waitMs === 0);
  ok('model-v9.json 里真有一段 sendGate', Boolean(model.sendGate) && model.sendGate.enabled === true);
  ok('sendGate 段写明四条规则 / 优先级', /移动/.test(model.sendGate._note) && /优先级/.test(model.sendGate._note));
}

console.log('\n# 2. 规则①：移动 / 赶路一律不发（最高优先级）');
{
  // 路上：哪怕目标是手机、哪怕床上、哪怕她已经在看手机循环里，都不许发。
  for (const state of ['idle', 'phone', 'desk', 'read', 'draw', 'window']) {
    const r = judge(state, { moving: true, movingTo: '窗边' });
    ok(`正往窗边去（此刻在${state}）→ 不发`, r.allow === false && r.code === 'moving');
  }
  ok('去床的路上也不发', judge('sleep', { moving: true, movingTo: '床' }).code === 'moving');
  ok('去其他动作点的路上也不发', judge('draw', { moving: true, movingTo: '画板' }).code === 'moving');
  const line = messageGateLine(judge('idle', { moving: true, movingTo: '书架' }), { movingTo: '书架' });
  ok('路上那句话点明「脚还没站稳、一句也发不出去」', /路上/.test(line) && /发不出去/.test(line));
  ok('路上那句话告诉她站定再说', /站定/.test(line));
}

console.log('\n# 3. 规则②：在床上必须用手机（看手机）');
{
  const idle = judge('idle');
  ok('躺在床上发呆 → 不发', idle.allow === false && idle.code === 'need-phone');
  ok('不发时明确要求她先拿手机', idle.need === 'phone');
  ok('睡着 → 不发', judge('sleep').allow === false && judge('sleep').code === 'asleep');
  ok('梦游 → 不发', judge('dreamwalk').allow === false && judge('dreamwalk').code === 'asleep');
  ok('睡着时不用她再拿手机（叫醒是另一条线）', judge('sleep').need === null);
  const phone = judge('phone', { faceMs: 5000 });
  ok('手机举在脸前 → 发', phone.allow === true && phone.code === 'phone');
  const line = messageGateLine(judge('idle'), {});
  ok('床上那句话说的是「手机还在床头」', /手机还在床头/.test(line));
  ok('床上那句话要求先拿起来再应声', /拿起来/.test(line) && /别应声/.test(line));
  ok('睡着那句话说的是先醒了再拿手机', /睡着/.test(messageGateLine(judge('sleep'), {})));
}

console.log('\n# 4. 规则③：看手机循环里，还得等手机真的举到脸上');
{
  const lifting = judge('phone', { faceMs: 0 });
  ok('刚进看手机（0ms）→ 再等等', lifting.allow === false && lifting.code === 'lifting');
  ok('刚举起来时还是要求手机', lifting.need === 'phone');
  ok('差一点点也不行', judge('phone', { faceMs: conf.phoneFaceDelayMs - 1 }).allow === false);
  ok('到点了就放行', judge('phone', { faceMs: conf.phoneFaceDelayMs }).allow === true);
  ok('已经举了很久当然放行', judge('phone', { faceMs: 4000 }).allow === true);
  ok('页面明确说举好了，就算刚进也放行',
    judge('phone', { faceMs: 0, phoneReady: true }).allow === true);
  const line = messageGateLine(judge('phone', { faceMs: 0 }), {});
  ok('举手机的措辞是「还没举到脸前」', /还没举到脸前/.test(line));
}

console.log('\n# 5. 规则④：其他动作循环不强制用手机');
{
  // 2026-11-19 改口径：只有手边真有设备的位置（书桌）能直接说。
  // 窗边 / 书架 / 画板前必须先走回床边把手机拿起来（用户原话：
  // 「角色在窗边站着也能回复，预期是在床上拿手机回复」）。
  const atDesk = judge('desk');
  ok('在书桌前（有电脑）→ 发得出', atDesk.allow === true && atDesk.code === 'elsewhere');
  for (const state of ['read', 'draw', 'window']) {
    const r = judge(state);
    ok(`在${state}的循环里（没拿手机）→ 不发，先回床拿手机`,
      r.allow === false && r.code === 'need-phone' && r.need === 'phone' && r.away === true);
  }
  const atShelf = messageGateLine(judge('read'), { hasDevice: false });
  ok('书架前那句说清「先走回床边把手机拿起来」', /走回床边/.test(atShelf) && /手机/.test(atShelf));
  const deskLine = messageGateLine(judge('desk'), { hasDevice: true });
  ok('电脑前那句承认「人就在电脑前」', /电脑前/.test(deskLine));
  ok('电脑前也能分享', /分享/.test(deskLine));
  ok('电脑前不该再说「先去拿手机」', !/先去拿手机/.test(atDesk));
}

console.log('\n# 6. 规则冲突：移动中禁发 > 床上必须用手机');
{
  // 床上 + 正在去拿手机：必须报「移动中」，不是「还没拿手机」。
  const walkingToPhone = judge('idle', { moving: true, movingTo: '手机' });
  ok('床上正走去拿手机 → moving（不是 need-phone）', walkingToPhone.code === 'moving');
  // 已经在 phone 循环里、但身体正在离开（回床过渡）：也不许发。
  const leavingPhone = judge('phone', { moving: true, movingTo: '床', faceMs: 5000 });
  ok('看手机看得好好的，人正往床走 → 也不发', leavingPhone.code === 'moving' && leavingPhone.allow === false);
  ok('关掉床上那条规则后，床边发呆也允许（只有这一处可关）',
    judge('idle', {}, { ...conf, bedMustUsePhone: false }).allow === true);
  ok('但关掉床上那条，移动中仍然禁发',
    judge('idle', { moving: true }, { ...conf, bedMustUsePhone: false }).code === 'moving');
  ok('门控整体关掉时才一律放行', judge('idle', { moving: true }, { ...conf, enabled: false }).allow === true);
}

console.log('\n# 7. 没页面 / 看不见身体：不许把对话卡死');
{
  const noRoom = judgeMessageGate({ state: 'idle', spot: 'bed', moving: false, faceMs: 0, noRoom: true },
    { ...conf, enabled: true });
  // 模块本身只认 state；「没页面就放行」是 serve 的判断（这里只验 serve 真的这么写）。
  ok('模块对床上发呆仍然是「不发」（兜底不在这里放）', noRoom.allow === false);
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('serve：页面还没上报 → 直接放行',
    /if \(!roomSnapshot\)[\s\S]{0,220}code: 'no-room'/.test(serve));
  ok('serve：等不到就放行（timedOut 仍然回 200）',
    /timedOut: !judge\.allow/.test(serve));
  ok('serve：等她的时候顺手推她一把去拿手机',
    /pushStructured\('phone', \{ source: 'message'/.test(serve));
  ok('serve：只推一次，不是每 200ms 排一条', /!nudged/.test(serve));
  ok('serve：页面没开时 /api/health 也能读', /sendGate: sendGateView\(\)/.test(serve));
}

console.log('\n# 8. 话术干净：第一人称、无数字、无能力 id');
{
  const samples = [
    judge('idle'), judge('sleep'), judge('phone', { faceMs: 0 }), judge('phone', { faceMs: 9000 }),
    judge('idle', { moving: true, movingTo: '画板' }), judge('read'), judge('desk')
  ].map((r, i) => messageGateLine(r, { hasDevice: i === 6, movingTo: '画板' })).filter(Boolean);
  ok('七种情形都有话说', samples.length === 7);
  ok('没有数字', samples.every((s) => !/\d/.test(s)));
  ok('没有能力 id / clip 名', samples.every((s) => !/phone|desk|read|draw|window|idle|sleep|\.mp4|goTo/.test(s)));
  ok('不以第三人称说自己', samples.every((s) => !/^她/.test(s)));
  ok('句子都以句号收尾', samples.every((s) => /。$/.test(s)));
  for (const s of samples) console.log('       「' + s + '」');
  ok('日志标签能区分放行/等待', gateTag(judge('phone')) === '放行(phone)' && gateTag(judge('idle')) === '等待(need-phone)');
}

console.log('\n# 9. 接线：桥接真的在发送前问了一句');
{
  const bridgePath = bridgeDir() + '/src/bridge.js';
  const gatePath = bridgeDir() + '/src/she-send-gate.js';
  let src = '', mod = '';
  try { src = fs.readFileSync(bridgePath, 'utf8'); mod = fs.readFileSync(gatePath, 'utf8'); } catch { src = ''; }
  if (!src) {
    console.log('  --  桥接不在本机这个路径上，跳过（服务侧断言已覆盖）');
  } else {
    ok('桥接有独立的门控客户端', /export function createSheSendGate/.test(mod));
    ok('客户端问的是 /api/send-gate', /\/api\/send-gate/.test(mod));
    ok('只拦私聊（群里不按她的身体卡发言）', /keys: \['private'\]/.test(mod));
    ok('房间连不上就放行', /code: 'no-room'/.test(mod));
    ok('刚放行过就复用（一次回复拆几条不必每条都问）', /cacheMs/.test(mod));
    ok('桥接把她的回复路径接上了', /await sendToQQ\(key, plain, \{ gate: true \}\)/.test(src));
    ok('社交分条也接上了', /sendBurstToQQ\(key, messages, cfg\.social, undefined, \{ gate: true \}\)/.test(src));
    ok('她通过工具发的消息也接上了', (src.match(/queueSendGate\(key\);/g) || []).length >= 4);
    ok('门控排进发送链而不是就地 await（顺序不乱）', /sendChain = waited\.then/.test(src));
    ok('系统消息（报错提示）照旧直接发，不经过身体这道闸门',
      src.includes('sendToQQ(key, `⚠️ agent 处理出错：${safeMsg}`)'));
  }
}

console.log('\n# 10. awareness：她读到的规矩和闸门是同一份');
{
  const aware = fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8');
  ok('awareness 引了 send-gate', /from '\.\/send-gate\.mjs'/.test(aware));
  ok('awareness 用门控话术替换了设备口径', /messageGateLine\(/.test(aware));
  ok('没传 gate 时自己按房间粗判（单测可直接跑）', /judgeMessageGate\(\{/.test(aware));
  ok('serve 把页面真实位置算好的 gate 传进去了', /sendGate: currentSendGate\(\)/.test(
    fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8')));
}

console.log('\n# 11. 桥接客户端：永远 resolve、永远不卡对话');{
  const { createSheSendGate, sheSendGateConf } = await import(
    pathToFileURL(path.join(bridgeDir(), 'src', 'she-send-gate.js')).href
  ).catch(() => ({}));
  if (!createSheSendGate) {
    console.log('  --  桥接模块不在本机这个路径上，跳过');
  } else {
    ok('配置写漏退回默认', sheSendGateConf({}).waitMs === 12000 && sheSendGateConf({}).enabled === true);
    ok('可以整体关掉', sheSendGateConf({ enabled: false }).enabled === false);

    const calls = [];
    const mk = (response, conf = {}) => createSheSendGate({
      conf,
      roomUrl: 'http://room.test',
      nowImpl: () => 1000,
      log: () => {},
      fetchImpl: async (url, init) => { calls.push({ url, init }); return response; }
    });

    // 关掉时一个请求都不发
    {
      calls.length = 0;
      const gate = mk({ ok: true, json: async () => ({ allow: false }) }, { enabled: false });
      const r = await gate.beforeSend('private:1');
      ok('关掉时直接放行且不发请求', r.allow === true && r.skipped === 'disabled' && calls.length === 0);
    }
    // 群聊不问
    {
      calls.length = 0;
      const gate = mk({ ok: true, json: async () => ({ allow: false }) });
      const r = await gate.beforeSend('group:9');
      ok('群聊不问、直接放行', r.allow === true && r.skipped === 'not-private' && calls.length === 0);
    }
    // 房间说可以
    {
      calls.length = 0;
      const gate = mk({ ok: true, json: async () => ({ allow: true, code: 'phone', waitedMs: 40 }) });
      const r = await gate.beforeSend('private:1');
      ok('房间说可以 → 放行', r.allow === true && r.code === 'phone');
      ok('请求体带上了 waitMs', JSON.parse(calls[0].init.body).waitMs === 12000);
    }
    // 房间说不行（它自己已经超时放行过，走到这里是明确拒绝）
    {
      const gate = mk({ ok: true, json: async () => ({ allow: false, code: 'moving' }) });
      const r = await gate.beforeSend('private:1');
      ok('房间明确说不行 → 不放行（由上层照发）', r.allow === false && r.code === 'moving');
    }
    // 房间连不上：放行
    {
      const gate = createSheSendGate({
        roomUrl: 'http://room.test', log: () => {},
        fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
      });
      const r = await gate.beforeSend('private:1');
      ok('房间连不上 → 放行，并把原因记下来', r.allow === true && /ECONNREFUSED/.test(r.error));
      ok('连不上不抛异常', true);
    }
    // 房间返回 500
    {
      const gate = createSheSendGate({
        roomUrl: 'http://room.test', log: () => {},
        fetchImpl: async () => ({ ok: false, status: 500 })
      });
      const r = await gate.beforeSend('private:1');
      ok('房间 500 → 放行', r.allow === true && r.code === 'no-room');
    }
    // 缓存：1.2 秒内同 key 不再问
    {
      let now = 5000;
      const calls2 = [];
      const gate = createSheSendGate({
        roomUrl: 'http://room.test',
        nowImpl: () => now,
        log: () => {},
        fetchImpl: async () => { calls2.push(1); return { ok: true, json: async () => ({ allow: true, code: 'phone' }) }; }
      });
      await gate.beforeSend('private:1');
      now += 500;
      const r2 = await gate.beforeSend('private:1');
      ok('刚放行过 → 复用（不重复问）', r2.skipped === 'recent' && calls2.length === 1);
      now += 2000;
      await gate.beforeSend('private:1');
      ok('过了缓存期再问一次', calls2.length === 2);
    }
  }
}

console.log('\n# 12. 对话热着就先别回床（免她来回拿手机）');
{
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('记下了他最后一次说话的时刻', /lastIncomingAt = Date\.now\(\);/.test(serve));
  ok('他还在说话就推迟回床', /Date\.now\(\) - lastIncomingAt < 90_000/.test(serve));
  ok('推迟的是「先拿着手机等他」，不是不回来了', /先拿着手机等他/.test(serve));
  ok('接口清单里收着 send-gate', fs.readFileSync(path.join(ROOT, '接口清单.md'), 'utf8').includes('/api/send-gate'));
}

console.log('\n# 13. 出门在外：整套房间门控不成立，立刻放行（2026-11-19 补）');
{
  // 她出门了（意识在桌面上那只身上）：房间这具身体是空的。
  // 以前这里照样按床判「手机还没拿起来」，桥接每回一句都要等满 12 秒才超时放行。
  const out = judge('idle', { out: true });
  ok('出门在外 → 放行', out.allow === true && out.code === 'out');
  ok('出门在外不要求她拿手机', out.need === null);
  ok('出门在外压过「赶路中」（赶路的是出门前那个念头，不是她）',
    judge('idle', { out: true, moving: true, movingTo: '书架' }).code === 'out');
  ok('出门在外压过「床上必须用手机」', judge('idle', { out: true, spot: 'bed' }).allow === true);
  ok('出门在外连睡着也不拦（房间里没人可睡）', judge('sleep', { out: true }).allow === true);
  ok('只有真的 out 才算，别把 undefined 当成出门',
    judge('idle').code === 'need-phone');
  ok('出门在外不往能力清单里塞房间那套规矩', messageGateLine(judge('idle', { out: true }), {}) === '');
  ok('日志标签认得出这一档', gateTag(judge('idle', { out: true })) === '放行(out)');
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('serve：出门后由 awayFromRoom() 判，判定仍交给 send-gate',
    /if \(awayFromRoom\(\)\)[\s\S]{0,400}judgeMessageGate\(\{[^}]*out: true/.test(serve));
  ok('serve：出门这件事比「页面还没上报」先判',
    serve.indexOf('awayFromRoom()') < serve.indexOf("code: 'no-room'"));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
