// P2 验收：意图落地层 / 低频自省 / 梦游彩蛋 / 黑闪静态契约。
// 全部用虚拟时钟，不依赖服务、不烧 token、不改任何文件。
import fs from 'node:fs';
import { resolveClipsRoot } from './paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveIntent, toEvent } from './intent.mjs';
import { ReflectionClock, pickWakeKey, WAKE_KEY_RE } from './reflection.mjs';
import { shouldDreamwalk } from './dreamwalk.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
// 单测里默认把小说总闸打开，才能验「去看书」；配置本身的默认值单独在第 5 组断言。
const testModel = { ...model, reading: { ...model.reading, enabled: true } };
const html = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.log('  FAIL ' + name); } };
const baseCtx = (over = {}) => ({
  model: testModel, energy: { level: 72 }, room: { state: 'idle' }, now: 1_000_000,
  lastAction: null, lastActionAt: 0, ...over
});

console.log('# 1. 意图落地：她说的话 -> 能力，不经过用户词表');
{
  const a = resolveIntent({ want: 'read', why: '想接着看' }, baseCtx());
  ok('结构化 want 直通', a.ok && a.action === 'read' && a.structured === true);
  const b = resolveIntent('{"want":"window","why":"外面好像亮了"}', baseCtx());
  ok('JSON 字符串也能认', b.ok && b.action === 'window');

  const c = resolveIntent('打开电脑看会抖音吧', baseCtx());
  ok('「打开电脑看会抖音吧」→ desk', c.ok && c.action === 'desk');
  ok('带 douyin 任务', c.task === 'douyin');
  ok('精神好走开心下床', c.via === 'happy');
  const d = resolveIntent('去电脑前坐会儿', baseCtx({ energy: { level: 30 } }));
  ok('精力低走犹豫下床', d.ok && d.via === 'reluctant');

  const e = resolveIntent('我想去书架拿书看', baseCtx());
  ok('「去书架拿书看」→ read', e.ok && e.action === 'read');
  // v0.25 起真实模型里小说是开的，关闭态必须显式构造才测得到「没开」这条兜底。
  const off = JSON.parse(JSON.stringify(model));
  off.reading.enabled = false;
  const f = resolveIntent('我想去看书', baseCtx({ model: off }));
  ok('小说开关关掉时 read 整条不落地', !f.ok);
  ok('没开要说清是没开，别误报成没听懂', /还没开/.test(f.reason) && f.disabled?.includes('read'));

  const g = resolveIntent('算了，不想看书', baseCtx());
  ok('否定词回到什么都不做', g.ok && g.action === 'idle');
  const h = resolveIntent('嗯……今天这个我不太懂', baseCtx());
  ok('认不出就如实不落地，不瞎演', !h.ok && /没听懂/.test(h.reason));

  // 冷却只防「在同一个地方又抖一下」：人还在画板（或正往那儿去），10 秒内再喊一次不重复起头。
  const cooled = resolveIntent('去画画', baseCtx({ room: { state: 'draw' }, lastAction: 'draw', lastActionAt: 990_000 }));
  ok('同一动作冷却中不重复起头', !cooled.ok);
  // 但她已经离开画板回了床（room.state 不是 draw）：再说一次就是「再画一张」，不能被冷却拦下。
  const reDraw = resolveIntent('去画画', baseCtx({ room: { state: 'idle' }, lastAction: 'draw', lastActionAt: 990_000 }));
  ok('人已经离开原地，再说一次要放行', reDraw.ok && reDraw.action === 'draw');

  const event = toEvent(c, 'she');
  ok('事件带 type 供 parseCommand 结构化透传', event.type === 'desk');
  ok('事件不带 text（否则页面会退化成词表）', !('text' in event));
  ok('事件标注来源是她自己', event.source === 'she');
  const capIds = model.capabilities.items.map(i => i.id);
  ok('能力别名覆盖每个能力 id', capIds.every(id => Array.isArray(model.capabilities.aliases[id])) &&
     Object.keys(model.capabilities.aliases).length === capIds.length);
}

console.log('# 2. 低频自省：只叫醒意识，本地不生成意图');
{
  let now = 1_000_000;
  let calls = 0;
  const clock = new ReflectionClock(
    { enabled: true, minIntervalMs: 2_700_000, maxIntervalMs: 3_600_000, dailyCap: 20, reason: 'admin' },
    {
      now: () => now, random: () => 0,
      wake: async () => { calls += 1; return { ok: true, reason: 'admin' }; },
      isReady: () => true
    });
  clock.schedule(now);
  ok('首次排到 45 分钟后', clock.nextAt === now + 2_700_000);
  ok('没到点不叫', !clock.tick(now + 2_699_999).fired && calls === 0);
  const fired = clock.tick(now + 2_700_001);
  ok('到点叫一次', fired.fired === true);
  await fired.promise;
  ok('真的调了桥接唤醒', calls === 1);
  ok('不产生任何意图字段', !('action' in fired) && !('want' in fired));
  ok('自动顺延下一次', clock.nextAt > now + 2_700_001);

  const off = new ReflectionClock({ enabled: false }, { now: () => now, random: () => 0,
    wake: async () => ({ ok: true }), isReady: () => true });
  off.schedule(now); now += 4_000_000;
  ok('总闸关着不叫', !off.tick(now).fired);

  let ready = false;
  const sleepy = new ReflectionClock({ minIntervalMs: 1000, maxIntervalMs: 1000 }, {
    now: () => now, random: () => 0, wake: async () => ({ ok: true }), isReady: () => ready
  });
  sleepy.schedule(now); now += 1001;
  ok('她睡着 / 桥接没通就跳过，不消耗次数', !sleepy.tick(now).fired && sleepy.firesToday === 0);
  ready = true;
  ok('条件恢复后下一轮能叫', sleepy.tick(now + 1001).fired);

  const capped = new ReflectionClock({ minIntervalMs: 1, maxIntervalMs: 1, dailyCap: 2 }, {
    now: () => now, random: () => 0, wake: async () => ({ ok: true }), isReady: () => true
  });
  const f1 = capped.force(now); await f1.promise;
  const f2 = capped.force(now); await f2.promise;
  now += 10;
  ok('日上限生效', !capped.force(now).fired);

  const broken = new ReflectionClock({ minIntervalMs: 1000, maxIntervalMs: 1000 }, {
    now: () => now, random: () => 0,
    wake: async () => { throw new Error('桥接没起'); }, isReady: () => true
  });
  broken.schedule(now); const bf = broken.tick(now + 1001); await bf.promise;
  ok('唤醒失败记错误但不清空节拍', /桥接没起/.test(broken.lastError) && broken.pending === false);
  ok('失败后仍排下一次', broken.nextAt > now + 1001);
}

console.log('# 3. 梦游彩蛋：只在清醒、够困或待够久时轻轻来一下');
{
  const room = { state: 'idle', sinceMs: 1_200_000, quietMs: 2_400_000 };
  const ctx = (over = {}) => ({ model, linked: true, energy: { level: 25 }, now: 5_000_000,
                                lastAt: 0, random: () => 0, ...over });
  ok('困 + 安静够久会触发', shouldDreamwalk(room, ctx()).fire);
  ok('没连上（睡着）绝不触发', !shouldDreamwalk(room, ctx({ linked: false })).fire);
  ok('正在睡觉状态不触发', !shouldDreamwalk({ ...room, state: 'sleep' }, ctx()).fire);
  ok('正忙着做事不触发', !shouldDreamwalk({ ...room, state: 'draw' }, ctx()).fire);
  ok('刚梦游过在冷却里', !shouldDreamwalk(room, ctx({ lastAt: 4_900_000 })).fire);
  ok('骰子没命中就不触发', !shouldDreamwalk(room, ctx({ random: () => 0.99 })).fire);
  ok('躺够久也算，哪怕还不困', shouldDreamwalk({ ...room, quietMs: 0 },
    ctx({ energy: { level: 80 } })).fire);
  ok('彩蛋总闸能关', !shouldDreamwalk(room, ctx({ model: { ...model, dreamwalk: { enabled: false } } })).fire);
  ok('触发不接 sleep 链（事件是 dreamwalk）',
    model.actions.dreamwalk?.target === 'dreamwalk' && model.states.dreamwalk?.kind === 'session');
  ok('梦游片已登记且播完自动回发呆',
    model.clips.dreamwalk?.src === 'clips/梦游/梦游.mp4' &&
    Array.isArray(model.paths['dreamwalk->idle']) &&
    model.autonomy.sessionHoldMs?.dreamwalk === 5200);
  ok('梦游素材真实存在', fs.existsSync(path.resolve(resolveClipsRoot(), model.clips.dreamwalk.src.slice(6))));
}

console.log('# 4. 黑闪：跨段切换必须盖住，循环点必须等解码器出帧');
{
  const script = (html.match(/<script type="module">([\s\S]*?)<\/script>/) || [])[1] || '';
  ok('新增 coverUntilReady', /function coverUntilReady\(/.test(script));
  ok('settle 里无条件调用（不再只盖结束→发呆）',
    /coverUntilReady\(incoming,/.test(script) && !/if \(p\.blend\) coverUntilReady/.test(script));
  ok('等新前台 readyState>=2 才收画布', /incoming\.readyState >= 2/.test(script));
  ok('循环点也要求 readyState>=2', /v\.readyState < 2 \|\| v\.seeking/.test(script));
  ok('有兜底，绝不永久盖住画面', /guard = setTimeout\(release/.test(script));
  ok('舞台底色不是纯黑', /#stage\{[^}]*background:#0d1622/.test(html));
  ok('video 不自带近黑底色', /#stage video\{[^}]*background:transparent/.test(html));
  ok('双缓冲仍是两个 video', /id="va"/.test(html) && /id="vb"/.test(html));
}

console.log('# 5. 本轮定案都写进了模型');
{
  ok('断开仍按默认先回床再睡', model.link.sleep.fromOther === 'afterLoop' && model.link.sleep.fromIdle === 'immediate');
  ok('人工总闸只有 forceSleep / forceWake', Object.keys(model.link.override).sort().join(',') === 'forceSleep,forceWake');
  ok('小说节奏定案 160 字 / 90 秒', model.reading.chunkChars === 160 && model.reading.intervalMs === 90_000);
  ok('自省 45–60 分钟 / 日上限 20', model.reflection.minIntervalMs === 2_700_000 &&
     model.reflection.maxIntervalMs === 3_600_000 && model.reflection.dailyCap === 20);
  ok('自省走桥接唤醒，不另起 session', model.reflection.mode === 'bridgeWake');
  ok('60fps 混用仍逐段登记 fps', model.clips.read_in.fps === 60 && model.clips.read.fps === 24 &&
     model.clips.window_in.fps === 60);
  ok('页面主区只剩两个人工开关', (() => {
    const main = (html.match(/<div class="group">\s*<div class="group-label">人工开关<\/div>([\s\S]*?)<\/div>\s*<\/div>/) || [])[1] || '';
    return (main.match(/data-link=/g) || []).length === 2 &&
           main.includes('forceSleep') && main.includes('forceWake');
  })());
  ok('调试开关收进默认折叠的高级区', /<details id="advanced">/.test(html) &&
     !/<details id="advanced" open/.test(html));
}

console.log('# 6. 唤醒会话兜底：桥接刚重启、会话表空时也能找到她');
{
  const live = { key: 'private:10001', recentCount: 4 };
  const a = pickWakeKey([live], null);
  ok('会话表优先，且不读 status', a?.source === 'states' && a.key === live.key);
  ok('非法 key 被忽略', !pickWakeKey([{ key: 'room:local' }, { key: '' }], null));
  ok('key 格式白名单', WAKE_KEY_RE.test('group:123') && !WAKE_KEY_RE.test('room:local'));

  const status = {
    mode: 'reserved2', socialV2Paused: false, ownerQQ: 10001,
    allowPrivate: ['10001'], allowGroups: []
  };
  const b = pickWakeKey([], status);
  ok('表空时从 status 推主人私聊', b?.source === 'status' && b.key === 'private:10001');
  ok('非 reserved2 不推导', !pickWakeKey([], { ...status, mode: 'free' }));
  ok('桥接暂停时不推导', !pickWakeKey([], { ...status, socialV2Paused: true }));
  ok('没有允许名单就不推导', !pickWakeKey([], { ...status, allowPrivate: [], ownerQQ: '' }));
  ok('主人不在名单里就退回名单第一项',
    pickWakeKey([], { ...status, ownerQQ: 999, allowPrivate: ['111', '222'] })?.key === 'private:111');
  ok('只有群时推群 key',
    pickWakeKey([], { ...status, allowPrivate: [], ownerQQ: '', allowGroups: ['888'] })?.key === 'group:888');
}

console.log(`\ntest-p2: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
