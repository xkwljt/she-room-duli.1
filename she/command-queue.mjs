// 指令串行队列：一次只跑一条，跑完（或明确判超时）才轮到下一条。
//
// 为什么要有这层（2026-11-19 用户原话）：
//   「避免一次性列出或触发大量任务，新指令不应直接覆盖旧指令，应保留、排队或明确结束状态，
//    确保每次完整完成一个指令后再处理下一条。」
//
// 之前的样子：每条指令一进来就立刻 landText + 塞进演出的 inbox，互不等待。
// 她一口气说「去电脑、去看书、去窗边」，三条同一拍全发出去 —— 引擎那边虽然也有个
// pendingAction 队列，但它会**合并同一个目的地**、会**被回床指令清空**、排满了还会**丢**。
// 于是她看到的是「一口气列一堆」「中间那几条安静地消失了」「最后一件事干到一半被顶掉」。
//
// 这一层只管「顺序」，不管「做什么」：
//   · 只有队首是 running，其余都老老实实 pending；
//   · 每条都有明确的收尾：done / timeout / dropped（不会永远挂着）；
//   · 同样的内容正在排队就并进来，不重复排；
//   · 显式「停下类」指令可以清队，但会记下清了几条（有交代，不是静默覆盖）。
//
// 纯状态、无 IO、无定时器 —— 什么时候推进由调用方决定，方便单测。

const norm = (s) => String(s ?? '')
  .toLowerCase()
  .replace(/[\s，。！？、,.!?~～"'“”‘’()（）:：;；/\\|\n\r]+/g, '')
  .trim();

export const QUEUE_STATES = Object.freeze(['pending', 'running', 'done', 'timeout', 'dropped']);

/**
 * @param {object} opts
 * @param {number} [opts.max]   最多排多少条（含正在跑的那条）
 * @param {() => number} [opts.now]
 */
export function createCommandQueue({ max = 6, now = () => Date.now() } = {}) {
  const limit = Math.max(1, Math.round(Number(max) || 6));
  let seq = 0;
  const items = [];        // 只留还没收尾的（pending / running）
  const history = [];      // 最近收尾的，给诊断看（最多 20 条）

  const live = () => items.filter((i) => i.state === 'pending' || i.state === 'running');
  const running = () => items.find((i) => i.state === 'running') || null;
  const pending = () => items.filter((i) => i.state === 'pending');

  const remember = (item, state, extra = {}) => {
    history.push({
      id: item.id,
      text: item.text,
      state,
      at: item.at,
      endedAt: now(),
      tookMs: Math.max(0, now() - (item.startedAt || item.at)),
      ...extra
    });
    if (history.length > 20) history.shift();
  };

  const drop = (item, why, extra = {}) => {
    const i = items.indexOf(item);
    if (i >= 0) items.splice(i, 1);
    remember(item, 'dropped', { why, ...extra });
    return { id: item.id, state: 'dropped', why };
  };

  return {
    /**
     * 收一条指令。
     * 返回 { ok, id, state:'head'|'queued', position, ahead } 或 { ok:false, reason }。
     * `ahead` 是「前面还有几件要做」——调用方（桥接/她）能如实说「排在他后面」。
     */
    push(entry = {}) {
      const text = String(entry.text ?? '').trim();
      // 她自己按的「发布」不带一句话（text 为空），但它是实打实的一条动作，
      // 不能因为没字就被当成空指令踢掉。key 用固定的 'publish-artwork'：
      // 连着按两次会被并成一条，不会排成两条重复发布。
      const key = norm(text) || String(entry.type ?? '') || (entry.publish === true ? 'publish-artwork' : '');
      if (!key) return { ok: false, reason: 'empty' };
      const same = live().find((i) => i.key === key);
      if (same) {
        // 同一句话还在队里（她重复说了一遍）：并进原来那条，不重复排队。
        return { ok: true, id: same.id, state: same.state, position: items.indexOf(same) + 1, ahead: items.indexOf(same), duplicate: true };
      }
      if (live().length >= limit) {
        return { ok: false, reason: 'full', ahead: live().length, max: limit };
      }
      seq += 1;
      const item = {
        id: `c${seq}`,
        key,
        text,
        type: entry.type ?? null,
        task: entry.task ?? null,
        // 发布动作随条目一起走：landTextAsync 看到 publish 就只做这一件事。
        ...(entry.publish === true ? { publish: true } : {}),
        source: entry.source ?? 'she',
        at: now(),
        state: 'pending',
        startedAt: 0,
        result: null
      };
      items.push(item);
      const pos = items.length;                 // 1 = 马上就是他
      return { ok: true, id: item.id, state: pos === 1 ? 'head' : 'queued', position: pos, ahead: pos - 1 };
    },

    /** 取出队首并标成 running。已经有东西在跑时返回 null（绝不并行）。 */
    take() {
      if (running()) return null;
      const next = items.find((i) => i.state === 'pending');
      if (!next) return null;
      next.state = 'running';
      next.startedAt = now();
      return { ...next };
    },

    /** 记下这一条落地时发生了什么（只做诊断，不改状态）。 */
    note(id, result) {
      const item = items.find((i) => i.id === id);
      if (!item) return false;
      item.result = result ?? null;
      return true;
    },

    /** 收尾：state = done / timeout。收完自动从队列里摘掉。 */
    finish(id, state = 'done', extra = {}) {
      const item = items.find((i) => i.id === id);
      if (!item) return { ok: false, reason: 'unknown-id' };
      const i = items.indexOf(item);
      items.splice(i, 1);
      remember(item, state, extra);
      return { ok: true, id, state, tookMs: Math.max(0, now() - (item.startedAt || item.at)) };
    },

    /**
     * 清队（回床 / 睡着 / 掉线这类「她改主意了」）。
     * 正在跑的那条也一起收掉 —— 但会如实记成 dropped，不做静默覆盖。
     */
    clear(why = 'cleared') {
      const all = items.slice();
      items.length = 0;
      for (const item of all) remember(item, 'dropped', { why });
      return all.length;
    },

    /** 只清还没开始的，正在跑的留着跑完（比如「别去下一站了，这站做完就行」）。 */
    clearPending(why = 'cancelled') {
      const rest = pending();
      for (const item of rest) {
        const i = items.indexOf(item);
        if (i >= 0) items.splice(i, 1);
        remember(item, 'dropped', { why });
      }
      return rest.length;
    },

    /** 排队里的第一条（不看状态）。 */
    peek() {
      const item = items[0];
      return item ? { ...item } : null;
    },

    size: () => items.length,
    isRunning: () => Boolean(running()),
    list: () => items.map((i) => ({ id: i.id, text: i.text, state: i.state, at: i.at, result: i.state === 'running' ? null : i.result })),
    recent: (n = 8) => history.slice(-n),

    status() {
      return {
        size: items.length,
        max: limit,
        running: running() ? { id: running().id, text: running().text, startedAt: running().startedAt } : null,
        pending: pending().map((i) => ({ id: i.id, text: i.text })),
        recent: history.slice(-6)
      };
    },

    /** 单测用：把内部状态重置（不产出历史）。 */
    reset() {
      items.length = 0;
      history.length = 0;
      seq = 0;
    }
  };
}

/**
 * 「她动起来了吗」—— 判断这条指令有没有真的落到身体上。
 *
 * 为什么不能只看 busy：换段头一两秒 busy 还没置上，那时就判「做完了」等于抢跑，
 * 下一条立刻顶上来，她会一条都没走完就被催着改主意。
 * 只看时间也不行：走到一半就被判超时收尾，看起来就是「半路消失」。
 * 所以三个信号任一出现就算开工：忙起来了 / 手上有排着的动作 / 状态或片段换了一个。
 *
 * base 是**指令交下去那一刻**的诊断快照；页面那时没上报（刚打开）就只能是 null，
 * 这时退回只看 busy。
 *
 * @param {object|null} base  下发时的 pageDiag
 * @param {object|null} diag  当前 pageDiag
 */
export function sawMotion(base, diag) {
  if (!diag || typeof diag !== 'object') return false;
  if (diag.busy || diag.pending || diag.pendingPhone) return true;
  if (!base || typeof base !== 'object') return false;
  return (diag.state ?? null) !== (base.state ?? null)
    || (diag.clip ?? null) !== (base.clip ?? null);
}

/**
 * 「这条指令算不算做完了」的判定。
 *
 * 判据来自播放器自己报的事实（pageDiag）：不忙、没有排着的动作、没有待拿的手机，
 * 且已经落在目标状态上。没有页面（她出门了 / 页面关了）就没有这些事实 —— 那时退回
 * 一个短超时，绝不因为「看不见」就一直把队列堵住。
 */
export function judgeSettled({ diag, expected, startedAt, now, minHoldMs = 900, maxMs = 45000, graceMs = 1500 }) {
  const t = Number(now);
  const age = t - Number(startedAt);
  if (Number.isFinite(maxMs) && age > maxMs) return { settled: true, why: 'timeout', ok: false };
  if (!diag || typeof diag !== 'object') {
    return age > graceMs ? { settled: true, why: 'no-telemetry', ok: false } : { settled: false };
  }
  const busy = Boolean(diag.busy) || Boolean(diag.pending) || Boolean(diag.pendingPhone);
  if (busy) return { settled: false };
  if (expected && diag.state && diag.state !== expected) {
    // 还在路上（或者到了别处）：再看一眼，过了最短停留时间才算数。
    return { settled: false, waitingFor: expected };
  }
  return age >= minHoldMs ? { settled: true, why: 'arrived', ok: true } : { settled: false };
}
