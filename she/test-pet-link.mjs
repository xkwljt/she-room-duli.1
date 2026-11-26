// 验收：桌宠接线（pet-link.mjs）—— 她走出房间以后，房间去指挥桌面上的那只。
//
// 覆盖 ① 端口不写死：扫 loopback → 用 /api/pet/state 认人 → 缓存住；
// ② 找不到就是找不到（`pet-not-found`），不许抛、不许卡住房间；
// ③ 六个动作各自的请求体 / 返回语义，`unknown-mode` 原样上抛不粉饰；
// ④ place 只认数字，不会把 undefined 写成「0 像素」把宠物挪到角落；
// ⑤ 调用失败就把 base 丢掉，下一次重新找（进程重启 / 端口换了都能自愈）；
// ⑥ 服务侧真接上了这条线（源码级断言 + health 里看得见）。
// 纯单测：假 fetch、假 netstat、假时钟，零真实网络。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPetLink, petLinkConf, parseListeningPorts, normalizePetState, PET_LINK_DEFAULTS, pickAct,
  screenCornerOf, deskPositionOf
} from './pet-link.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
// 第 1~13 节测的是**老那代**（@linxin666/dsh-pet@0.4.8，路由 /api/pet/*）。
// 2026-11-19 起线上默认已经切成大只那只（desk7340），这些老用例必须显式锁回 linxin，
// 否则它们会拿新方言去问一个只有老接口的假世界，全线假失败。
const linxinConf = () => ({ ...petLinkConf(model), backend: 'linxin' });

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};

/** netstat 的假输出：只留 127.0.0.1 LISTENING，和几行干扰项。 */
const NETSTAT = `
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1088
  TCP    127.0.0.1:3100         0.0.0.0:0              LISTENING       16640
  TCP    127.0.0.1:57635        0.0.0.0:0              LISTENING       1892
  TCP    127.0.0.1:8790         0.0.0.0:0              LISTENING       27164
  TCP    127.0.0.1:57635        127.0.0.1:51000        ESTABLISHED     1892
  TCP    [::1]:57636            0.0.0.0:0              LISTENING       1892
`;

const PET_STATE = {
  animation: 'idle',
  phase: 'idle',
  pet: { id: 'whale-girl-refined', displayName: '鲸鱼娘（精致版）' },
  name: '鲸鱼娘（精致版）',
  display: { visible: false, size: 160, right: 1109, bottom: 458 },
  gameplay: { mode: null, stats: { mood: 24.8, energy: 0, fullness: 0 } },
  affinity: { rank: '心有灵犀' }
};

/**
 * 一个假的世界：只有 petBase 那一处端口答得出桌宠状态，
 * 其余端口一律 404（模拟本机那一堆不相干的监听）。
 */
function fakeWorld(opts = {}) {
  const calls = [];
  const petBase = opts.petBase ?? 'http://127.0.0.1:57635';
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body ?? null });
    const r = opts.fetchImpl ? await opts.fetchImpl(url, init) : null;
    if (r) return r;
    if (!url.startsWith(petBase)) return { ok: false, status: 404, text: async () => 'nope' };
    const p = url.slice(petBase.length);
    const respond = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) });
    if (p === '/api/pet/state') return respond(opts.state ?? PET_STATE);
    if (p === '/api/pet/set-visible') return respond({ ok: true, display: { ...PET_STATE.display, visible: true } });
    if (p === '/api/pet/gameplay/mode') {
      const mode = JSON.parse(init.body).mode;
      // 实测：桌宠对没声明的模式返回的是 **HTTP 200 + {ok:false}**，不是 4xx。
      const declared = ['play', 'read', 'eat', 'boba', 'wave', 'think'];
      if (mode !== null && !declared.includes(mode)) return respond({ ok: false, error: 'unknown-mode' });
      return respond({ ok: true, view: { mode, stats: {} } });
    }
    if (p === '/api/pet/set-config') return respond({ ok: true, display: { ...PET_STATE.display, ...JSON.parse(init.body) } });
    if (p === '/api/pet/interact') return respond({ ok: true, hit: true });
    return respond({ error: 'not-found' }, 404);
  };
  let netstatCalls = 0;
  const netstat = async () => { netstatCalls += 1; return opts.netstat ?? NETSTAT; };
  let t = 1_000_000;
  const now = () => t;
  const advance = (ms) => { t += ms; };
  return {
    fetchImpl, netstat, now, advance, calls,
    get netstatCalls() { return netstatCalls; }
  };
}

console.log('# 1. 配置：写漏一项不让整段失效');
{
  const c = petLinkConf({});
  ok('没有 petLink 段也能跑', c.enabled === true);
  ok('默认 base 是 auto（端口每次随机，写死必失效）', c.base === 'auto');
  ok('默认认得鲸鱼娘', c.petId === 'whale-girl-refined');
  ok('默认探测超时是短的（扫端口不能慢）', c.probeTimeoutMs <= 1000 && c.probeTimeoutMs > 0);
  ok('动作超时比探测宽松', c.callTimeoutMs > c.probeTimeoutMs);
  ok('enabled:false 能整体关掉', petLinkConf({ petLink: { enabled: false } }).enabled === false);
  ok('写死的 base 末尾斜杠会被去掉', petLinkConf({ petLink: { base: 'http://127.0.0.1:1/' } }).base === 'http://127.0.0.1:1');
  ok('负数的超时不会变成 0', petLinkConf({ petLink: { callTimeoutMs: -1 } }).callTimeoutMs === PET_LINK_DEFAULTS.callTimeoutMs);
  ok('model-v9.json 里真有一段 petLink', Boolean(model.petLink) && model.petLink.enabled === true);
  ok('配置里写明了「端口每次启动随机」', /端口每次启动随机|随机/.test(model.petLink._note || ''));
}

console.log('\n# 2. 端口清单：只认 127.0.0.1 的 LISTENING');
{
  const ports = parseListeningPorts(NETSTAT);
  ok('认得出 3100 / 57635 / 8790', ports.includes(3100) && ports.includes(57635) && ports.includes(8790));
  ok('不认 0.0.0.0 上的 135', !ports.includes(135));
  ok('不认 ESTABLISHED 那一行带来的重复', ports.filter((p) => p === 57635).length === 1);
  ok('不认 IPv6 的 [::1]（桌宠只开 v4 loopback）', !ports.includes(57636));
  ok('大的端口号排在前面（刚起来的进程先问）', ports[0] === 8790 || ports[0] >= 57635);
  ok('空输入不炸', parseListeningPorts('').length === 0);
  ok('乱七八糟的输出不炸', parseListeningPorts('hello\nworld').length === 0);
}

console.log('\n# 3. 认人：state 归一化');
{
  const snap = normalizePetState(PET_STATE);
  ok('认得出是哪一只', snap.petId === 'whale-girl-refined');
  ok('带着显示名', snap.displayName === '鲸鱼娘（精致版）');
  ok('visible 是布尔', snap.visible === false);
  ok('位置是数字', snap.right === 1109 && snap.bottom === 458);
  ok('模式为 null 时不炸', snap.mode === null);
  ok('不是 state 形状就返回 undefined', normalizePetState({ hello: 1 }) === undefined);
  ok('缺 pet.id 也算不出来', normalizePetState({ display: {} }) === undefined);
  ok('缺 display 也算不出来', normalizePetState({ pet: { id: 'x' } }) === undefined);
  ok('null / undefined 不炸', normalizePetState(null) === undefined && normalizePetState(undefined) === undefined);
}

console.log('\n# 4. 找它：扫端口 → 认人 → 缓存');
{
  const w = fakeWorld();
  const link = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, log: () => {} });
  const snap = await link.state();
  ok('找到了', snap.ok === true && snap.base === 'http://127.0.0.1:57635');
  ok('报的是她', snap.petId === 'whale-girl-refined');

  const before = w.netstatCalls;
  await link.state();
  ok('第二次不再重扫端口（缓存住了）', w.netstatCalls === before);

  w.advance(PET_LINK_DEFAULTS.cacheMs + 1);
  const before2 = w.netstatCalls;
  await link.state();
  ok('缓存过期后会重扫一次', w.netstatCalls === before2 + 1);
  ok('status() 里有 base 和年龄（health 要用）', link.status().base === 'http://127.0.0.1:57635' && typeof link.status().ageMs === 'number');
}

console.log('\n# 5. 找不到 / 挂掉：一律 ok:false，绝不抛');
{
  const w = fakeWorld({ netstat: '' });
  const link = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, log: () => {} });
  const r = await link.state();
  ok('没有候选端口 → ok:false', r.ok === false);
  ok('理由是 no-loopback-ports（不是瞎报 not-found）', r.error === 'no-loopback-ports');
  ok('status 里能看到最近一次错误', link.status().lastError === 'no-loopback-ports');

  const w2 = fakeWorld({ petBase: 'http://127.0.0.1:1' });   // 谁都不答
  const link2 = createPetLink({ conf: linxinConf(), fetchImpl: w2.fetchImpl, netstat: w2.netstat, now: w2.now, log: () => {} });
  const r2 = await link2.state();
  ok('扫完都没人答 → pet-not-found', r2.ok === false && r2.error === 'pet-not-found');
  ok('报上扫了几个端口', r2.scanned >= 3);

  const dead = createPetLink({
    conf: linxinConf(), netstat: async () => NETSTAT, now: () => 0, log: () => {},
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
  });
  const r3 = await dead.state();
  ok('fetch 抛异常也不炸', r3.ok === false);

  const off = createPetLink({ conf: petLinkConf({ petLink: { enabled: false } }), fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }), netstat: async () => NETSTAT, now: () => 0 });
  const r4 = await off.state();
  ok('关掉之后直接 disabled', r4.ok === false && r4.error === 'disabled');
  ok('关掉之后不去碰网络', off.status().base === null);
}

console.log('\n# 6. 叫她出来 / 收回去');
{
  const w = fakeWorld();
  const link = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, log: () => {} });
  const shown = await link.show();
  ok('show 成功', shown.ok === true && shown.visible === true);
  const req = w.calls.filter((c) => c.url.endsWith('/api/pet/set-visible')).pop();
  ok('走的是 set-visible 且 method=POST', req && req.method === 'POST');
  ok('请求体是 {visible:true}', JSON.parse(req.body).visible === true);

  const hidden = await link.hide();
  ok('hide 成功', hidden.ok === true && hidden.visible === false);
  const req2 = w.calls.filter((c) => c.url.endsWith('/api/pet/set-visible')).pop();
  ok('请求体是 {visible:false}', JSON.parse(req2.body).visible === false);

  // 快照必须跟着显隐走：以前只有 state() 才刷新，health 一直报出门前的 false，
  // 她读到「我没在桌面上」，就成了「嘴上说接入了、屏幕上什么都没有」。
  const snap = link.status().snap;
  ok('hide 之后快照就是不可见（不用等下一次 state()）', snap && snap.visible === false);
  await link.show(true);
  ok('show 之后快照立刻变可见', link.status().snap.visible === true);
}

console.log('\n# 7. 切动作：只有声明过的模式才认');
{
  const w = fakeWorld();
  const link = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, log: () => {} });
  const play = await link.mode('play');
  ok('已声明的 play 能进', play.ok === true && play.mode === 'play');
  const req = w.calls.filter((c) => c.url.endsWith('/api/pet/gameplay/mode')).pop();
  ok('请求体是 {mode:"play"}', JSON.parse(req.body).mode === 'play');

  const bad = await link.mode('moonwalk');
  ok('没声明的模式 → ok:false', bad.ok === false);
  ok('理由原样是桌宠说的 unknown-mode（不粉饰成成功）', bad.error === 'unknown-mode');
  ok('HTTP 200 + {ok:false} 也算失败（实测桌宠就这么答的）', bad.status === 200);

  // 有的端点另一种失败写法：真 4xx。两条路都得收口成同一个 ok:false。
  const four = createPetLink({
    conf: linxinConf(), now: w.now, netstat: w.netstat, log: () => {},
    fetchImpl: async (url, init) => (url.endsWith('/api/pet/gameplay/mode')
      ? { ok: false, status: 409, text: async () => '{"error":"locked"}' }
      : w.fetchImpl(url, init))
  });
  const conflict = await four.mode('play');
  ok('HTTP 409 也是 ok:false', conflict.ok === false && conflict.status === 409);
  ok('4xx 的理由也原样带回', conflict.error === 'locked');

  const out = await link.mode(null);
  ok('mode(null) 就是退出来', out.ok === true && out.mode === null);
}

console.log('\n# 8. 摆位置：只认数字，别把宠物挪到 0');
{
  const w = fakeWorld();
  const link = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, log: () => {} });
  const r = await link.place({ right: 900, bottom: '120' });
  ok('数字和数字字符串都收', r.ok === true && r.display.right === 900 && r.display.bottom === 120);
  const req = w.calls.filter((c) => c.url.endsWith('/api/pet/set-config')).pop();
  const body = JSON.parse(req.body);
  ok('没给的字段不会凭空写进去', Object.keys(body).sort().join(',') === 'bottom,right');

  const empty = await link.place({});
  ok('什么都不给 → empty-place（不发请求）', empty.ok === false && empty.error === 'empty-place');
  const junk = await link.place({ right: 'abc', bottom: null });
  ok('全是垃圾也当空处理', junk.ok === false && junk.error === 'empty-place');
}

console.log('\n# 9. 摸她 / 喂她');
{
  const w = fakeWorld();
  const link = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, log: () => {} });
  const r = await link.interact('pet');
  ok('摸得到', r.ok === true);
  const bad = await link.interact('kick');
  ok('不认识的动作直接拒，不发请求', bad.ok === false && bad.error === 'invalid-kind');
}

console.log('\n# 10. 自愈：进程重启 / 端口换了');
{
  const w = fakeWorld();
  const link = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, log: () => {} });
  await link.state();
  ok('先用着这个端口', link.status().base === 'http://127.0.0.1:57635');

  // 桌宠重启：老端口 502，新端口在 61234 上
  const w2 = fakeWorld({ petBase: 'http://127.0.0.1:61234' });
  const netstat2 = async () => NETSTAT + '\n  TCP    127.0.0.1:61234        0.0.0.0:0              LISTENING       22000\n';
  const link2 = createPetLink({
    conf: linxinConf(), now: w2.now, netstat: netstat2, log: () => {},
    fetchImpl: async (url, init) => {
      if (url.includes(':57635')) return { ok: false, status: 502, text: async () => '{"error":"down"}' };
      return w2.fetchImpl(url, init);
    }
  });
  const first = await link2.state();
  ok('第一次挑到的是哪个端口不重要，能答就算', first.ok === true);
  const after = await link2.state();
  ok('同一个连接继续问还是能答', after.ok === true);
}

console.log('\n# 11. 做一下：随机挑一个、按住、自己收手');
{
  // pickAct 是纯函数，先把「挑」这件事钉死
  ok('等权池子能挑出池内的名字', ['eat', 'boba'].includes(pickAct(['eat', 'boba'])));
  ok('池子里的东西永远不会跑到池外', ['eat', 'boba'].includes(pickAct(['eat', 'boba'], () => 0.999)));
  ok('空池 → null（这次不做，别乱挑）', pickAct([]) === null);
  ok('垃圾条目被丢掉', pickAct([null, '', { mode: '' }, 42]) === null);
  ok('带权重的挑得动', pickAct([{ mode: 'eat', weight: 1 }, { mode: 'boba', weight: 1 }]) !== null);
  ok('权重 0/负数会兜成 1，不会被饿死', pickAct([{ mode: 'eat', weight: 0 }]) === 'eat');
  ok('rand=0 落在第一个', pickAct(['a', 'b', 'c'], () => 0) === 'a');
  ok('rand 逼近 1 落在最后一个', pickAct(['a', 'b', 'c'], () => 0.999) === 'c');

  const w = fakeWorld();
  const link = createPetLink({ conf: petLinkConf({}), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now });
  const t0 = w.calls.length;
  const r = await link.act('eat', 60);
  ok('act 进去了', r.ok === true && r.mode === 'eat');
  ok('act 报了要按住多久', r.holdMs === 60);
  const entered = w.calls.slice(t0).filter((c) => c.url.endsWith('/gameplay/mode'));
  ok('真的发了 mode=eat', entered.length === 1 && JSON.parse(entered[0].body).mode === 'eat');
  ok('status 里看得见正在演', link.status().acting?.mode === 'eat');

  await new Promise((res) => setTimeout(res, 160));
  const after = w.calls.filter((c) => c.url.endsWith('/gameplay/mode'));
  ok('按住时间到了会自己退出来', after.some((c) => JSON.parse(c.body).mode === null));
  ok('收手之后 status 不再说正在演', link.status().acting === null);

  // 新的一段会顶掉上一段的收手闹钟，不能两段叠着演
  const w2 = fakeWorld();
  const link2 = createPetLink({ conf: petLinkConf({}), fetchImpl: w2.fetchImpl, netstat: w2.netstat, now: w2.now });
  await link2.act('eat', 500);
  await link2.act('wave', 60);
  await new Promise((res) => setTimeout(res, 700));
  const seq = w2.calls.filter((c) => c.url.endsWith('/gameplay/mode')).map((c) => JSON.parse(c.body).mode);
  ok('连续两段 act 不会互相打断成两截', seq.join(',') === 'eat,wave,');
  ok('点名的模式不存在就如实失败', (await link2.act('moonwalk', 30)).ok === false);
  ok('失败时不留「正在演」的假状态', link2.status().acting === null);
}

console.log('\n# 12. 服务侧接线（源码断言）');
{
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('import 了 pet-link', /import \{[^}]*createPetLink[^}]*\} from '\.\/pet-link\.mjs'/.test(serve));
  ok('建了一个 petLink 实例', /const petLink = createPetLink\(/.test(serve));
  ok('POST /api/pet 收 show/hide/mode/place/interact/rediscover',
    ['show', 'hide', 'mode', 'place', 'interact', 'rediscover'].every((a) => new RegExp(`action === '${a}'`).test(serve)));
  ok('收了 act（做一个随机动作）', /action === 'act'/.test(serve));
  ok('收了 stop（提前收手）', /action === 'stop'/.test(serve));
  ok('池子名写错不偷偷换动作', /empty-pool/.test(serve));
  ok('动作池从配置读', /petLink\?\.act\?\.pools/.test(serve));
  ok('不认识的动作原样拒', /unknown-action/.test(serve));
  ok('health 里看得见桌宠那条线', /pet: petLink\.status\(\)/.test(serve));
  ok('配置从 model-v9.json 读', /petLinkConf\(modelV9\)/.test(serve));

  // 载体切换：她出门 / 回来
  ok('有 /api/carrier 这个口子', /'\/api\/carrier'/.test(serve));
  ok('只认 room / desk 两个地方', /CARRIER_SPOTS = new Set\(\['room', 'desk'\]\)/.test(serve));
  ok('出门时把桌宠叫到桌面上', /petLink\.show\(true\)/.test(serve));
  ok('回屋时把桌面那只收起来（别在屏幕上杵着）', /petLink\.hide\(\)/.test(serve));
  ok('收不收起有开关（桌宠常驻的话也能让它一直站着）', /hideOnReturn !== false/.test(serve));
  ok('切载体广播给房间（页面才能暗下去）', /broadcast\('carrier'/.test(serve));
  ok('health 里看得见她在哪具身体里', /carrier: carrierView\(\)/.test(serve));
  ok('model-v9.json 里真有几个动作池', Boolean(model.petLink?.act?.pools?.all?.length));
  ok('全量池覆盖了 24 条声明过的模式', model.petLink.act.pools.all.length >= 20);
}

console.log('\n# 13. 出门 / 回来的过场（页面侧）');
{
  const page = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
  ok('出门播 leave 那段', /playCarrierClip\('leave'/.test(page));
  ok('回来播 come_back 那段（会按 settle 换成躺下那版）',
    /playCarrierClip\(sleepBack \? 'come_back_sleep' : 'come_back'/.test(page));
  ok('回来时先把灯打亮再走进来', /setGone\(false\);\s*\n\s*playCarrierClip\(sleepBack/.test(page));
  ok('回来落点跟着 settle：睡 -> sleep，发呆 -> idle',
    /engine\.setState\(!engine\.linked \|\| sleepBack \? 'sleep' : 'idle'\)/.test(page));
  ok('回来收尾无条件落位（断链了也要躺下，不许停在过场末帧）',
    /回屋必须落位，哪怕意识链路断着/.test(page));
  ok('刷新不漏掉「回来就睡」这件事（carrier 事件带 settle）',
    /applyCarrier\(d\?\.at \|\| 'room', d\?\.settle \|\| 'idle'\)/.test(page));
  ok('素材缺文件时有超时刹车（不能把小屋锁死）', /abortSequence\(\)/.test(page));
  ok('超时按片段时长算，不是拍脑袋一个数', /durMs \+ 3000|durMs \+ 3_000/.test(page));
  // 2026-11-19：以前是「先摆回床边再出门」，房间还亮着，那一下看起来就是闪现。
  // 现在必须先照原路走回床边（goTo idle，带 after 回调），走完再播 leave。
  ok('出门前人在别处就先走回床边（不是硬切）',
    /engine\.goTo\('idle', null, leave\)/.test(page));
  ok('走不回去才退化成硬切（素材缺失时不卡死）',
    /if \(!walked\) \{ engine\.setState\('idle'\); leave\(\); \}/.test(page));
  // 过场片段播完必须停表：以前 leave 会被当成当前片一轮轮重播（实测 loops 3327）。
  ok('出门过场播完停表（不重播 leave）', /setGone\(true\);[\s\S]{0,220}engine\?\.park\?\.\(\)/.test(page));
  ok('同步轮询不会把走到一半的过场掐掉重来', /let carrierTarget = null;/.test(page));
  // 2026-11-19：`if (carrierTarget === at) return;` 只记目标、不看画面，于是
  // 「出门半路被叫回来」会留下走了半个的 leave 回调，把灯压暗后再也没人开得回来。
  ok('「目标一致」必须连画面状态一起看', /if \(carrierTarget === at && isOut === isGone\) return;/.test(page));
  ok('过场播完之前先确认没被叫回来（否则黑灯再也开不回来）',
    /if \(carrierTarget !== 'desk'\) return;/.test(page)
    && /if \(carrierTarget !== 'room'\) return;/.test(page));
  ok('过场标记有 TTL 兜底（回调没跑到也能自己松手）', /CARRIER_INFLIGHT_TTL/.test(page));
  // 窗口只是被「盖住」时浏览器不发 visibilitychange：动一下鼠标就得补一拍。
  ok('被别的窗口盖住时，动鼠标就补一次载体同步', /pointermove', nudge/.test(page));
  const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  ok('她出门时处境里写着「不在房间里」',
    /carrier: carrierView\(\)/.test(serveSrc)
    && /你已经从房间里出去了/.test(fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8')));
  ok('add-clip 能把新素材量时长挂进片段表', fs.existsSync(path.join(ROOT, 'add-clip.mjs')));

  // 眼睛常开：出门才看，回屋就收
  ok('出门/回屋会开关眼睛', /syncEyeWatch\(\)/.test(serveSrc));
  ok('只在桌面上看（房间里看不到他的屏幕，不许替她看）', /carrier\.at === 'desk'/.test(serveSrc));
  ok('刚出门先看一眼，不用等第一个周期', /eye\.look\(\)\.catch/.test(serveSrc));
  ok('配置里能关、能调间隔', model.eye.whileOut !== undefined && Number(model.eye.everyMs) >= 30000);
  ok('回屋时把定时器清掉（不留一个后台抓屏的钟）', /clearInterval\(eyeTimer\)/.test(serveSrc));
}

console.log('\n# 14. 大只那只（dsh-pet@0.3.8 · /dsh-pet-7340）');
{
  // 2026-11-19 用户拍板：只留桌面上看得见的那只「蓝毛小女仆」，网页里那只撤掉。
  // 它的接口跟老的那代完全不是一套：position 吃 0~1 的中心点比例、anim 吃中文动作名、
  // 显隐是四档 display。这一节把这些约定钉住。
  const DESK_BASE = 'http://127.0.0.1:57635';
  const DESK_STATE = { counter: 1, sections: { balance: { data: {} }, workStatus: { data: { state: null, task: null } } } };
  const ANIMS = ['螃蟹走路', '点击回应-元气挥手', '原地漂浮踏步', '原地左转奔跑'];

  const deskWorld = () => {
    const calls = [];
    let lastPos = null;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ?? null });
      const respond = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) });
      if (!url.startsWith(DESK_BASE)) return { ok: false, status: 404, text: async () => 'nope' };
      const p = url.slice(DESK_BASE.length);
      if (p.startsWith('/dsh-pet-7340/state')) return respond(DESK_STATE);
      if (p.startsWith('/dsh-pet-7340/anim')) {
        const name = JSON.parse(init.body).name;
        return ANIMS.includes(name) ? respond({ ok: true, playbackId: 'pb-1' }) : respond({ ok: false, reason: 'unknown-animation' });
      }
      if (p.startsWith('/dsh-pet-7340/position')) {
        const body = JSON.parse(init.body);
        lastPos = { x: body.x, y: body.y };   // line 走完她就在这儿（/pose 会照着报）
        return respond({ ok: true, ...body });
      }
      // 客户端每帧上报的真身位置（`customPos` 在 line 中途还是旧值，所以走 pose）。
      if (p.startsWith('/dsh-pet-7340/pose')) {
        return respond({ ok: true, petId: 'main', x: lastPos?.x ?? 0.5, y: lastPos?.y ?? 0.23, facing: 'left' });
      }
      if (p.startsWith('/dsh-pet-7340/pet-display')) return respond({ ok: true });
      // 老那代也还活着：两代同端口时应该优先选 7340。
      if (p === '/api/pet/state') return respond(PET_STATE);
      return respond({ error: 'not-found' }, 404);
    };
    let t = 2_000_000;
    return { calls, fetchImpl, netstat: async () => NETSTAT, now: () => t, advance: (ms) => { t += ms; } };
  };

  const w = deskWorld();
  const conf = petLinkConf(model);
  const link = createPetLink({
    conf: { ...conf, backend: 'auto' }, fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, sleep: async () => {}
  });

  const st = await link.state();
  ok('同一端口上两代都在时，优先认大只那只', st.ok === true && st.dialect === 'desk7340');
  ok('认出来的是「蓝毛小女仆」', st.displayName === '蓝毛小女仆');
  ok('探测走的是 /dsh-pet-7340/state', w.calls.some((c) => c.url.endsWith('/dsh-pet-7340/state')));
  ok('配置里 backend 写死 desk7340', petLinkConf(model).backend === 'desk7340');

  // 显隐：四档 display 里的 both / none
  await link.show(true);
  const shown = w.calls.filter((c) => c.url.includes('/dsh-pet-7340/pet-display')).pop();
  ok('show 走 pet-display，display=both',
    shown && JSON.parse(shown.body).display === 'both' && JSON.parse(shown.body).id === 'main');
  await link.hide();
  const hidden = w.calls.filter((c) => c.url.includes('/dsh-pet-7340/pet-display')).pop();
  ok('hide 走 pet-display，display=none', JSON.parse(hidden.body).display === 'none');
  ok('快照跟着显隐走（health 不会一直说「我不在桌面上」）', link.status().snap.visible === false);

  // 动作：英文模式名 → 中文动画名（表在 model-v9.json 的 petLink.actMap 里）
  const wave = await link.act('wave', 900);
  ok('act(wave) 成功', wave.ok === true);
  const animCall = w.calls.filter((c) => c.url.includes('/dsh-pet-7340/anim')).pop();
  ok('英文名 wave 被翻成「点击回应-元气挥手」', JSON.parse(animCall.body).name === '点击回应-元气挥手');
  ok('请求带上 pet 与 surface（两个都是必填）',
    animCall.url.includes('pet=main') && animCall.url.includes('surface=any'));
  const bad = await link.act('moonwalk', 900);
  ok('没有这个动作就如实失败', bad.ok === false);
  ok('失败理由是它自己说的 unknown-animation（不粉饰）', bad.error === 'unknown-animation');

  // 走路：一次 line 到底 + 一个跑动动画（2026-11-20 二次返工）
  // 用户原话：「跑步后半段全是平移」「跑到一半卡一下」。
  // 旧写法每 260px 分一段、段间站 500ms 收步，动画只起一次 —— 10 秒后动画回待机，
  // 剩下的路是纯位置插值（平移）；段间那 500ms 就是「卡一下」。
  const lineBodies = () => w.calls
    .filter((c) => c.url.includes('/dsh-pet-7340/position'))
    .map((c) => JSON.parse(c.body));

  const w1 = await link.walk({ direction: 'left', steps: 2 });
  ok('走两步成功', w1.ok === true && w1.steps === 2);
  const afterWalk = lineBodies();
  const posBody = afterWalk[afterWalk.length - 1];
  const walkConf = petLinkConf(model).walk;
  ok('走的是 line 模式（不是瞬移）', posBody.mode === 'line');
  ok('往左 = x 变小', posBody.x < 0.9 - 0.01, 'x=' + posBody.x);
  ok('开跑前先把位置钉住（instant），别让插件自己的 move 抢位移',
    afterWalk.some((b) => b.mode === 'instant')
    && afterWalk.findIndex((b) => b.mode === 'line') > afterWalk.findIndex((b) => b.mode === 'instant'));
  ok('位移按小段接力（一次长 line 会被客户端的动画切换掐掉）',
    afterWalk.filter((b) => b.mode === 'line').length >= 1);
  ok('每小段都很短（≤ segMs+60ms），被掐掉也只丢一小段',
    afterWalk.filter((b) => b.mode === 'line').every((b) => Number(b.duration) <= walkConf.segMs + 60),
    'durations=' + afterWalk.filter((b) => b.mode === 'line').map((b) => b.duration).join(','));
  const wantPx = walkConf.stepPx * 2;
  ok(`她动了 ${wantPx}px（stepPx × 步数）`, w1.movedPx === wantPx, 'movedPx=' + w1.movedPx);
  ok('走的时候叠的是跑动动画（不是原地踏步）', w1.mode === '原地左转奔跑' && w1.modeError === null);
  ok('回执里写明这一段跑多快', w1.speedPxPerSec > 0);
  ok('一段就走完的路不会多走一轮', w1.cycles === 1, 'cycles=' + w1.cycles);
  ok('走完就停，不谎报「到屏幕边了 / 卡住了」', w1.stoppedBy === null, 'stoppedBy=' + w1.stoppedBy);

  const w2 = await link.walk({ direction: 'left', steps: 1 });
  const pos2 = lineBodies().pop();
  ok('第二次从上次的落点继续走（不跳回原点）', pos2.x < posBody.x - 0.005, 'x2=' + pos2.x);
  const w3 = await link.walk({ direction: 'right', steps: 3 });
  const pos3 = lineBodies().pop();
  ok('往右 = x 变大', pos3.x > pos2.x, 'x3=' + pos3.x);

  // 「一直走到最左边」= 一次 toEdge 到底（一屏的距离一次跑完）
  const beforeEdge = lineBodies().length;
  const wEdge = await link.walk({ direction: 'left', toEdge: true });
  const edgeBodies = lineBodies().slice(beforeEdge).filter((b) => b.mode === 'line');
  ok('toEdge 一次跑到底', wEdge.ok === true && wEdge.atEdge === true, 'stoppedBy=' + wEdge.stoppedBy);
  ok('到边落点贴着边界（中心点 0.06）', Math.abs(edgeBodies.pop().x - 0.06) < 1e-6);
  ok('整段路的目标是单调往前推的（没有来回跳）',
    edgeBodies.every((b, i) => i === 0 || b.x <= edgeBodies[i - 1].x + 1e-9));
  ok('整段路的小段总时长压在一个动画窗口里（不超过 travelCapMs）',
    edgeBodies.reduce((a, b) => a + Number(b.duration), 0) <= walkConf.travelCapMs + walkConf.segMs);
  ok('三次都报得出走了多少像素', [w1, w2, w3].every((x) => x.ok && x.movedPx > 0));

  // 落点模式（2026-11-21）：不只是「往左走两步」，还要能「站到那块地方」。
  // 「赖在他图标上」「躲到屏边」都是先有一个落点再坐下的 —— 只给方向走不准。
  const beforeTo = lineBodies().length;
  const wTo = await link.walk({ toX: 0.34 });
  const toBodies = lineBodies().slice(beforeTo).filter((b) => b.mode === 'line');
  ok('给了落点就能走到落点（往哪边走由落点自己判）',
    wTo.ok === true && wTo.arrived === true && wTo.direction === 'right',
    'arrived=' + wTo.arrived + ' dir=' + wTo.direction);
  ok('落点模式回执里带着目标值（上层才好判断「到没到那块地方」）',
    Math.abs(wTo.toX - 0.34) < 1e-9, 'toX=' + wTo.toX);
  ok('落点模式也是一小段一段推进，不是一帧瞬移',
    toBodies.length >= 1 && toBodies.every((b) => b.mode === 'line'));
  ok('最后一段真的落在目标上（±30px）',
    Math.abs(toBodies[toBodies.length - 1].x - 0.34) * walkConf.ratioPx <= 30,
    'last=' + toBodies[toBodies.length - 1].x);
  const beforeSame = lineBodies().length;
  const wSame = await link.walk({ toX: 0.34 });
  ok('已经站在落点上就一步不走，也不谎报走了多少',
    wSame.arrived === true && wSame.movedPx === 0 && lineBodies().length === beforeSame);
  ok('站在落点上但不在屏幕边时，不把 atEdge 说成 true', wSame.atEdge === false);
  const wClamp = await link.walk({ toX: 0.01 });
  ok('落点超出边界时夹到边上（不让她半个身子出屏）',
    Math.abs(wClamp.toX - walkConf.edgeX) < 1e-9, 'toX=' + wClamp.toX);
  ok('落点模式仍然报得出她最终在哪一角', typeof wClamp.where === 'string' && wClamp.where.length > 0);
  ok('没有方向也没有落点时如实拒绝，不默认往右走',
    (await link.walk({})).error === 'bad-direction');

  // 摆位：默认滑过去（line + duration），不再一帧到位
  const placed = await link.place({ right: 200, bottom: 400, size: 462 });
  ok('place 默认就能成功', placed.ok === true);
  const placeBody = JSON.parse(w.calls.filter((c) => c.url.includes('/dsh-pet-7340/position')).pop().body);
  ok('place 默认不是瞬移（line + duration）', placeBody.mode === 'line' && Number(placeBody.duration) > 0);
  ok('回执里写清了这次是滑过去的', placed.mode === 'line' && placed.durationMs > 0);
  const placedFast = await link.place({ right: 200, bottom: 400, size: 462, mode: 'instant' });
  const fastBody = JSON.parse(w.calls.filter((c) => c.url.includes('/dsh-pet-7340/position')).pop().body);
  ok('显式要 instant 时才一帧到位，且不带 duration',
    placedFast.ok === true && fastBody.mode === 'instant' && fastBody.duration === undefined);
  ok('比例被夹在 0~1 之间', placeBody.x > 0 && placeBody.x < 1 && placeBody.y > 0 && placeBody.y < 1);
}

console.log('\n# 15. 「出门」和「回来」抢同一间屋（2026-11-19 房间卡暗 38 秒的回归）');
{
  // 这一段有真实竞态，源码级断言容易自欺：把页面里的载体那段原样切出来，
  // 配一个假 DOM / 假引擎在 node 里真跑一遍。素材里的过场回调由用例自己决定
  // 什么时候触发 —— 竞态就藏在「谁先跑」里。
  const page = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
  const a = page.indexOf('let carrierTarget = null;');
  const b = page.indexOf('function syncCarrier()');
  const stop = page.indexOf('\n/**', b);
  ok('切得出载体那段源码（页面结构改了这里要同步改）', a > 0 && b > a && stop > b);

  const SRC = page.slice(a, stop);
  const tick = () => new Promise((r) => setTimeout(r, 0));

  const build = ({ gone = false, reply = { at: 'room', settle: 'idle' } } = {}) => {
    const st = { gone, clips: [], now: 1_700_000_000_000, reply, deferred: [] };
    const engine = {
      busy: false, parked: false, state: 'idle', linked: true,
      setState(n) { this.state = n; this.parked = false; this.busy = false; },
      park() { this.parked = true; },
      goTo(t, v, after) { this.state = t; after?.(); return true; },
      abortSequence() { this.busy = false; }
    };
    const factory = new Function(
      'document', 'model', 'engine', 'setGone', 'playCarrierClip', 'fetch', 'Date',
      'let lastCarrierAt = 0;\n' + SRC +
      '\nreturn { applyCarrier, syncCarrier, peek: () => ({ target: carrierTarget, inflight: carrierInflight }) };'
    );
    const api = factory(
      { body: { classList: {
        contains: (c) => (c === 'gone' ? st.gone : false),
        toggle: (c, on) => { if (c === 'gone') st.gone = !!on; },
        add: () => { st.gone = true; },
        remove: () => { st.gone = false; }
      } } },
      { clips: {} },
      engine,
      (on) => { st.gone = !!on; },
      (name, after) => { st.clips.push(name); st.deferred.push(after); return true; },
      async () => ({ json: async () => st.reply }),
      { now: () => st.now }
    );
    /** 播完一段过场（真实环境里由引擎的片尾回调触发）。 */
    const pop = () => st.deferred.shift()?.();
    return { st, engine, api, pop };
  };

  // ⓪ 页面刚打开：画面已经跟服务端一致，就只记目标，别补一段过场
  // （刷新不是她走了一段路；硬放 come_back 会让她在床上滑一下）
  const h0 = build({ gone: false });
  h0.api.applyCarrier('room', 'idle');
  ok('刷新时她本来就在屋里：不补一段走进来', h0.st.clips.length === 0 && h0.st.gone === false);
  const h0b = build({ gone: true });
  h0b.api.applyCarrier('desk', 'idle');
  ok('刷新时她本来就在外面：不补出门过场', h0b.st.clips.length === 0 && h0b.st.gone === true);

  // ① 她还没走出去，就被叫回来了
  const h = build({ gone: false });
  h.api.applyCarrier('desk', 'idle');
  ok('出门先播 leave，这一步房间还亮着', h.st.clips[0] === 'leave' && h.st.gone === false);
  h.api.applyCarrier('room', 'idle');          // 服务端抢在前面改回 room
  h.pop();                                     // 走在半路的 leave 这时才播完
  ok('过场里被叫回来：灯不会被压暗（旧版这里压暗后就永远开不回来）', h.st.gone === false);
  h.pop();                                     // come_back 播完
  ok('回来后照样落位到发呆', h.engine.state === 'idle');
  ok('过场标记收干净了（挂着的话这个方向以后都不再纠正）', h.api.peek().inflight === null);

  // ② 旧版留下的烂摊子：目标已经是「屋里」，画面却还暗着
  const h2 = build({ gone: false });
  h2.api.applyCarrier('room', 'idle');
  h2.pop();                                    // 回屋过场播完，稳态
  h2.st.gone = true;                           // 模拟那次竞态压暗后没人打开
  h2.api.applyCarrier('room', 'idle');         // 下一次 5 秒同步
  ok('「目标是屋里但画面还暗着」这一次就要纠正（旧版在这一行 return，永远暗着）',
    h2.st.gone === false);

  // ③ 过场回调根本没跑到（素材坏 / 引擎被别的链占着）：TTL 到点自己松手
  const h3 = build({ gone: false });
  h3.api.applyCarrier('desk', 'idle');
  ok('出门过场挂着时标记在位', h3.api.peek().inflight === 'desk');
  h3.st.now += 25_000;                         // 超过 20 秒 TTL
  h3.api.syncCarrier();
  await tick(); await tick();
  ok('过场标记超时被清掉，房间按服务端重新落位',
    h3.st.clips.includes('come_back') && h3.api.peek().inflight !== 'desk');
}

console.log('\n# 16. 待机静止：占用锁 / 中立待机 / 碎碎念读取（dsh-pet@0.3.8）');
{
  // 2026-11-19 用户定案：「待机的时候动作太多了，直接不动吧，当接入的时候能控制再动」。
  // 0.3.8 自带一把占用锁：锁在 → 随机链停 + 当前帧 pause；带 lock=<id> 的点播照样能播。
  // 这一节钉的就是「锁怎么拿、点播怎么带、丢了怎么自己捡回来」。
  const BASE = 'http://127.0.0.1:57635';
  const lockWorld = (opts = {}) => {
    const calls = [];
    let held = opts.lockedBy || '';          // '' = 没锁；别的字符串 = 被别人拿着
    let t = 2_000_000;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ?? null });
      const respond = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) });
      if (!url.startsWith(BASE)) return { ok: false, status: 404, text: async () => 'nope' };
      const u = new URL(url);
      const p = u.pathname;
      const body = init.body ? JSON.parse(init.body) : {};
      if (p === '/dsh-pet-7340/state') {
        return respond({
          counter: 1,
          sections: { balance: { data: {} }, workStatus: { data: {} } },
          pets: { main: { say: { counter: 4242, data: { text: '尾巴都睡麻了……' } }, lock: held ? { locked: true, lockId: held, expiresAt: t + 3_600_000 } : { locked: false } } }
        });
      }
      if (p === '/dsh-pet-7340/lock/release') {
        if (body.lockId && body.lockId === held) { held = ''; return respond({ ok: true }); }
        return respond({ ok: false, reason: 'lock-lost' });
      }
      if (p === '/dsh-pet-7340/lock') {
        if (body.lockId) {                    // 续期
          if (body.lockId === held) return respond({ ok: true, lockId: held, petId: 'main', expiresAt: t + 3_600_000 });
          return respond({ ok: false, reason: 'lock-lost', cause: 'released' });
        }
        if (held) return respond({ ok: false, reason: 'locked', expiresAt: t + 60_000 });
        held = opts.newId || 'lock-from-server';
        return respond({ ok: true, lockId: held, petId: 'main', expiresAt: t + 3_600_000 });
      }
      // 点播：锁在的时候必须带同一个 lockId，否则它自己会拒（这正是「接入才动」的机制）
      if (p === '/dsh-pet-7340/anim' || p === '/dsh-pet-7340/position') {
        if (held && u.searchParams.get('lock') !== held) return respond({ ok: false, reason: 'locked' });
        return respond({ ok: true, playbackId: 'pb' });
      }
      if (p === '/dsh-pet-7340/pet-display') return respond({ ok: true });
      if (p === '/api/pet/state') return respond(PET_STATE);
      return respond({ error: 'not-found' }, 404);
    };
    return { calls, fetchImpl, netstat: async () => NETSTAT, now: () => t, held: () => held, drop: () => { held = ''; } };
  };

  const conf = petLinkConf(model);
  const w = lockWorld();
  const link = createPetLink({ conf: { ...conf, backend: 'desk7340' }, fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, sleep: async () => {} });

  const got = await link.ensureLock();
  ok('拿锁成功，回的是服务端给的 lockId', got.ok === true && got.lockId === 'lock-from-server');
  ok('status 里看得见「锁在手上」（serve 靠它决定要不要重拿）', link.status().lock?.held === true);
  ok('拿锁走的是 /dsh-pet-7340/lock，且带 ttl', w.calls.some((c) => c.url.includes('/lock?') && JSON.parse(c.body).ttl === 3600));

  const wave = await link.mode('wave');
  const animCall = w.calls.filter((c) => c.url.includes('/dsh-pet-7340/anim')).pop();
  ok('拿着锁时点播照样能播（这就是「接入时才动」）', wave.ok === true);
  ok('点播请求带上了 lock=<id>', new URL(animCall.url).searchParams.get('lock') === 'lock-from-server');

  // 他直接用鼠标点一下桌宠 → 客户端 force 放锁（「换我来玩」）
  w.drop();
  const back = await link.ensureLock();
  ok('锁被放掉后能自己捡回来（lock-lost → 重新新建一把）', back.ok === true && back.reacquired === true);

  // 别人正拿着：别硬抢，如实报 locked
  const w2 = lockWorld({ lockedBy: 'other-guy' });
  const link2 = createPetLink({ conf: { ...conf, backend: 'desk7340' }, fetchImpl: w2.fetchImpl, netstat: w2.netstat, now: w2.now, sleep: async () => {} });
  const denied = await link2.ensureLock();
  ok('别人拿着锁时如实说 locked（不硬抢）', denied.ok === false && denied.error === 'locked');
  ok('没拿到锁时 status 里 held 是 false', link2.status().lock?.held === false);

  // 中立待机：锁在时客户端不会自己回待机，一段动作播完会停在最后一帧
  const resting = await link.stopAct();
  const restCall = w.calls.filter((c) => c.url.includes('/dsh-pet-7340/anim')).pop();
  ok('收手 = 播中立待机姿势（不然会停在半举的手上）', resting.ok === true && JSON.parse(restCall.body).name === '待机呼吸休闲');
  ok('中立姿势是配置里那条，不写死在代码里', PET_LINK_DEFAULTS.idle.anim === '待机呼吸休闲' && petLinkConf(model).idle.anim === '待机呼吸休闲');

  // 碎碎念：读 pets.<id>.say，房间不用自己调模型
  const said = await link.say();
  ok('读得到她最近一句碎碎念', said?.text === '尾巴都睡麻了……' && said.counter === 4242);

  ok('放锁能主动交出去', (await link.releaseLock()).ok === true && link.status().lock?.held === false);
}

console.log('\n# 17. 气泡：她开口说那句话（broadcast）/ 手动碎碎念');
{
  // 2026-11-19 用户定案：「不在这里加框，是在桌宠上面添加聊天框，直接用它原有碎碎念的框」，
  // 而且「只显示他的回复（她回的那句），不显示我发给他的」。所以这条链路是：
  // chat-digest 里 role=assistant → petLink.bubble(原话) → 0.3.8 的 /broadcast → 头顶气泡。
  // 这一节钉：参数怎么拼、时长怎么夹、失败怎么如实报、开关关掉是不是真的不发请求。
  const WBASE = 'http://127.0.0.1:57635';
  const bubbleWorld = (opts = {}) => {
    const calls = [];
    let held = 'lk-bubble';
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ?? null });
      const respond = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) });
      if (!url.startsWith(WBASE)) return { ok: false, status: 404, text: async () => 'nope' };
      const u = new URL(url);
      const p = u.pathname;
      const body = init.body ? JSON.parse(init.body) : {};
      if (p === '/dsh-pet-7340/state') {
        return respond({
          counter: 1,
          sections: { balance: { data: {} }, workStatus: { data: {} } },
          pets: { main: { lock: { locked: true, lockId: held, expiresAt: 9e12 } } }
        });
      }
      if (p === '/dsh-pet-7340/lock') {
        if (body.lockId) return respond({ ok: true, lockId: held, petId: 'main', expiresAt: 9e12 });
        return respond({ ok: true, lockId: held, petId: 'main', expiresAt: 9e12 });
      }
      if (p === '/dsh-pet-7340/broadcast') {
        // 和真插件一样：锁在的时候必须带同一个 lockId，否则拒。
        if (u.searchParams.get('lock') !== held) return respond({ ok: false, reason: 'locked' });
        if (opts.reject) return respond({ ok: false, reason: 'bad-request', message: 'text 为空' });
        return respond({ ok: true });
      }
      if (p === '/dsh-pet-7340/whisper') {
        if (opts.whisperFail) return respond({ ok: false, reason: 'model-down' });
        return respond({ ok: true, text: '趴一会儿……就一小会儿……' });
      }
      if (p === '/api/pet/state') return respond(PET_STATE);
      return respond({ error: 'not-found' }, 404);
    };
    return { calls, fetchImpl, netstat: async () => NETSTAT, now: () => 2_000_000 };
  };

  const conf = petLinkConf(model);
  const w = bubbleWorld();
  const link = createPetLink({ conf: { ...conf, backend: 'desk7340' }, fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, sleep: async () => {} });
  await link.ensureLock();

  const one = await link.bubble('刚给你留了半块蛋糕');
  const call = w.calls.filter((c) => c.url.includes('/broadcast')).pop();
  ok('气泡发出去了', one.ok === true && one.text === '刚给你留了半块蛋糕');
  ok('走的是 /broadcast（原话直出，不经过模型）', Boolean(call) && call.method === 'POST');
  ok('带 pet + surface（0.3.8 这两个必填）',
    /[?&]pet=main(&|$)/.test(new URL(call.url).search) && new URL(call.url).searchParams.get('surface') === 'any');
  ok('带上了占用锁（不带会被插件拒）', new URL(call.url).searchParams.get('lock') === 'lk-bubble');
  const sent = JSON.parse(call.body);
  ok('默认不联动动画（待机定住的，别每来一句就抖）', sent.anim === false);
  ok('短句至少留 minMs，不会一闪就没', sent.duration === conf.bubble.minMs && conf.bubble.minMs >= 4000);
  ok('返回里带上实际时长（serve 靠它排下一句）', one.duration === sent.duration);

  const long = await link.bubble('啊'.repeat(200));
  const longCall = JSON.parse(w.calls.filter((c) => c.url.includes('/broadcast')).pop().body);
  ok('长句被夹到 maxMs（不许糊住半屏半分钟）', longCall.duration === conf.bubble.maxMs && long.duration === conf.bubble.maxMs);
  const forced = await link.bubble('短的', { duration: 12_000 });
  ok('显式 duration 优先（调用方说了算）', JSON.parse(w.calls.filter((c) => c.url.includes('/broadcast')).pop().body).duration === 12_000 && forced.duration === 12_000);

  const before = w.calls.length;
  const empty = await link.bubble('   ');
  ok('空话不发请求（省一次往返，也不让气泡闪一下）', empty.ok === false && empty.error === 'empty-text' && w.calls.length === before);

  const off = createPetLink({
    conf: { ...conf, backend: 'desk7340', bubble: { ...conf.bubble, enabled: false } },
    fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, sleep: async () => {}
  });
  const skipped = await off.bubble('这条不该出现');
  ok('开关关掉就真的不发（bubble.enabled:false）', skipped.ok === false && skipped.error === 'disabled');

  const bad = bubbleWorld({ reject: true });
  const badLink = createPetLink({ conf: { ...conf, backend: 'desk7340' }, fetchImpl: bad.fetchImpl, netstat: bad.netstat, now: bad.now, sleep: async () => {} });
  await badLink.ensureLock();
  const refused = await badLink.bubble('试试');
  ok('插件拒了要如实报（HTTP 200 + ok:false 也算失败）', refused.ok === false && refused.error === 'bad-request');

  const said = await link.whisper();
  ok('手动叫一句碎碎念，拿得到文本', said.ok === true && said.text.startsWith('趴一会儿'));

  const down = bubbleWorld({ whisperFail: true });
  const downLink = createPetLink({ conf: { ...conf, backend: 'desk7340' }, fetchImpl: down.fetchImpl, netstat: down.netstat, now: down.now, sleep: async () => {} });
  await downLink.ensureLock();
  ok('碎碎念生成失败也如实报（排程据此重新计时）', (await downLink.whisper()).error === 'model-down');

  // 方言不对就别装能说（老那只 0.4.8 没有气泡口子）
  const linx = createPetLink({ conf: linxinConf(), fetchImpl: w.fetchImpl, netstat: w.netstat, now: w.now, sleep: async () => {} });
  ok('老方言不硬撑（返回 not-supported，不是假装成功）', (await linx.bubble('喂')).error === 'not-supported');
}

console.log('\n# 18. 自然待机：把插件的随机链压成「只剩待机」（2026-11-19 取代锁死）');
{
  // 背景：v0.43 拿占用锁让她一动不动，用户改口「一直静止」。
  // 真开关是 0.3.8 的 animationWeights（默认 idle:10/turn:5/move:5，剩下 80% 落随机类别动作）。
  // ensureIdle 负责：读合并后的配置 → 不一样就回写用户配置 + POST /reload。
  const WBASE2 = 'http://127.0.0.1:57635';
  const idleWorld = (weights) => {
    const calls = [];
    let file = null;   // 用户配置文件内容（模拟 main-config.jsonc）
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ?? null });
      const respond = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) });
      if (!url.startsWith(WBASE2)) return { ok: false, status: 404, text: async () => 'nope' };
      const p = new URL(url).pathname;
      if (p === '/dsh-pet-7340/state') {
        return respond({
          counter: 1,
          sections: { balance: { data: {} }, workStatus: { data: {} } },
          pets: { main: { lock: { data: { locked: false } } } }
        });
      }
      if (p === '/dsh-pet-7340/config/meta') return respond({ user: file });
      if (p === '/dsh-pet-7340/config') {
        // 服务端合并后的成品：这里给它什么权重，就代表「插件现在到底怎么跳」。
        return respond({ main: { pets: [{ id: 'main' }], animationWeights: weights, animations: { idle: ['待机呼吸休闲'] } } });
      }
      if (p === '/dsh-pet-7340/reload') return respond({ reloading: true });
      if (p === '/api/pet/state') return respond(PET_STATE);
      return respond({ error: 'not-found' }, 404);
    };
    return { calls, fetchImpl, netstat: async () => NETSTAT, now: () => 2_000_000, setFile: (f) => { file = f; }, getFile: () => file };
  };

  const conf = petLinkConf(model);
  ok('默认口径是 weights（不是拿锁冻住）', conf.idle.mode === 'weights');
  ok('要的权重就是「只剩 idle」', conf.idle.weights.idle === 100 && conf.idle.weights.turn === 0 && conf.idle.weights.move === 0);
  ok('模型里写死了只播待机那条', conf.idle.anim === '待机呼吸休闲');

  // ① 已经对上了：一次都不该回写 / 重启
  const good = idleWorld({ idle: 100, turn: 0, move: 0 });
  const linkGood = createPetLink({ conf: { ...conf, backend: 'desk7340' }, fetchImpl: good.fetchImpl, netstat: good.netstat, now: good.now, sleep: async () => {}, log: () => {} });
  const r1 = await linkGood.ensureIdle();
  ok('权重已经对 → 报 changed:false', r1.ok === true && r1.changed === false);
  ok('对上时不重启桌宠（不然每次开机都闪一下）', !good.calls.some((c) => c.url.includes('/reload')));
  ok('status 里看得见当前口径', linkGood.status().idle.mode === 'weights');

  // ② 被设置页覆盖回去了：要回写文件 + reload
  const drift = idleWorld({ idle: 10, turn: 5, move: 5 });
  const tmpCfg = path.join(os.tmpdir(), `dsh-pet-test-${process.pid}.jsonc`);
  fs.writeFileSync(tmpCfg, JSON.stringify({ pets: [{ id: 'main' }], whisperPrompt: '人格别丢' }, null, 2));
  drift.setFile(tmpCfg);
  const linkDrift = createPetLink({ conf: { ...conf, backend: 'desk7340' }, fetchImpl: drift.fetchImpl, netstat: drift.netstat, now: drift.now, sleep: async () => {}, log: () => {} });
  const r2 = await linkDrift.ensureIdle();
  ok('权重被改回去了 → 报 changed:true', r2.ok === true && r2.changed === true);
  ok('回写的正是「只剩 idle」', JSON.parse(fs.readFileSync(tmpCfg, 'utf8')).animationWeights.idle === 100);
  ok('回写不弄丢别的人格 / 别的字段', JSON.parse(fs.readFileSync(tmpCfg, 'utf8')).whisperPrompt === '人格别丢');
  ok('改完让桌宠重载（客户端只在启动时读一次配置）', drift.calls.some((c) => c.url.includes('/reload')));
  ok('原件留了备份（写坏能退回去）', fs.readdirSync(os.tmpdir()).some((f) => f.startsWith(path.basename(tmpCfg) + '.bak-idle-')));
  fs.rmSync(tmpCfg, { force: true });
  for (const f of fs.readdirSync(os.tmpdir())) {
    if (f.startsWith(path.basename(tmpCfg) + '.bak-idle-')) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
  }

  // ③ 口径改成 lock 时，ensureIdle 什么都不做（旧行为保留）
  const off = createPetLink({ conf: { ...conf, backend: 'desk7340', idle: { ...conf.idle, mode: 'lock' } }, fetchImpl: good.fetchImpl, netstat: good.netstat, now: good.now, sleep: async () => {}, log: () => {} });
  const r3 = await off.ensureIdle();
  ok('口径是 lock 时不碰权重（那是另一条路）', r3.ok === true && r3.changed === false && r3.skipped === 'lock');

  // ④ 老方言不硬撑
  const linx = createPetLink({ conf: linxinConf(), fetchImpl: good.fetchImpl, netstat: good.netstat, now: good.now, sleep: async () => {}, log: () => {} });
  ok('老方言如实说 not-supported', (await linx.ensureIdle()).error === 'not-supported');
}

console.log('\n# 19. 一直往左走 + 「我在哪」的地面真值（2026-11-20）');
{
  // 用户三条原话里的两条：
  //   「它往左走，走到一些时候会卡住，不能一直往左边走。」
  //   「它的截图视像还是有点问题。」—— 她说自己在右下角，其实在右上角。
  ok('右上角算得出来（0.84, 0.23）', screenCornerOf(0.84, 0.23) === '右上角');
  ok('左下角算得出来', screenCornerOf(0.1, 0.9) === '左下角');
  ok('只在左边（竖直居中）= 左边，不硬凑成角', screenCornerOf(0.1, 0.5) === '左边');
  ok('正中间', screenCornerOf(0.5, 0.5) === '正中间');
  ok('没有位置就返回空串（不编一个方位出来）', screenCornerOf(null, undefined) === '');

  const DESK_BASE = 'http://127.0.0.1:57635';   // 在 NETSTAT 里，扫端口能认出来
  // 她自己在 /state 里报位置：pets.main.position.data
  const worldWithPos = (x, y) => {
    const calls = [];
    let lastPos = null;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ?? null });
      const respond = (obj, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) });
      if (!url.startsWith(DESK_BASE)) return { ok: false, status: 404, text: async () => 'nope' };
      const p = url.slice(DESK_BASE.length);
      if (p.startsWith('/dsh-pet-7340/state')) {
        return respond({
          counter: 1,
          sections: { balance: { data: {} }, workStatus: { data: { state: null, task: null } } },
          pets: { main: { position: { counter: 1, data: { x, y, mode: 'line', duration: 900 } } } }
        });
      }
      if (p.startsWith('/dsh-pet-7340/anim')) return respond({ ok: true, playbackId: 'pb-1' });
      if (p.startsWith('/dsh-pet-7340/position')) {
        const body = JSON.parse(init.body);
        lastPos = { x: body.x, y: body.y };   // line 走完她就在这儿（/pose 会照着报）
        return respond({ ok: true, ...body });
      }
      // 客户端每帧上报的真身位置（`customPos` 在 line 中途还是旧值，所以走 pose）。
      if (p.startsWith('/dsh-pet-7340/pose')) {
        return respond({ ok: true, petId: 'main', x: lastPos?.x ?? x, y: lastPos?.y ?? y, facing: 'left' });
      }
      return respond({ error: 'not-found' }, 404);
    };
    return { calls, fetchImpl, netstat: async () => NETSTAT, now: () => 3_000_000 };
  };

  // ① 位置以她自己报的为准（本地记的落点会漂：他自己拖过、客户端漫游过）
  const w1 = worldWithPos(0.5, 0.23);
  const link1 = createPetLink({ conf: { ...petLinkConf(model), backend: 'desk7340' }, fetchImpl: w1.fetchImpl, netstat: w1.netstat, now: w1.now, sleep: async () => {}, log: () => {} });
  await link1.state();
  const moved = await link1.walk({ direction: 'left', steps: 1 });
  ok('第一次走从她报的 0.5 起步，不从写死的 0.9 起步',
    moved.ok === true && moved.from === Math.round(0.5 * petLinkConf(model).walk.ratioPx), 'from=' + moved.from);
  ok('回执里带着方位（她会照着说「现在在屏幕的…」）', typeof moved.where === 'string' && moved.where.length > 0, moved.where);

  // ② 已经贴到屏幕左边：如实说「到边了」，不再「走了 N 步（0 像素）」，也不再播走路动画
  const edgeX = petLinkConf(model).walk.edgeX;
  const w2 = worldWithPos(edgeX, 0.23);
  const link2 = createPetLink({ conf: { ...petLinkConf(model), backend: 'desk7340' }, fetchImpl: w2.fetchImpl, netstat: w2.netstat, now: w2.now, sleep: async () => {}, log: () => {} });
  await link2.state();
  const atEdge = await link2.walk({ direction: 'left', steps: 4 });
  ok('贴边时 atEdge:true（调用方才能说「到最左边了」）', atEdge.atEdge === true && atEdge.stoppedBy === 'edge');
  ok('贴边时一步没走，不谎报步数', atEdge.movedPx === 0 && atEdge.steps === 0);
  ok('贴边时不再原地踏步（一次 anim / position 都不发）',
    !w2.calls.some((c) => /\/anim|\/position/.test(c.url)));

  // ③ 同一句话重复说：还是贴边，不会「卡住」在中间
  const again = await link2.walk({ direction: 'left', steps: 2 });
  ok('再说一遍也还是「到边」，不会退回去走两步', again.atEdge === true && again.movedPx === 0);

  // ④ 动作时长按片段全长走：默认按住 10.042 秒，不是 4.2 秒
  ok('默认按住时长 = 片段全长（不再 4.2 秒腰斩）', petLinkConf(model).act.holdMs === 10_042,
    String(petLinkConf(model).act.holdMs));
  const w3 = worldWithPos(0.5, 0.5);
  const link3 = createPetLink({ conf: petLinkConf(model), fetchImpl: w3.fetchImpl, netstat: w3.netstat, now: w3.now, sleep: async () => {}, log: () => {} });
  await link3.state();
  const act = await link3.act('play');
  ok('act 回执写明要演多久', act.ok === true && act.holdMs === 10_042 && act.clipMs === 10_042);

  // ⑤ 状态里带方位：/api/room 与桥接读的都是这一份
  const st = await link3.state();
  ok('state() 报得出「在屏幕哪儿」', st.ok === true && st.where === '正中间', st.where);
  ok('state() 的位置来自她自己的 position', st.pos && Math.abs(st.pos.x - 0.5) < 1e-6);

  // ⑥ 「掐断权」也覆盖走路（2026-11-20）
  // 走路是唯一一个会连续占用身体好几秒的行为：一次「走到最左边」六七秒。
  // 用户要的是「可以掐断，但不能因为代码把她每个动作都掐断」——
  // 动作那边已经按片段全长走，这里补上：喊停 / 换动作时走路必须立刻收步。
  const petLinkSrc = fs.readFileSync(path.join(ROOT, 'pet-link.mjs'), 'utf8');
  ok('走路有中断令牌（stopAct 能掐掉正在跑的接力循环）',
    /walkToken \+= 1/.test(petLinkSrc) && /myWalk !== walkToken/.test(petLinkSrc));
  ok('走路按绝对时间线接力（请求往返不算进总时长，动画窗口才装得下）',
    /t0 \+ Math\.round\(i \* segDur\)/.test(petLinkSrc));
  ok('被喊停后不再「补齐最后一小步」（那是瞬移，不是停）',
    /const aborted = myWalk !== walkToken/.test(petLinkSrc) && /!aborted && endPose/.test(petLinkSrc));
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
