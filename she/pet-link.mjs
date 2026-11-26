// 「她走出房间以后，住到桌面上去。」—— 房间内核和桌宠之间的那一层。
//
// 桌宠不是我们的代码：它是 @linxin666/dsh-pet（profile 里的第三方插件），
// 跑在 DeepSeek Harness 自己的 web server 上，端口每次启动随机。所以这里只做三件事，
// 一件也不多做：
//
//   1. 找到它。不猜端口，也不写死端口 —— 扫本机 loopback 的 LISTENING 端口，
//      逐个问一句 GET /api/pet/state，谁答得出「一只宠物 + 一个 display」就是它。
//      扫到的结果缓存起来，失败下一秒重扫，不让房间因为她换了个端口就哑掉。
//   2. 说人话。桌宠的 API 是给浏览器用的（set-visible / gameplay/mode / set-config），
//      这层把它们翻译成房间听得懂的动作：show / hide / mode / place / touch。
//   3. 永远别把房间带崩。桌宠没开、插件没装、端口换了、她正在被拖拽 —— 全部降级成
//      {ok:false, error}，不抛、不重试到底、不阻塞。房间是主体，桌宠是投影。
//
// 边界（重要，别越界）：
//   · 桌宠没有「点播任意动画」的接口。能强制一段轨道的只有清单里声明过的 modes
//     （上游硬编码上限 8 个，kebab 命名）。她这份清单已经把这个上限撑到 64，
//     24 条轨道全声明成了模式 —— 2026-11-19 改的是 dsh-pet 的 lib/index.js
//     (`MAX_MODES`)，升级宿主会被覆盖 —— 重跑 `node patch-pet-modes.mjs` 就好。
//     所以这里的 mode() 只在模式真存在时才算成功，`unknown-mode` 如实往上抛。
//   · act() 是「做一下」而不是「一直做」：进去、按住 holdMs、自己退出来。
//     退出这一步必须做 —— loop:false 的轨道会 fallback 回 idle，但模式还持着，
//     不退就会卡在那条轨道的最后一帧。
//   · 位置只能「摆」，不能「走过去」。place() 是瞬移（set-config 的 right/bottom）；
//     真正的走路由它在客户端自己跑 roam，我们只能调参数，不能指挥路线。
//     想做「走到屏幕右边」就得靠在房间那边演，到了再摆过去 —— 别假装这儿能走。
//
// 纯逻辑 + 注入式 IO（fetch / netstat / log 都可替换），可直接单测。

export const PET_LINK_DEFAULTS = Object.freeze({
  enabled: true,
  base: 'auto',              // 'auto' = 自己找；也可写死 http://127.0.0.1:57635
  petId: 'whale-girl-refined',
  // 桌宠有两代，接口完全不同（2026-11-19 用户拍板只用桌面上那只能看见的大的那只）：
  //   · desk7340 —— dsh-pet@0.3.8，路由 /dsh-pet-7340/*，宠物是「蓝毛小女仆」，
  //     106 个 webm 动作、桌面常驻、position 走 0~1 归一化坐标（支持 line 平滑移动）；
  //   · linxin  —— @linxin666/dsh-pet@0.4.8，路由 /api/pet/*，渲染在 Harness 网页里，
  //     窗口一不在前台就看不见 —— 用户原话「那只冒充的小的」。
  // auto = 先问 desk7340，问不到再退回 linxin（老环境不至于直接哑掉）。
  backend: 'auto',
  deskPetId: 'main',         // desk7340 那边的宠物 id（配置里叫 main）
  probeTimeoutMs: 700,       // 单个端口问一句最多等多久（扫端口时用）
  callTimeoutMs: 2500,       // 真动作（切模式/显隐）给宽松一点
  cacheMs: 60_000,           // 找到之后记多久；失效就重扫一次
  maxProbe: 64,              // 一次最多问多少个端口（本机 loopback 通常远少于这个数）
  concurrency: 16,           // 同时问几个，别一口气开六十个 socket
  // 「走两步」：两代都没 walk 接口，只能自己拼。
  //   · linxin：按住 walk-left/walk-right 模式 + 分小步改 right（像素）；
  //   · desk7340：position 的 line 模式给终点（归一化），配合走路动画分段推进。
  // 2026-11-19：desk7340 这一路整段重做（见 walk() 里的注释）——
  // 旧的 stepRatio/stepMs 会把 2 步压进 840ms，看起来是滑过去。
  walk: Object.freeze({
    stepPx: 80, stepMs: 240, maxSteps: 12, stepRatio: 0.06, anim: '原地左转奔跑',
    animSec: 10.042,      // 插件所有 webm 统一 10.042s（ffprobe 实测）
    clipMs: 10_042,       // 一段动作「演完」的长度（= animSec，别名，读配置时更直白）
    // 2026-11-20 二次返工（用户：「后半段全是平移」「跑到一半卡一下」）：
    // 旧写法是「每 260px 分一段，段间站 500ms 收步」，而且动画只起一次 ——
    // 10 秒后动画自己回待机，剩下的路全是纯位置插值（平移），段间那 500ms 就是「卡一下」。
    // 现在：一次调用只走一段「动画里她真的在跑」的窗口，位移一次给到底，中途不再停顿。
    speedPxPerSec: 200,   // 跑的速度（约每秒一个身位）
    maxSpeedPxPerSec: 380,// 路太长时最多提到这么快（再快就成了滑）
    leadMs: 1100,         // 动画开头是正面转身（0~1.2s），这期间人不动
    tailMs: 0,            // 不再原地收步：跑完就停，站住是自然的
    travelCapMs: 6200,    // 动画里「侧身跑」的窗口（约 1.2s~7.4s），位移只在这段里发生
    segMs: 300,           // 位移切成 300ms 一小段接力（客户端任何一次动画切换都会掐掉 line）
    minMs: 900,           // 挪两步也要给 0.9 秒，不然动画只播一帧就切走
    cyclePx: 260,         // 兼容旧配置：一次 animation cycle 的参考距离
    budgetMs: 4200,       // 兼容旧字段
    // 左右边界（中心点比例）。0.06 ≈ 身体刚好贴住屏幕边：
    // 2026-11-20 之前是 0.03，宠物有一半在屏幕外，看起来像「卡住/被切掉」。
    edgeX: 0.06,
    // 1 个归一化单位 ≈ 多少 CSS 像素（插件 0.3.8 的 position 是中心点比例）。
    ratioPx: 2500
  }),
  // 「做一下」：默认按住多久。
  // 2026-11-20 用户原话：「它的每个动作只做一点点，马上就被掐断了。」
  // 根子就是这里写死 4200 —— 每条动作片段都是 10.042 秒，演到 42% 就被 rest 掐掉。
  // 现在默认按片段全长走：让它自己演完；要提前收手得有人真的喊停（新动作 / stop）。
  act: Object.freeze({ holdMs: 10_042, tailMs: 500 }),
  // 摆位：默认滑过去（line），不再 mode:'instant' 一帧到位。
  place: Object.freeze({ mode: 'line', maxDurMs: 6000 }),
  // 待机静止（2026-11-19 用户定案：「待机的时候动作太多了…直接不动吧，当接入的时候能控制再动」）。
  //
  // 0.3.8 自带一把「占用锁」：锁在的时候随机动作链停摆、当前那一帧直接 pause（真的静止），
  // 但点播（anim / position，请求带 lock=<id>）照样能播 —— 正好是「没人驱动就定住，
  // 有人驱动才动」。锁是按 TTL 的租约，所以房间要定期续期。
  //   注意：他直接用鼠标点一下桌宠，客户端会 force 放锁（那是「换我来玩」的意思），
  //   所以这里必须能被重新拿回来 —— serve 侧每 3 秒对一次。
  lock: Object.freeze({ enabled: true, id: 'she-room', ttlSec: 3600 }),
  // 自然待机（2026-11-19 二次定案）：锁死那版她的评语是「一直静止」。
  // 真正的开关是插件的 animationWeights（默认 idle:10/turn:5/move:5，剩下 80% 落随机动作）。
  // 改成只留 idle 之后，插件自己的待机链就只剩「待机呼吸休闲」—— 原地自然呼吸，不换姿势不挪窝。
  // mode：weights（默认，权重法）| lock（旧行为：真的一点不动）| off（放任随机演）。
  idle: Object.freeze({
    mode: 'weights',
    anim: '待机呼吸休闲',
    weights: Object.freeze({ idle: 100, turn: 0, move: 0 }),
    ensureWeights: true,
    checkMs: 600_000
  }),
  // 气泡：QQ 里的原话借她头顶那个碎碎念的框显示（2026-11-19 用户定案 ——
  // 不在房间页另加框，房间页要干净）。`anim:false` 是说「只出字、别连带动画」。
  bubble: Object.freeze({ enabled: true, minMs: 6000, maxMs: 16000, perCharMs: 260, anim: false })
});

/** 一处配置来源：model.petLink 缺字段逐项退回默认，写漏不整段失效。 */
export function petLinkConf(model = {}) {
  const raw = model?.petLink && typeof model.petLink === 'object' ? model.petLink : {};
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const base = typeof raw.base === 'string' && raw.base.trim() ? raw.base.trim().replace(/\/+$/, '') : PET_LINK_DEFAULTS.base;
  const rawWalk = raw.walk && typeof raw.walk === 'object' ? raw.walk : {};
  const pos = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    enabled: raw.enabled !== false,
    base,
    petId: typeof raw.petId === 'string' && raw.petId.trim() ? raw.petId.trim() : PET_LINK_DEFAULTS.petId,
    backend: ['auto', 'desk7340', 'linxin'].includes(String(raw.backend ?? '').trim())
      ? String(raw.backend).trim() : PET_LINK_DEFAULTS.backend,
    deskPetId: typeof raw.deskPetId === 'string' && raw.deskPetId.trim() ? raw.deskPetId.trim() : PET_LINK_DEFAULTS.deskPetId,
    probeTimeoutMs: num(raw.probeTimeoutMs, PET_LINK_DEFAULTS.probeTimeoutMs),
    callTimeoutMs: num(raw.callTimeoutMs, PET_LINK_DEFAULTS.callTimeoutMs),
    cacheMs: num(raw.cacheMs, PET_LINK_DEFAULTS.cacheMs),
    maxProbe: num(raw.maxProbe, PET_LINK_DEFAULTS.maxProbe),
    concurrency: num(raw.concurrency, PET_LINK_DEFAULTS.concurrency),
    // 英文模式名 → 大只那只的中文动作名。词表在 model-v9.json 的 petLink.actMap 里，
    // 换素材/换宠物只改配置，不用动代码。
    actMap: raw.actMap && typeof raw.actMap === 'object' ? { ...raw.actMap } : {},
    // 「做一下」按住多久：默认片段全长（10.042 秒），不是以前写死的 4.2 秒。
    act: {
      holdMs: Math.round(pos(raw.act?.holdMs, PET_LINK_DEFAULTS.act.holdMs)),
      tailMs: Math.round(Math.max(0, Number(raw.act?.tailMs ?? PET_LINK_DEFAULTS.act.tailMs) || 0))
    },
    walk: {
      stepPx: pos(rawWalk.stepPx, PET_LINK_DEFAULTS.walk.stepPx),
      stepMs: pos(rawWalk.stepMs, PET_LINK_DEFAULTS.walk.stepMs),
      maxSteps: Math.round(pos(rawWalk.maxSteps, PET_LINK_DEFAULTS.walk.maxSteps)),
      stepRatio: pos(rawWalk.stepRatio, PET_LINK_DEFAULTS.walk.stepRatio),
      anim: typeof rawWalk.anim === 'string' && rawWalk.anim.trim() ? rawWalk.anim.trim() : PET_LINK_DEFAULTS.walk.anim,
      animSec: pos(rawWalk.animSec, PET_LINK_DEFAULTS.walk.animSec),
      speedPxPerSec: pos(rawWalk.speedPxPerSec, PET_LINK_DEFAULTS.walk.speedPxPerSec),
      maxSpeedPxPerSec: pos(rawWalk.maxSpeedPxPerSec, PET_LINK_DEFAULTS.walk.maxSpeedPxPerSec),
      leadMs: Math.round(pos(rawWalk.leadMs, PET_LINK_DEFAULTS.walk.leadMs)),
      tailMs: Math.round(Math.max(0, Number(rawWalk.tailMs ?? PET_LINK_DEFAULTS.walk.tailMs) || 0)),
      travelCapMs: Math.round(pos(rawWalk.travelCapMs, PET_LINK_DEFAULTS.walk.travelCapMs)),
      segMs: Math.round(pos(rawWalk.segMs, PET_LINK_DEFAULTS.walk.segMs)),
      minMs: Math.round(pos(rawWalk.minMs, PET_LINK_DEFAULTS.walk.minMs)),
      cyclePx: pos(rawWalk.cyclePx, PET_LINK_DEFAULTS.walk.cyclePx),
      budgetMs: Math.round(pos(rawWalk.budgetMs, PET_LINK_DEFAULTS.walk.budgetMs)),
      clipMs: Math.round(pos(rawWalk.clipMs, PET_LINK_DEFAULTS.walk.clipMs)),
      edgeX: Math.min(0.3, pos(rawWalk.edgeX, PET_LINK_DEFAULTS.walk.edgeX)),
      ratioPx: pos(rawWalk.ratioPx, PET_LINK_DEFAULTS.walk.ratioPx),
      leftMode: typeof rawWalk.leftMode === 'string' && rawWalk.leftMode.trim() ? rawWalk.leftMode.trim() : 'walk-left',
      rightMode: typeof rawWalk.rightMode === 'string' && rawWalk.rightMode.trim() ? rawWalk.rightMode.trim() : 'walk-right'
    },
    place: {
      mode: ['line', 'spring', 'instant'].includes(String(raw.place?.mode ?? '').trim())
        ? String(raw.place.mode).trim() : PET_LINK_DEFAULTS.place.mode,
      maxDurMs: Math.round(pos(raw.place?.maxDurMs, PET_LINK_DEFAULTS.place.maxDurMs))
    },
    lock: {
      enabled: !(raw.lock && raw.lock.enabled === false),
      id: raw.lock && typeof raw.lock.id === 'string' && raw.lock.id.trim() ? raw.lock.id.trim() : PET_LINK_DEFAULTS.lock.id,
      ttlSec: Math.round(pos(raw.lock?.ttlSec, PET_LINK_DEFAULTS.lock.ttlSec))
    },
    bubble: {
      enabled: !(raw.bubble && raw.bubble.enabled === false),
      minMs: Math.round(pos(raw.bubble?.minMs, PET_LINK_DEFAULTS.bubble.minMs)),
      maxMs: Math.round(pos(raw.bubble?.maxMs, PET_LINK_DEFAULTS.bubble.maxMs)),
      perCharMs: Math.round(pos(raw.bubble?.perCharMs, PET_LINK_DEFAULTS.bubble.perCharMs)),
      anim: raw.bubble?.anim === true
    },
    // 自然待机：只认 weights/lock/off 三个值，写别的退回默认。
    idle: {
      mode: ['weights', 'lock', 'off'].includes(String(raw.idle?.mode ?? '').trim())
        ? String(raw.idle.mode).trim() : PET_LINK_DEFAULTS.idle.mode,
      anim: typeof raw.idle?.anim === 'string' && raw.idle.anim.trim() ? raw.idle.anim.trim() : PET_LINK_DEFAULTS.idle.anim,
      weights: {
        idle: Math.max(0, Number(raw.idle?.weights?.idle ?? PET_LINK_DEFAULTS.idle.weights.idle) || 0),
        turn: Math.max(0, Number(raw.idle?.weights?.turn ?? PET_LINK_DEFAULTS.idle.weights.turn) || 0),
        move: Math.max(0, Number(raw.idle?.weights?.move ?? PET_LINK_DEFAULTS.idle.weights.move) || 0)
      },
      ensureWeights: raw.idle?.ensureWeights !== false,
      checkMs: Math.round(pos(raw.idle?.checkMs, PET_LINK_DEFAULTS.idle.checkMs))
    },
    // 兼容老字段：v0.43 的 petLink.idleAnim 是单一真值，现在归到 idle.anim。
    idleAnim: typeof raw.idle?.anim === 'string' && raw.idle.anim.trim()
      ? raw.idle.anim.trim()
      : (typeof raw.idleAnim === 'string' && raw.idleAnim.trim() ? raw.idleAnim.trim() : PET_LINK_DEFAULTS.idle.anim)
  };
}

/**
 * 归一化中心点 → 一句人话方位（「右上角」）。
 *
 * 2026-11-20 用户实机：她跟他说「你要不往右下角看，我坐那儿抬手呢」，
 * 他抬头一看 —— 她在右上角。她不是瞎说，是**没人告诉过她自己在哪**：
 * 之前给她的只有「就在他屏幕的一角」，于是她只能自己猜，猜错就成了「方向感不行」。
 * 这个函数就是那份地面真值：位置是她自己的 position，不是谁推断出来的。
 *
 * 只认比例（0~1，原点在左上），不掺像素 —— 屏幕是 2048 还是 2560 都不影响方位。
 */
export function screenCornerOf(x, y) {
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return '';
  // 0.34 / 0.66 是「三分之一」的分界：中间那一段说「中间/上边/下边」，不硬凑成角落。
  const ax = nx < 0.34 ? '左' : nx > 0.66 ? '右' : '';
  const ay = ny < 0.34 ? '上' : ny > 0.66 ? '下' : '';
  if (ax && ay) return ax + ay + '角';
  if (ax) return ax + '边';
  if (ay) return ay === '上' ? '上边' : '下边';
  return '正中间';
}

/** 从 `/dsh-pet-7340/state` 的原文里读她自己报的位置（0.3.8 把它放在 pets.<id>.position.data）。 */
export function deskPositionOf(raw, petId = 'main') {
  if (!raw || typeof raw !== 'object') return null;
  const pets = raw.pets && typeof raw.pets === 'object' ? raw.pets : null;
  if (!pets) return null;
  const leaf = pets[petId] || pets.main;
  const d = leaf?.position?.data;
  if (!d || typeof d !== 'object') return null;
  const x = Number(d.x);
  const y = Number(d.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y, mode: d.mode ?? null, duration: Number.isFinite(Number(d.duration)) ? Number(d.duration) : null };
}

/**
 * 从 `netstat -ano` 的输出里挑出候选端口。
 * 只认 127.0.0.1 上 LISTENING 的（桌宠的 API 是 loopback-only），
 * 顺带去重排序 —— 端口号大的更可能是刚起来的进程，先问它省时间。
 */
export function parseListeningPorts(text) {
  const ports = new Set();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /127\.0\.0\.1:(\d{1,5})\s+\S+\s+LISTENING/i.exec(line);
    if (!m) continue;
    const port = Number(m[1]);
    if (port > 0 && port < 65536) ports.add(port);
  }
  return [...ports].sort((a, b) => b - a);
}

/** 桌宠 /api/pet/state 的响应 → 房间这边关心的一小撮字段。认不出来就 undefined。 */
export function normalizePetState(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const pet = raw.pet;
  const display = raw.display;
  if (!pet || typeof pet.id !== 'string') return undefined;
  if (!display || typeof display !== 'object') return undefined;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined);
  return {
    ok: true,
    petId: pet.id,
    displayName: typeof raw.name === 'string' ? raw.name : (pet.displayName ?? pet.id),
    visible: display.visible === true,
    size: num(display.size),
    right: num(display.right),
    bottom: num(display.bottom),
    animation: typeof raw.animation === 'string' ? raw.animation : undefined,
    phase: typeof raw.phase === 'string' ? raw.phase : undefined,
    mode: raw.gameplay && typeof raw.gameplay === 'object' ? (raw.gameplay.mode ?? null) : null,
    stats: raw.gameplay && typeof raw.gameplay === 'object' ? (raw.gameplay.stats ?? null) : null,
    affinity: raw.affinity && typeof raw.affinity === 'object' ? (raw.affinity.rank ?? null) : null
  };
}

/**
 * dsh-pet@0.3.8 的 /dsh-pet-7340/state → 房间关心的一小撮字段。
 *
 * 它返回的是 `{ counter, sections: { balance, workStatus, notify, ... } }`，
 * 没有 display / 位置 / 动画名这三样 —— 位置由 position 叶子驱动、显隐在用户配置里，
 * 所以这里只认「认得出这是它」这一件事，其余留 undefined，快照由调用方自己维护。
 */
export function normalizeDeskState(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const sections = raw.sections;
  if (!sections || typeof sections !== 'object') return undefined;
  if (!('balance' in sections) && !('workStatus' in sections)) return undefined;
  const work = sections.workStatus?.data;
  return {
    ok: true,
    dialect: 'desk7340',
    petId: 'main',
    displayName: '蓝毛小女仆',
    // 0.3.8 的「工作状态」：她（DSH）在思考/干活时这里会有值。
    // 只读来看，不驱动任何动画 —— 用户明确要求桌宠别跟着 DSH 的状态演。
    workStatus: work && typeof work === 'object' ? { state: work.state ?? null, task: work.task ?? null } : null
  };
}

/**
 * 从一池动作里按权重挑一个。池子两种写法都收：
 *   ['eat', 'boba']                    —— 等权
 *   [{ mode:'eat', weight:3 }, ...]    —— 带权重
 * 空池 / 全是废条目 → null（调用方当「这次不做」处理，别抛）。
 * 挑的是**模式名**不是轨道名：只有声明过模式的轨道才点得动。
 */
export function pickAct(pool, rand = Math.random) {
  const list = [];
  for (const item of Array.isArray(pool) ? pool : []) {
    if (typeof item === 'string') {
      const mode = item.trim();
      if (mode) list.push({ mode, weight: 1 });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const mode = typeof item.mode === 'string' ? item.mode.trim() : '';
    if (!mode) continue;
    const w = Number(item.weight);
    list.push({ mode, weight: Number.isFinite(w) && w > 0 ? w : 1 });
  }
  if (!list.length) return null;
  const total = list.reduce((sum, x) => sum + x.weight, 0);
  let r = rand() * total;
  for (const x of list) {
    r -= x.weight;
    if (r < 0) return x.mode;
  }
  return list[list.length - 1].mode;  // rand() 恰好等于 1 的兜底
}

/**
 * 建一个桌宠连接。
 *
 * @param {object} opts
 * @param {object} [opts.conf]         petLinkConf() 的结果
 * @param {Function} [opts.fetchImpl]  fetch 兼容实现（单测里换成假的）
 * @param {Function} [opts.netstat]    async () => string，默认跑 `netstat -ano`
 * @param {Function} [opts.now]        () => ms
 * @param {Function} [opts.log]        (level, msg) => void
 */
export function createPetLink(opts = {}) {
  const conf = { ...PET_LINK_DEFAULTS, ...(opts.conf || {}) };
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const now = opts.now || (() => Date.now());
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const netstat = opts.netstat || defaultNetstat;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  let resolved = '';        // 已确认的 base
  let resolvedAt = 0;
  let dialect = '';         // 'desk7340' | 'linxin' —— 连上的到底是哪一代
  let deskPos = null;       // desk7340：她自己记住的归一化位置 {x, y}
  let lastError = '';       // 最近一次失败原因（health 里给出去，省得瞎猜）
  let lastCallAt = 0;
  let lastSnap = null;      // 最近一次读到的状态（位置 / 模式），health 与 /api/room 用
  let actTimer = null;      // 「做一下」的收手闹钟
  let walkSettleTimer = null; // 走路收尾的「500ms 后回待机」（见 clearActTimer 里的注释）
  let acting = null;        // { mode, until } —— 正在演的那一下
  // 走路的中断令牌：喊停 / 换动作时 +1，正在跑的接力循环看到变了就立刻收步。
  // 「给她掐断的权利」不能只在动作上成立 —— 走路是唯一会连续占用身体好几秒的行为。
  let walkToken = 0;
  let heldLockId = '';      // 当前持有的占用锁 id（空串 = 没锁，随机动作是活的）
  let lockExpiresAt = 0;    // 服务端给的过期时刻（只用于展示，续期由 ensureLock 负责）
  let idleEnsureAt = 0;     // 最近一次确认「随机链只剩待机」的时刻
  let idleEnsureChanged = false;  // 那一次是不是真的回写了配置（诊断用）

  /**
   * `pet` / `surface` / `lock` 三个查询参数的唯一拼法。
   *
   * `surface` 是 0.3.8 的必填项（漏了直接 400）；`lock` 只有在**我们真的拿着锁**时才带 ——
   * 没锁却带一个空的 lock= 会被当成「lockId 不匹配」反过来拒掉。
   */
  const petQuery = () => {
    let q = `pet=${encodeURIComponent(conf.deskPetId)}&surface=any`;
    if (heldLockId) q += `&lock=${encodeURIComponent(heldLockId)}`;
    return q;
  };

  const timeout = (ms) => {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), ms).unref?.();
    return ctl.signal;
  };

  const jsonFetch = async (url, init, ms) => {
    const res = await fetchImpl(url, { ...init, signal: timeout(ms) });
    const text = await res.text();
    let body;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 200) }; }
    return { status: res.status, ok: res.ok === true, body };
  };

  /** 问一句「你是桌宠吗」。答得出 pet.id + display 才算。 */
  const probeLinxin = async (base, ms) => {
    try {
      const r = await jsonFetch(base + '/api/pet/state', { method: 'GET' }, ms);
      const snap = normalizePetState(r.body);
      return snap ? { base, snap, dialect: 'linxin' } : undefined;
    } catch { return undefined; }
  };

  /** 问一句「你是 0.3.8 那只吗」。答得出 sections 才算。 */
  const probeDesk = async (base, ms) => {
    try {
      const r = await jsonFetch(base + '/dsh-pet-7340/state', { method: 'GET' }, ms);
      const snap = normalizeDeskState(r.body);
      return snap ? { base, snap, dialect: 'desk7340' } : undefined;
    } catch { return undefined; }
  };

  const probe = async (base, ms) => {
    const want = conf.backend;
    if (want === 'desk7340') return probeDesk(base, ms);
    if (want === 'linxin') return probeLinxin(base, ms);
    return (await probeDesk(base, ms)) || (await probeLinxin(base, ms));
  };

  const candidates = () => {
    if (conf.base && conf.base !== 'auto') return [conf.base];
    return [];
  };

  /** 找它。写死了就只验那一处；auto 就扫端口。找到记下来。 */
  async function discover() {
    if (!conf.enabled) {
      lastError = 'disabled';
      return { ok: false, error: 'disabled' };
    }
    const fixed = candidates();
    if (fixed.length) {
      const hit = await probe(fixed[0], conf.probeTimeoutMs);
      if (!hit) {
        lastError = 'fixed-base-unreachable';
        resolved = '';
        return { ok: false, error: lastError };
      }
      resolved = hit.base;
      resolvedAt = now();
      dialect = hit.dialect;
      return { ok: true, base: resolved, dialect, snap: hit.snap };
    }
    let ports;
    try { ports = parseListeningPorts(await netstat()).slice(0, conf.maxProbe); }
    catch (e) { lastError = 'netstat-failed'; return { ok: false, error: lastError, detail: String(e?.message || e) }; }
    if (!ports.length) { lastError = 'no-loopback-ports'; return { ok: false, error: lastError }; }

    const bases = ports.map((p) => `http://127.0.0.1:${p}`);
    for (let i = 0; i < bases.length; i += conf.concurrency) {
      const batch = bases.slice(i, i + conf.concurrency);
      const hits = await Promise.all(batch.map((b) => probe(b, conf.probeTimeoutMs)));
      const hit = hits.find(Boolean);
      if (hit) {
        resolved = hit.base;
        resolvedAt = now();
        dialect = hit.dialect;
        lastError = '';
        log('info', `she: 找到桌宠 ${hit.base}（${hit.snap.petId}·${dialect}）`);
        return { ok: true, base: resolved, dialect, snap: hit.snap };
      }
    }
    lastError = 'pet-not-found';
    resolved = '';
    return { ok: false, error: lastError, scanned: ports.length };
  }

  /** 拿一个可用的 base：缓存没过期就直接用，过期或空就重找。失败连原因一起回去。 */
  async function base() {
    if (resolved && now() - resolvedAt < conf.cacheMs) return { ok: true, base: resolved };
    const d = await discover();
    if (d.ok) return { ok: true, base: resolved };
    return { ok: false, error: d.error, scanned: d.scanned, detail: d.detail };
  }

  /** 调一条桌宠接口。失败把 status/error 原样带回去，别吞。 */
  async function call(pathname, init = {}, ms = conf.callTimeoutMs) {
    const b = await base();
    if (!b.ok) return { ok: false, error: b.error || lastError || 'pet-unreachable' };
    const url = b.base + pathname;
    try {
      const r = await jsonFetch(url, init, ms);
      lastCallAt = now();
      if (!r.ok) {
        // 端口换了 / 进程重启：下一次调用重新找，但这一次如实报错。
        if (r.status === 404 || r.status === 502 || r.status === 503) { resolved = ''; }
        const reason = r.body && typeof r.body === 'object'
          ? (r.body.error ?? r.body.message ?? `http-${r.status}`)
          : `http-${r.status}`;
        return { ok: false, error: String(reason), status: r.status, body: r.body };
      }
      return { ok: true, status: r.status, body: r.body };
    } catch (e) {
      // 连不上就等于「它不在了」，别继续拿旧端口撞墙。
      resolved = '';
      lastError = 'call-failed';
      return { ok: false, error: 'call-failed', detail: String(e?.message || e) };
    }
  }

  /**
   * 待机静止：拿住 / 续期 0.3.8 的「占用锁」。
   *
   * 锁在的时候客户端会 stopMove + pause 当前视频帧，随机动作链整条停摆 ——
   * 屏幕上那只就真的一动不动。我们自己的点播（anim / position）带上 lock=<id> 照样能播，
   * 所以「没人驱动就定住，有人驱动才动」这件事是插件原生支持的，不用改它的包。
   *
   * acquire 的返回值有三种要分开对待：
   *   · ok:true                       —— 拿到 / 续期成功；
   *   · reason:'locked'               —— 别人（或者上一次的我们）正拿着，别硬抢；
   *   · reason:'lock-lost'            —— 手里的 id 已经失效（TTL 过了 / 被点了一下 force 放了），
   *                                      清掉再**新建一把**，这是最常见的自愈路径。
   */
  const ensureLock = async () => {
    if (!conf.lock.enabled) return { ok: false, error: 'disabled' };
    // 先探一次再说：dialect 是探测时才知道的，开机第一次调用时它还是空的。
    const found = await discover();
    if (!found?.ok) return { ok: false, error: found?.error || 'pet-not-found' };
    if (dialect !== 'desk7340') return { ok: false, error: 'not-supported' };
    const q = `pet=${encodeURIComponent(conf.deskPetId)}&surface=any`;
    const take = (withId) => post(
      `/dsh-pet-7340/lock?${q}`,
      withId ? { lockId: withId, ttl: conf.lock.ttlSec } : { ttl: conf.lock.ttlSec },
      conf.callTimeoutMs
    );
    let r = await take(heldLockId || '');
    if (r.ok && r.body?.ok === true) {
      heldLockId = String(r.body.lockId || conf.lock.id);
      lockExpiresAt = Number(r.body.expiresAt) || 0;
      return { ok: true, lockId: heldLockId, expiresAt: lockExpiresAt, renewed: Boolean(r.body.petId) };
    }
    const reason = r.body?.reason || r.error || 'lock-failed';
    if (heldLockId && reason === 'lock-lost') {
      heldLockId = '';
      lockExpiresAt = 0;
      r = await take('');
      if (r.ok && r.body?.ok === true) {
        heldLockId = String(r.body.lockId || conf.lock.id);
        lockExpiresAt = Number(r.body.expiresAt) || 0;
        return { ok: true, lockId: heldLockId, expiresAt: lockExpiresAt, reacquired: true };
      }
      return { ok: false, error: r.body?.reason || r.error || 'lock-failed', detail: r.body?.message };
    }
    // locked：别人正拿着。把本地当成没锁，下一次再来。
    if (reason === 'locked') heldLockId = '';
    return { ok: false, error: reason, expiresAt: Number(r.body?.expiresAt) || 0, detail: r.body?.message };
  };

  /**
   * 主动放锁（收工 / 退出时用；平时让它一直持着就是「待机静止」）。
   *
   * 2026-11-19：多了 `force`。锁是**插件进程**里的一份租约（TTL 1 小时），
   * 房间服务重启不会把它带走 —— 新进程手里没有 lockId，`release` 也认不出来。
   * 于是「从锁死口径切到自然待机」时，她会继续被按在那一帧，看起来像没改。
   * force 会先去 state 里把当前 lockId 读出来，再按那个 id 放。
   */
  const releaseLock = async (opts = {}) => {
    const force = opts.force === true;
    let id = heldLockId;
    if (!id && force) {
      // 先看看 state 里有没有 lockId；有就带着它放（干净），没有就走 force 分支。
      const found = await discover();
      if (found?.ok && dialect === 'desk7340') {
        const st = await call('/dsh-pet-7340/state', { method: 'GET' }, conf.probeTimeoutMs).catch(() => null);
        const leaf = st?.body?.pets?.[conf.deskPetId] || st?.body?.pets?.main;
        const data = leaf?.lock?.data;
        if (data?.locked === true && data.lockId) id = String(data.lockId);
      }
    }
    if (!id && !force) return { ok: true, released: false };
    const q = `pet=${encodeURIComponent(conf.deskPetId)}`;
    const body = id ? { lockId: id, force } : { force: true };
    const r = await post(`/dsh-pet-7340/lock/release?${q}`, body, conf.callTimeoutMs);
    heldLockId = '';
    lockExpiresAt = 0;
    return { ok: r.ok, released: true, lockId: id || null, forced: force && !id, body: r.body };
  };

  /**
   * 她最近一句碎碎念。
   *
   * 0.3.8 把碎碎念写进 `pets.<id>.say`（带 counter），插件自己定时生成的那几句也一样 ——
   * 所以房间不用去猜、也不用自己调模型，读这个叶子就行。counter 变了就是新的一句。
   */
  const say = async () => {
    if (dialect !== 'desk7340') return null;
    const found = await discover();
    if (!found?.ok) return null;
    const r = await call('/dsh-pet-7340/state', { method: 'GET' }, conf.probeTimeoutMs);
    const pets = r.body?.pets && typeof r.body.pets === 'object' ? r.body.pets : {};
    const leaf = pets[conf.deskPetId] || pets.main;
    const s = leaf?.say;
    if (!s || !Number.isFinite(Number(s.counter))) return null;
    return {
      counter: Number(s.counter),
      text: String(s.data?.text || '').trim(),
      image: s.data?.image ? String(s.data.image) : null
    };
  };

  /**
   * 让她开口：把一句话直接写进头顶那个气泡（和碎碎念同一个框），**不经过模型**。
   *
   * 为什么是 broadcast 而不是 whisper：whisper 会先让模型生成一句，我们要的是原话 ——
   * QQ 里他发的那句、她回的那句，一个字都不许改。broadcast 就是「照这个字显示」。
   *
   * 几个坑：
   *   - 默认会连带播一下 `animations.events.whisper` 里的动作（她要「说」就得动），
   *     但她现在待机是被锁定住的，每次来消息都抖一下等于变相乱动 —— 所以默认 `anim:false`；
   *   - 它同样受占用锁管，必须带 `?lock=`（petQuery 已经带上了）；
   *   - `duration:0` 是「只放动画、不出气泡」，所以传 0 等于什么都没显示，这里直接不收。
   */
  const bubble = async (text, options = {}) => {
    const body = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!body) return { ok: false, error: 'empty-text' };
    if (conf.bubble.enabled === false) return { ok: false, error: 'disabled' };
    // 必须先 discover 再判 dialect：开机第一次 dialect 还是空的，先判会永远 not-supported。
    const found = await discover();
    if (!found?.ok) return { ok: false, error: found?.error || 'pet-not-found' };
    if (dialect !== 'desk7340') return { ok: false, error: 'not-supported' };
    // 太长的一句话在气泡里会撑满半屏：按字数给时长，同时两头都夹住。
    const ms = Number(options.duration);
    const fallback = Math.max(conf.bubble.minMs, Math.min(conf.bubble.maxMs, body.length * conf.bubble.perCharMs));
    const payload = {
      text: body,
      duration: Number.isFinite(ms) && ms > 0 ? Math.round(ms) : Math.round(fallback),
      anim: options.anim === true || (options.anim !== false && conf.bubble.anim === true)
    };
    const r = await post(`/dsh-pet-7340/broadcast?${petQuery()}`, payload);
    return r.ok
      ? { ok: true, text: body, duration: payload.duration, anim: payload.anim }
      : { ok: false, error: String(r.body?.reason || r.error || 'bubble-failed'), detail: r.body?.message };
  };

  /**
   * 手动叫她说一句碎碎念（走插件自己那套人设 + 模型，和自动排程同一路径）。
   *
   * 为什么不让插件自己定时：它一冒话就会盖掉刚显示的 QQ 消息。改由 serve 在
   * 「安静够久」的时候叫一次，消息优先，谁也不打断谁。
   */
  const whisper = async () => {
    const found = await discover();
    if (!found?.ok) return { ok: false, error: found?.error || 'pet-not-found' };
    if (dialect !== 'desk7340') return { ok: false, error: 'not-supported' };
    // 生成一句话要调模型，比普通动作慢得多；超时也别把连接吊死。
    const r = await post(`/dsh-pet-7340/whisper?${petQuery()}`, {}, 20_000);
    if (!r.ok) return { ok: false, error: String(r.body?.reason || r.error || 'whisper-failed') };
    return { ok: true, text: String(r.body?.text || '').trim(), image: r.body?.image ? String(r.body.image) : null };
  };

  /**
   * 动作端点：POST 一律走这里。
   *
   * 桌宠的失败有两种写法 —— HTTP 4xx，以及 **HTTP 200 + {ok:false,error}**
   * （实测：`unknown-mode` 就是后者）。只认状态码会把「她没动」记成「她动了」，
   * 所以这里把 body.ok === false 也翻成失败，两种都收口成同一个 {ok,error}。
   */
  const post = async (pathname, body, ms) => {
    const r = await call(pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {})
    }, ms);
    if (r.ok && r.body && typeof r.body === 'object' && r.body.ok === false) {
      return { ok: false, error: String(r.body.error ?? 'pet-refused'), status: r.status, body: r.body };
    }
    return r;
  };

  /** 真正拨模式的那一下（mode / act / stopAct 都走这里）。 */
  const setMode = async (name) => {
    if (dialect === 'desk7340') {
      // 0.3.8 没有「进/出模式」，只有「播一个动画，播完自己回待机」。
      // 收手（null）不能什么都不做：锁在的时候它不会自己回待机，会停在这段动作的最后一帧。
      // 所以收手 = 播一下中立待机姿势（rest）。
      if (name === undefined || name === null) return rest();
      const anim = conf.actMap[name] || name;
      const r = await call(`/dsh-pet-7340/anim?${petQuery()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: anim })
      });
      if (!r.ok) return r;
      // 它的失败写法是 200 + {ok:false, reason, message}（reason 不是 error）。
      if (r.body && r.body.ok === false) {
        return { ok: false, error: String(r.body.reason || 'unknown-animation'), detail: r.body.message, body: r.body };
      }
      lastSnap = { ...(lastSnap || { right: null, bottom: null, visible: true, animation: null }), mode: name, animation: anim };
      return { ok: true, mode: name, animation: anim, body: r.body };
    }
    const r = await post('/api/pet/gameplay/mode', { mode: name === undefined ? null : name });
    if (!r.ok) return r;
    const mode = r.body?.view?.mode ?? null;
    // 换模式也顺手记进快照：/api/room 的 pet.mode 靠它说「她此刻在干嘛」，
    // 只在 state() 里更新的话，出门头几秒会一直报「没在演什么」。
    lastSnap = { ...(lastSnap || { right: null, bottom: null, visible: true, animation: null }), mode };
    return { ok: true, mode, body: r.body };
  };

  /**
   * 回到中立待机姿势（0.3.8 专用）。
   *
   * 拿着占用锁的时候，客户端不再自己回待机 —— 一段动作播完就停在最后一帧。
   * 招手停在半举的手、走路停在迈步那一下，看起来像卡住了。所以每段驱动结束都主动
   * 播一下 idle 池里那条（petLink.idleAnim），它播完定住，正好就是「站着不动」。
   */
  const rest = async () => {
    if (dialect !== 'desk7340') return setMode(null);
    const b = await base();
    if (!b.ok) return { ok: false, error: b.error || 'pet-unreachable' };
    const name = conf.idleAnim;
    const r = await post(`/dsh-pet-7340/anim?${petQuery()}`, { name });
    const ok = r.ok && !(r.body && r.body.ok === false);
    if (!ok) return { ok: false, error: String(r.body?.reason || r.body?.error || r.error || 'rest-failed'), body: r.body };
    lastSnap = { ...(lastSnap || { right: null, bottom: null, visible: true }), mode: null, animation: name };
    return { ok: true, animation: name, body: r.body };
  };

  /**
   * 自然待机的自愈：确认插件那边「随机链只剩待机」。
   *
   * 为什么需要这一段：0.3.8 的 animationWeights 属于**条目级**字段（跟素材根绑定），
   * `/config` 的 PUT 有白名单，会把它丢掉；而且设置页一保存就整份重建 main-config.jsonc。
   * 我们只能直接写那个文件（写进去是合法的 —— readAllConfig 的 topFieldValid 认这个键），
   * 写完 `POST /reload` 让桌面 Helper 重启、重新拉配置。
   *
   * 只在「真的不一样」时才动文件和重启，所以平时一次 GET 就结束。
   */
  const ensureIdle = async () => {
    if (conf.idle.mode !== 'weights') return { ok: true, changed: false, skipped: conf.idle.mode };
    const found = await discover();
    if (!found?.ok) return { ok: false, error: found?.error || 'pet-not-found' };
    if (dialect !== 'desk7340') return { ok: false, error: 'not-supported' };

    const cur = await call('/dsh-pet-7340/config', { method: 'GET' }, conf.callTimeoutMs);
    if (!cur.ok) return { ok: false, error: cur.error || 'config-unreadable' };
    const want = conf.idle.weights;
    const got = cur.body?.main?.animationWeights || {};
    const same = Number(got.idle) === want.idle && Number(got.turn) === want.turn && Number(got.move) === want.move;
    idleEnsureAt = now();
    idleEnsureChanged = false;
    if (same) return { ok: true, changed: false, weights: want };

    const meta = await call('/dsh-pet-7340/config/meta', { method: 'GET' }, conf.callTimeoutMs);
    const file = meta.body?.user;
    if (!file) return { ok: false, error: 'no-config-path', before: got };
    try {
      // 惰性引入：这个模块本身要能纯逻辑跑单测（fs 只在真的要回写配置时才碰）。
      const fs = await import('node:fs');
      const raw = fs.readFileSync(file, 'utf8');
      const cfg = JSON.parse(raw);
      cfg.animationWeights = { ...want };
      // 保险：先留一份原件，配置写坏时人工能立刻退回去。
      try { fs.writeFileSync(`${file}.bak-idle-${Date.now()}`, raw); } catch { /* 备份失败不挡事 */ }
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
    } catch (error) {
      return { ok: false, error: 'config-write-failed', detail: String(error?.message || error), before: got };
    }
    // 客户端只在启动时读一次配置，改完必须让它重启一次才生效。
    await post('/dsh-pet-7340/reload', {}, conf.callTimeoutMs).catch(() => {});
    idleEnsureChanged = true;
    log('info', `she: 待机权重改回只留 idle（原来是 ${JSON.stringify(got)}），已重载桌宠`);
    return { ok: true, changed: true, before: got, weights: want };
  };

  const clearActTimer = () => {
    if (actTimer) {
      clearTimeout(actTimer);
      actTimer = null;
    }
    // 走路收尾那个「500ms 后回待机」也一起清。
    // 2026-11-21 实机踩到的：她走到落点（x=0.06）时人却站着 —— 位置到了，坐姿没了。
    // 原因是 walk 返回时挂了这个闹钟，serve 紧接着调 act 起了「蹲下」，
    // 500ms 后闹钟照样触发 rest()，把刚起的动作拽回站姿。
    // 位置是到了，画面是错的 —— 而她却会说「我躲好了」。
    if (walkSettleTimer) {
      clearTimeout(walkSettleTimer);
      walkSettleTimer = null;
    }
  };

  /**
   * 读她**此刻真的在哪**（0.3.8 的 `GET /pose`，客户端每帧上报的中心点）。
   *
   * 为什么不再只信 `/state` 里的 `position`：那是 `customPos`，只在一次位移**结束时**
   * 才提交。`line` 走的过程中它一直是旧的 —— 于是「走到一半被喊停」永远算错地方，
   * 也正是 2026-11-20「跑到一半卡一下、后半段平移」排查时发现的同一处数据源问题。
   */
  const readPose = async () => {
    // 开机第一次调用时 dialect 还是空的（它由 discover 填）。先问一句再判，
    // 否则「第一次读位置」永远返回 null —— 表现是点击感知刚开始那半分钟全是瞎的。
    if (!dialect) await discover();
    if (dialect !== 'desk7340') return null;
    const r = await call(`/dsh-pet-7340/pose?${petQuery()}`, { method: 'GET' }, conf.probeTimeoutMs).catch(() => null);
    const b = r?.ok ? r.body : null;
    const nx = Number(b?.x);
    const ny = Number(b?.y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
    deskPos = { x: nx, y: ny };
    return { x: nx, y: ny, facing: typeof b.facing === 'string' ? b.facing : null };
  };

  /**
   * 读她自己报的位置（先读实时 pose，读不到再退回 `/state` 的 customPos）。
   * 读不到就返回 null（不编一个位置出来）。读到就顺手把 deskPos 对齐 ——
   * 本地那份只是缓存，真身说的才算数。
   */
  const readPosition = async () => {
    if (!dialect) await discover();
    if (dialect !== 'desk7340') return null;
    const live = await readPose();
    if (live) return live;
    const r = await call('/dsh-pet-7340/state', { method: 'GET' }, conf.probeTimeoutMs).catch(() => null);
    const pos = r?.ok ? deskPositionOf(r.body, conf.deskPetId) : null;
    if (!pos) return null;
    deskPos = { x: pos.x, y: pos.y };
    return pos;
  };

  return {
    conf,
    /** 探测一次（外部想确认「桌宠在不在」时用）。 */
    discover,
    /** 待机静止：拿住 / 续期占用锁（锁在 = 随机动作停、当前帧冻结）。 */
    ensureLock,
    /** 自然待机：确认插件随机链只剩待机（不一样就回写配置并重载）。 */
    ensureIdle,
    /** 主动放锁（让她恢复自己乱动）。 */
    releaseLock,
    /** 她最近一句碎碎念（读 pets.<id>.say，counter 变了才是新的）。 */
    say,
    /** 把一句话写进她头顶的气泡（和碎碎念同一个框，不经过模型）。 */
    bubble,
    /** 叫她说一句碎碎念（走插件的人设 + 模型，手动触发）。 */
    whisper,
    /** 回中立待机姿势（一段动作播完、或者提前收手时用；锁在时必须显式收）。 */
    rest,
    /** 当前状态。认不出就当它不在。 */
    async state() {
      const b = await base();
      if (!b.ok) {
        return { ok: false, error: b.error || lastError || 'pet-unreachable', ...(b.scanned === undefined ? {} : { scanned: b.scanned }) };
      }
      if (dialect === 'desk7340') {
        const r = await call('/dsh-pet-7340/state', { method: 'GET' }, conf.probeTimeoutMs);
        if (!r.ok) return r;
        const snap = normalizeDeskState(r.body);
        if (!snap) return { ok: false, error: 'unreadable-state' };
        // 0.3.8 不告诉你显隐，但**位置是她自己报的**（pets.<id>.position.data）。
        // 2026-11-20：以前这里一律用本地记忆的 lastSnap.right，客户端自己漫游一段、
        // 或者被鼠标拖过之后，我们记的落点就跟真身对不上了 —— 再往左走就「卡住」
        // （代码以为还在 0.83，其实已经贴边）。现在每次读状态都以她报的位置为准。
        const pos = deskPositionOf(r.body, conf.deskPetId);
        if (pos) {
          deskPos = { x: pos.x, y: pos.y };
          lastSnap = { ...(lastSnap || { mode: null, visible: true, animation: null }), right: Math.round(pos.x * conf.walk.ratioPx) };
        }
        return {
          ...snap,
          visible: lastSnap?.visible ?? true,
          right: pos ? Math.round(pos.x * conf.walk.ratioPx) : (lastSnap?.right ?? null),
          bottom: null,
          animation: lastSnap?.animation ?? null,
          pos: pos ? { x: pos.x, y: pos.y } : (deskPos ? { x: deskPos.x, y: deskPos.y } : null),
          where: screenCornerOf(pos?.x ?? deskPos?.x, pos?.y ?? deskPos?.y) || null,
          base: b.base
        };
      }
      const r = await call('/api/pet/state', { method: 'GET' }, conf.probeTimeoutMs);
      if (!r.ok) return r;
      const snap = normalizePetState(r.body);
      if (!snap) return { ok: false, error: 'unreadable-state' };
      lastSnap = snap;
      return { ...snap, base: b.base };
    },
    /** 让她出现在桌面上 / 收回去。 */
    async show(visible = true) {
      if (dialect === 'desk7340') {
        // 0.3.8 的显隐是四档 display：web / desktop / both / none。
        const r = await post('/dsh-pet-7340/pet-display', {
          id: conf.deskPetId, display: visible === true ? 'both' : 'none'
        });
        if (!r.ok) return r;
        const prev = lastSnap || { mode: null, right: null, bottom: null, animation: null };
        lastSnap = { ...prev, visible: visible === true };
        return { ok: true, visible: visible === true, body: r.body };
      }
      const r = await post('/api/pet/set-visible', { visible: visible === true });
      if (!r.ok) return r;
      // 桌宠回执里带着位置，顺手更新快照。
      // 不更新的话，/api/health 会一直报出门前的那个 visible:false ——
      // 她那边读到「我还在桌面上吗？没有」，正是「她说接入了、看起来却什么都没发生」的来处。
      // visible 以刚下的这条令为准（回执可能是上一次的旧值），位置才采信回执。
      const display = r.body?.display;
      const prev = lastSnap || { mode: null, right: null, bottom: null, animation: null };
      lastSnap = {
        ...prev,
        visible: visible === true,
        right: Number.isFinite(Number(display?.right)) ? Number(display.right) : prev.right ?? null,
        bottom: Number.isFinite(Number(display?.bottom)) ? Number(display.bottom) : prev.bottom ?? null
      };
      return { ok: true, visible: visible === true, body: r.body };
    },
    hide() { return this.show(false); },
    /**
     * 进 / 出某个模式（null = 退出来）。
     * 只有清单里声明过的模式名才认；`unknown-mode` 是桌宠说的，不是我们编的。
     */
    mode(name) {
      clearActTimer();
      acting = null;
      return setMode(name);
    },
    /**
     * 「做一下」：进某个模式、按住 holdMs、自己退出来。
     *
     * 为什么必须自己退：loop:false 的轨道（eat/boba/wave…）本来会 fallback 回 idle，
     * 但模式还持着，客户端会卡在那条轨道的最后一帧。退出来她才真的是「做完了」。
     * 新的 act 会把上一段收手闹钟清掉，不会两段动作叠着演。
     *
     * 2026-11-20：默认按住时长从 4200 改成**片段全长**（conf.act.holdMs = 10042）。
     * 用户原话「它的每个动作只做一点点，马上就被掐断了」—— 每条轨道都是 10.042 秒，
     * 4.2 秒收手等于每段只给 42%。现在让它自己演完，收手闹钟只负责「演完回待机」；
     * 真要提前打断，只有人真的喊停（新动作 / stopAct）这一条路 —— 那才是掐断权。
     */
    async act(name, holdMs = conf.act.holdMs) {
      const ms = Number.isFinite(Number(holdMs)) && Number(holdMs) > 0 ? Math.round(Number(holdMs)) : conf.act.holdMs;
      clearActTimer();
      acting = null;
      const r = await setMode(name);
      if (!r.ok) return r;
      acting = { mode: r.mode ?? name, until: now() + ms };
      // 收手闹钟 = 按住时长 + 一点点余量（演到最后一帧再回待机，别在半帧上切）。
      // 余量按比例给（最多 act.tailMs）：短片段的显式 hold 不该被它拖长。
      const tail = Math.min(Math.max(0, conf.act.tailMs), Math.round(ms * 0.05));
      actTimer = setTimeout(() => {
        actTimer = null;
        acting = null;
        void setMode(null).catch(() => {});
      }, ms + tail);
      actTimer.unref?.();
      return { ok: true, mode: acting.mode, holdMs: ms, until: acting.until, clipMs: conf.walk.clipMs };
    },
    /** 提前收手，回默认。走路跑到半路也在这里停住（不再把剩下几秒走完）。 */
    stopAct() {
      clearActTimer();
      acting = null;
      walkToken += 1;               // 让正在跑的接力循环下一段就收
      return setMode(null);
    },
    /**
     * 走一段路（「往左边挪两步」）。
     *
     * 桌宠没有 walk 接口 —— 只有 set-config 的 right/bottom（瞬间摆位）。
     * 所以这里用「按住走路动画 + 分小步改位置」拼：每步 stepPx，间隔 stepMs，
     * 一步一挪，配合 run-left / run-right 轨道看起来就是走过去的。
     * 位置是 right（距窗口右边），**往左走 = right 变大**。
     *
     * 失败语义：
     *   · 读不到位置 → no-position（不假装走成了）
     *   · 走路模式不存在 → 仍然挪位置，但 modeError 里如实写明「没有走路动画」
     *   · 中途某一步被桌宠拒了 → 立刻停手，把已经走了多少一起回去
     */
    /**
     * 读她自己报的位置（0.3.8 的 `/state` → `pets.<id>.position.data`）。
     * 读不到就返回 null（不编一个位置出来）。读到就顺手把 deskPos 对齐 ——
     * 本地那份只是缓存，真身说的才算数。
     */
    readPosition,
    async walk(options = {}) {
      const direction = options.direction === 'right' ? 'right' : options.direction === 'left' ? 'left' : '';
      // 2026-11-21：除了「往左走两步」和「走到边」，还要能「走到那个位置」。
      // 「赖在他图标上」「躲到屏边」都是先有一个具体落点再坐下的 —— 只给方向走不准，
      // 而 place() 是滑过去的（没有跑动画面）。所以落点也走 walk 这一套：
      // 同一套分段接力、同一条中断令牌、同一份 pose 回读，只是目标从「方向 + 距离」换成「一个 x」。
      const wantToX = Number(options.toX);
      const hasToX = Number.isFinite(wantToX) && wantToX > 0 && wantToX < 1;
      if (!direction && !hasToX) return { ok: false, error: 'bad-direction' };
      const wantSteps = Math.round(Number(options.steps));
      const steps = Math.max(1, Math.min(conf.walk.maxSteps, Number.isFinite(wantSteps) && wantSteps > 0 ? wantSteps : 2));

      // ── 大只那只（0.3.8）：position 的 line 模式 + 走路动画，分段推进。
      //
      // 2026-11-19 用户原话：「降低移动速度，取消瞬移，实现带跑动/行走动画的平滑位移」。
      // 旧的写法有两个毛病：
      //   ① 速度是按「一步 840ms」拍的，2 步 300px → 357px/s，屏幕上就是滑过去；
      //   ② 走路动画只起一次，位移早就结束了动画还在原地迈腿（或反过来）。
      // 现在照插件的 moves 语义（assets/config.jsonc 的 leadSec/tailSec + 匀速位移）：
      //   起动画 → 等 leadMs（原地预备）→ line 匀速走 cyclePx → 等 tailMs（原地收步）
      // 一「步」按像素算（stepPx），速度按 px/s 算，跟素材快慢无关。
      if (dialect === 'desk7340') {
        const W = conf.walk;
        const PX_PER_RATIO = W.ratioPx;
        const edge = Math.min(0.3, Math.max(0.01, Number(W.edgeX) || 0.06));
        const lo = edge;
        const hi = 1 - edge;

        clearActTimer();
        acting = null;
        const myWalk = ++walkToken;

        // 起点以她**此刻真的在哪**为准（pose 是客户端每帧上报的，line 走到一半也准）。
        const live = await readPosition();
        const x = live ? live.x : (Number.isFinite(deskPos?.x) ? deskPos.x : 0.9);
        const y = live ? live.y : (Number.isFinite(deskPos?.y) ? deskPos.y : 0.23);
        const fromPx = Math.round(x * PX_PER_RATIO);

        // 有落点时，往哪边走由「落点在左还是在右」决定 —— 不劳上层再算一次方向。
        const sign = hasToX ? (wantToX < x ? -1 : 1) : (direction === 'left' ? -1 : 1);
        const dir = direction || (sign < 0 ? 'left' : 'right');

        // 「已经在目标上」：有落点就比落点，没落点才比边界。
        const alreadyAtEdge = hasToX
          ? Math.abs(x - Math.min(hi, Math.max(lo, wantToX))) * PX_PER_RATIO <= 12
          : (sign < 0 ? x <= lo + 1e-6 : x >= hi - 1e-6);
        if (alreadyAtEdge) {
          // 已经在边上了：不播走路动画、不假装走了两步，直接如实回答。
          return {
            ok: true, direction: dir, steps: 0, from: fromPx, to: fromPx, movedPx: 0,
            cycles: 0, elapsedMs: 0, stoppedBy: 'edge', arrived: true,
            atEdge: hasToX ? (x <= lo + 1e-6 || x >= hi - 1e-6) : true,
            mode: null, modeError: null, where: screenCornerOf(x, y)
          };
        }

        const toEdge = options.toEdge === true;
        const stepPx = Math.max(20, Math.min(600, Math.round(Number(options.stepPx) || W.stepPx)));
        const wantPx = stepPx * steps;
        const targetX = hasToX
          ? Math.min(hi, Math.max(lo, wantToX))
          : (toEdge
            ? (sign < 0 ? lo : hi)
            : Math.min(hi, Math.max(lo, x + sign * (wantPx / PX_PER_RATIO))));
        const totalPx = Math.abs(targetX - x) * PX_PER_RATIO;
        if (totalPx < 1) {
          return {
            ok: true, direction: dir, steps: 0, from: fromPx, to: fromPx, movedPx: 0,
            cycles: 0, elapsedMs: 0, stoppedBy: 'edge', arrived: true,
            atEdge: x <= lo + 1e-6 || x >= hi - 1e-6,
            mode: null, modeError: null, where: screenCornerOf(x, y)
          };
        }

        // 一次位移的时长：按跑的均速算，封顶在「动画里她真的在跑」的那段窗口（travelCapMs）。
        //
        // 2026-11-20 用户原话：「跑步后半段全是平移，而不是跑动；而且跑到一半会卡一下。」
        // 旧写法每 260px 分一段、段间站 500ms 收步，而动画只起一次 —— 10 秒后动画自己
        // 回待机，剩下的路就是纯位置插值（平移）；段间那 500ms 就是「卡一下」。
        // 现在：一段路只有**一次** line 位移，中途不停；时长压在动画窗口内，
        // 全程都有跑动画面。路太长就提速（上限 maxSpeedPxPerSec），不把位移拖出窗口。
        const capMs = W.travelCapMs;
        const travelMs = Math.round(Math.max(W.minMs, Math.min(capMs, (totalPx / W.speedPxPerSec) * 1000)));
        const maxPx = (W.maxSpeedPxPerSec * travelMs) / 1000;
        let reachX = targetX;
        if (totalPx > maxPx) {
          reachX = Math.min(hi, Math.max(lo, x + sign * (maxPx / PX_PER_RATIO)));
        }
        const runPx = Math.abs(reachX - x) * PX_PER_RATIO;

        const animName = conf.actMap[dir === 'left' ? 'walk-left' : 'walk-right'] || W.anim;
        const petQ = petQuery();
        const animRes = await post(`/dsh-pet-7340/anim?${petQ}`, { name: animName, facing: dir });
        const animOk = animRes.ok && !(animRes.body && animRes.body.ok === false);
        const modeError = animOk ? null : (animRes.error || animRes.body?.reason || 'walk-anim-missing');

        // 钉住位置：走路动画在插件的 moves 组里，客户端会自作主张先走 120~320px
        // （tryMove 按动画时间轴推位移），和我们要的 line 是两套驱动，一帧写两次 left/top。
        // 用 instant 钉回原处 —— applyPositionCue 内部会 stopMove()，把那份计划掐掉。
        // 钉三次是因为「动画加载完」的时刻不好猜：0ms / 250ms / 750ms 覆盖全程。
        let pinnedX = x;
        let pinnedY = y;
        for (const wait of [0, 250, 500]) {
          if (wait) await sleep(wait);
          const p = await readPose().catch(() => null);
          pinnedX = p ? p.x : x;
          pinnedY = p ? p.y : y;
          await post(`/dsh-pet-7340/position?${petQ}`, {
            x: Number(pinnedX.toFixed(5)), y: Number(pinnedY.toFixed(4)), mode: 'instant'
          });
          deskPos = { x: pinnedX, y: pinnedY };
        }
        // 钉位本身花掉约 750ms；动画开头是正面转身（leadMs），那段人不该走。
        const leadLeft = Math.max(0, W.leadMs - 750);
        if (leadLeft) await sleep(leadLeft);

        const started = Date.now();
        // ── 位移：按时间线切成小段接力，段与段之间不停。
        //
        // 为什么不是「一次 line 走到底」：
        // 2026-11-20 实测（直接问她的 /pose）—— 一次 6.2 秒的 line，客户端走到第 4.3 秒
        // 就停了，后面 1.7 秒一动不动，而我们这边还以为走完了 1700px。
        // 客户端里任何一次动画切换（气泡、待机回写、插件自己的随机链）都会 `stopMove()` →
        // `stopPosFollow()`，正在跑的 line 当场失效；窗口被遮一下 rAF 也会停。
        // 所以整段路不能指望「一个 rAF 从头跑到尾」：切成 ~300ms 的小段接力，
        // 被掐掉最多丢一段，下一段立刻接着走 —— 屏幕上就是连续的跑，段间没有停顿。
        //
        // 关键：**按绝对时间线排**（第 i 段在 t0 + i*segMs 结束），不是「发完再 sleep」。
        // 后者会把每次请求的往返都加到总时长上：实测 33 段多花了 4 秒，整段被拖到 10 秒，
        // 动画 10 秒就播完了 —— 后半段又变成平移（正是用户这次抱怨的现象）。
        const segMs = Math.round(Math.max(160, Math.min(400, Number(W.segMs) || 300)));
        const segCount = Math.max(1, Math.round(travelMs / segMs));
        const segDur = travelMs / segCount;
        const t0 = Date.now();
        let segs = 0;
        let sentX = x;
        for (let i = 1; i <= segCount; i += 1) {
          if (myWalk !== walkToken) break;    // 被喊停了：收步，别再往前走
          const at = t0 + Math.round(i * segDur);
          const target = x + sign * (runPx * (i / segCount)) / PX_PER_RATIO;
          const step = await post(`/dsh-pet-7340/position?${petQ}`, {
            x: Number(Math.min(hi, Math.max(lo, target)).toFixed(5)), y: Number(y.toFixed(4)),
            mode: 'line', duration: Math.round(segDur)
          });
          if (!step.ok) break;
          segs += 1;
          sentX = target;
          const left = at - Date.now();
          if (left > 0) await sleep(left);
        }

        // 被喊停：不补位、不算「到边」，就停在她现在站的地方。
        // 2026-11-20 实机踩到：打断后仍然跑「收尾补齐」那一小步，把目标 0.06 用 240ms
        // 补了过去 —— 屏幕上是从屏幕中间**瞬移**到最左边，比卡住更吓人。
        const aborted = myWalk !== walkToken;

        // 跑完就停：500ms 后回待机。别停在第 7 秒那个「跑到一半定格」的帧上。
        // 这个闹钟存进 walkSettleTimer：serve 紧接着要 act（坐下/蹲下）时会先 clearActTimer，
        // 否则它会把她从刚坐下的姿势里拽起来。
        if (walkSettleTimer) clearTimeout(walkSettleTimer);
        walkSettleTimer = setTimeout(() => {
          walkSettleTimer = null;
          void rest().catch(() => {});
        }, aborted ? 0 : 500);
        walkSettleTimer.unref?.();

        // 以她自己报的位置收尾（不再用「我们发出去的目标」冒充结果）。
        // 多等一小会儿：最后一段的 line 刚发完，客户端还差一两帧才落位。
        await sleep(150);
        let endPose = await readPose().catch(() => null);
        // 小段接力会有几十像素的累积滞后（每段都要等客户端落位），最后补一小步走到点。
        // 不补的话：「走到最左边」会差 30~40px 停在前一格，然后被判定成「没到边」。
        if (!aborted && endPose && Math.abs(reachX - endPose.x) * PX_PER_RATIO > 12) {
          await post(`/dsh-pet-7340/position?${petQ}`, {
            x: Number(reachX.toFixed(5)), y: Number(y.toFixed(4)), mode: 'line', duration: 240
          });
          await sleep(280);
          endPose = (await readPose().catch(() => null)) || endPose;
        }
        const finalX = endPose ? endPose.x : curX;
        const endY = endPose ? endPose.y : y;
        deskPos = { x: finalX, y: endY };
        // ±30px 以内就算贴边：客户端最后一帧的取整、以及 0.06 那个「身体刚好贴边」的口径，
        // 差一两个像素不该被报成「没走到」。
        const edgeTol = Math.max(0.015, 40 / PX_PER_RATIO);
        const atEdge = sign < 0 ? finalX <= lo + edgeTol : finalX >= hi - edgeTol;
        // 落点模式：到了就是到了（±30px）。这一条是给「赖在某个位置」「躲到边上」用的 ——
        // 上层要拿它决定「坐下」还是「说没走到」，所以必须是回读出来的，不是发出去的那个数。
        const arrived = !aborted && Math.abs(finalX - targetX) * PX_PER_RATIO <= 30;
        const toPx = Math.round(finalX * PX_PER_RATIO);
        const realMoved = Math.round(Math.abs(finalX - x) * PX_PER_RATIO);
        lastSnap = { ...(lastSnap || { mode: null, visible: true, bottom: null }), right: toPx, animation: animName };
        return {
          ok: true,
          direction: dir,
          steps,
          from: fromPx,
          to: toPx,
          movedPx: realMoved,
          cycles: 1,
          segs,
          elapsedMs: Date.now() - started,
          speedPxPerSec: Math.round((realMoved / Math.max(1, Date.now() - started)) * 1000),
          // 'edge' = 到边了；'stuck' = 中途真的一动不动了（如实说，不冒充走到了）；
          // 'budget' = 一段只够走这么多（路太长，下一次接着走）
          stoppedBy: aborted
            ? 'stopped'
            : hasToX
              ? (arrived ? null : (Math.abs(reachX - finalX) * PX_PER_RATIO > 40 ? 'stuck' : 'budget'))
              : (atEdge ? 'edge' : (Math.abs(reachX - finalX) * PX_PER_RATIO > 40 ? 'stuck' : null)),
          atEdge,
          arrived,
          toX: hasToX ? targetX : null,
          where: screenCornerOf(finalX, endY),
          mode: animOk ? animName : null,
          modeError
        };
      }

      // 网页里那只（linxin）只有 right/bottom 像素、没有归一化落点：落点模式不接，
      // 如实回一句，别悄悄按方向走两步（那会让她以为站到了图标上）。
      if (hasToX) return { ok: false, error: 'to-x-not-supported' };

      const stepPx = Math.max(4, Math.min(120, Math.round(Number(options.stepPx) || conf.walk.stepPx)));
      const stepMs = Math.max(80, Math.min(2000, Math.round(Number(options.stepMs) || conf.walk.stepMs)));

      const snap = await this.state();
      if (!snap.ok) return snap;
      if (!Number.isFinite(Number(snap.right))) return { ok: false, error: 'no-position' };
      const from = Number(snap.right);
      const sign = direction === 'left' ? 1 : -1;      // right 越大越靠左
      const target = Math.max(0, from + sign * stepPx * steps);
      const mode = direction === 'left'
        ? (conf.walk.leftMode || 'walk-left')
        : (conf.walk.rightMode || 'walk-right');

      clearActTimer();
      acting = null;
      const entered = await setMode(mode);             // 没有这条模式也不致命，位置照样挪
      let at = from;
      for (let i = 1; i <= steps; i += 1) {
        await sleep(stepMs);
        const next = Math.round(from + (target - from) * (i / steps));
        const r = await post('/api/pet/set-config', { right: next });
        if (!r.ok) {
          void setMode(null).catch(() => {});
          return { ok: false, error: r.error || 'walk-failed', from, to: at, movedPx: Math.abs(at - from) };
        }
        at = next;
        lastSnap = { ...(lastSnap || snap), right: at };
      }
      void setMode(null).catch(() => {});
      return {
        ok: true,
        direction,
        steps,
        from,
        to: at,
        movedPx: Math.abs(at - from),
        mode: entered.ok ? mode : null,
        modeError: entered.ok ? null : entered.error || 'walk-mode-missing'
      };
    },
    /**
     * 摆到某个位置。
     *
     * 2026-11-19：默认不再是「一帧到位」。以前固定 `mode:'instant'`，屏幕上就是瞬移 ——
     * 用户原话「取消瞬移」。现在按 petLink.place 走：默认 line，按距离给时长（夹在
     * place.maxDurMs 以内，速度与走路同一套），看起来是她挪过去；真要立刻到位
     * （截图、对位置）显式传 `mode:'instant'`。
     */
    async place({ right, bottom, size, mode } = {}) {
      if (dialect === 'desk7340') {
        // 0.3.8 只认「中心点比例」。right/bottom 是距右边/下边的像素，先按屏幕尺寸折回去。
        const W = 2500, H = 1440;                 // 实测基准（1 个归一化单位 ≈ 2500px）
        const sz = Number.isFinite(Number(size)) ? Number(size) : 462;
        const x = Number.isFinite(Number(right)) ? (W - Number(right) - sz / 2) / W : (deskPos?.x ?? 0.9);
        const y = Number.isFinite(Number(bottom)) ? (H - Number(bottom) - sz / 2) / H : (deskPos?.y ?? 0.23);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'empty-place' };
        const tx = Math.max(0.02, Math.min(0.98, x));
        const ty = Math.max(0.02, Math.min(0.98, y));
        const how = ['line', 'spring', 'instant'].includes(mode) ? mode : conf.place.mode;
        const body = {
          x: Number(tx.toFixed(4)),
          y: Number(ty.toFixed(4)),
          mode: how
        };
        if (how === 'line') {
          // 距离 → 时长：跟走路同一套速度，唯一上限是 maxDurMs（横跨整屏也不会拖成半分钟）。
          const fromX = Number.isFinite(deskPos?.x) ? deskPos.x : tx;
          const fromY = Number.isFinite(deskPos?.y) ? deskPos.y : ty;
          const distPx = Math.hypot((tx - fromX) * W, (ty - fromY) * H);
          body.duration = Math.max(220, Math.min(conf.place.maxDurMs, Math.round(distPx / conf.walk.speedPxPerSec * 1000)));
        }
        const r = await post(`/dsh-pet-7340/position?${petQuery()}`, body);
        if (!r.ok) return r;
        deskPos = { x: tx, y: ty };
        lastSnap = { ...(lastSnap || { mode: null, visible: true, animation: null }), right: Number(right) || lastSnap?.right || null };
        return { ok: true, display: null, x: deskPos.x, y: deskPos.y, mode: how, durationMs: body.duration ?? null };
      }
      const patch = {};
      for (const [k, v] of Object.entries({ right, bottom, size })) {
        // null / '' / undefined 一律当「没给」：Number(null) 是 0，
        // 真写进去就把她贴到屏幕左边去了 —— 这种默认值比报错更难查。
        if (v === null || v === undefined || v === '') continue;
        if (Number.isFinite(Number(v))) patch[k] = Number(v);
      }
      if (!Object.keys(patch).length) return { ok: false, error: 'empty-place' };
      const r = await post('/api/pet/set-config', patch);
      if (!r.ok) return r;
      // 摆位回执同样带 display：快照跟着变，别让 /api/room 报旧位置。
      const display = r.body?.display;
      if (display && typeof display === 'object') {
        lastSnap = {
          ...(lastSnap || { mode: null, animation: null, visible: true }),
          right: Number.isFinite(Number(display.right)) ? Number(display.right) : lastSnap?.right ?? null,
          bottom: Number.isFinite(Number(display.bottom)) ? Number(display.bottom) : lastSnap?.bottom ?? null
        };
      }
      return { ok: true, display: display ?? null };
    },
    /** 摸一下 / 喂一口（她会给回应动画，等于「他被她注意到」）。 */
    async interact(kind = 'pet') {
      if (kind !== 'pet' && kind !== 'feed') return { ok: false, error: 'invalid-kind' };
      if (dialect === 'desk7340') {
        // 0.3.8 没有 interact 接口，但有「点击回应」那组动画 —— 摸她就是这个。
        const anim = kind === 'feed' ? (conf.actMap.feed || '大口吃零食') : (conf.actMap.pat || '点击回应-挠痒咯咯笑');
        const r = await setMode(kind === 'feed' ? 'feed' : 'pat');
        return r.ok ? { ok: true, body: { animation: anim } } : r;
      }
      const r = await post('/api/pet/interact', { kind });
      return r.ok ? { ok: true, body: r.body } : r;
    },
    /** 给 /api/health 用的一小段（永远同步返回，不发起网络）。 */
    status() {
      return {
        enabled: conf.enabled,
        base: resolved || null,
        dialect: dialect || null,   // desk7340 = 桌面上那只大的 / linxin = 网页里那只
        ageMs: resolved ? now() - resolvedAt : null,
        lastError: lastError || null,
        lastCallAt: lastCallAt || null,
        // 最近一次读到的身体状态：/api/room 要靠它判断「她在桌面上动没动」。
        snap: lastSnap
          ? { mode: lastSnap.mode, right: lastSnap.right, bottom: lastSnap.bottom, animation: lastSnap.animation, visible: lastSnap.visible }
          : null,
        acting: acting ? { mode: acting.mode, leftMs: Math.max(0, acting.until - now()) } : null,
        // 待机那把锁：held 为 false 就说明随机动作又活过来了（他点了一下 / TTL 过了），
        // serve 侧看到就再拿一次。expiresAt 是服务端给的，别拿它当本地判断用。
        lock: {
          enabled: conf.lock.enabled,
          held: Boolean(heldLockId),
          id: heldLockId || null,
          expiresAt: lockExpiresAt || null
        },
        // 待机口径（2026-11-19）：weights = 只让插件播自己的待机动画（自然呼吸，不拿锁）；
        // lock = 旧行为（拿锁冻住）；off = 放任随机演。serve 靠这个决定要不要去拿锁。
        idle: {
          mode: conf.idle.mode,
          anim: conf.idle.anim,
          weights: conf.idle.weights,
          lastEnsure: idleEnsureAt || null,
          lastEnsureChanged: Boolean(idleEnsureChanged)
        },
        place: { mode: conf.place.mode, maxDurMs: conf.place.maxDurMs },
        // 「她现在在他屏幕的哪儿」：比例是插件自己报的，方位是算出来的一句话。
        // 2026-11-20：以前只给 right 一个数，她只能猜，猜成「右下角」（其实在右上角）。
        pos: deskPos ? { x: deskPos.x, y: deskPos.y } : null,
        where: deskPos ? screenCornerOf(deskPos.x, deskPos.y) : null,
        act: { holdMs: conf.act.holdMs, clipMs: conf.walk.clipMs },
        walk: {
          stepPx: conf.walk.stepPx,
          speedPxPerSec: conf.walk.speedPxPerSec,
          maxSteps: conf.walk.maxSteps,
          budgetMs: conf.walk.budgetMs,
          edgeX: conf.walk.edgeX
        }
      };
    },
    /** 清掉缓存（配置改了就重找）。 */
    reset() {
      clearActTimer();
      acting = null;
      resolved = '';
      resolvedAt = 0;
      lastError = '';
    }
  };
}

/** 默认的端口来源：跑一次 netstat。失败返回空串（上层当「没有候选」处理）。 */
async function defaultNetstat() {
  try {
    const { execFile } = await import('node:child_process');
    return await new Promise((resolve) => {
      execFile('netstat', ['-ano'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    });
  } catch { return ''; }
}
