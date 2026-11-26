// 发消息前的门控（桥接侧）：真正发到 QQ 之前，先问一句房间「她这会儿能不能开口」。
//
// 用户 2026-11-18 定案的 A 方案。以前这条链路是倒的：她生成回复 → 桥直接发出去 →
// 发完才 noteOutboundPresence 告诉房间「她发过了」→ 房间再让她跑去拿手机。
// 永远是事后追认，于是「手机还没拿，消息发了」「手机放下了，消息才到」。
//
// 现在：发之前 POST {房间}/api/send-gate，房间按身体状态回答，必要时**等**她走到位
// （同时推她一把去拿手机）。规则由房间侧 send-gate.mjs 判，这边只负责「问 + 等 + 记」：
//   ① 移动 / 赶路一律不发；② 床上必须手机举到脸前；③ 看手机同理；④ 别处不强制手机。
//
// 三条硬边界（别让这道闸门变成新的卡死点）：
//   · 房间没开、连不上、返回乱七八糟 → **放行**。对话比演出重要。
//   · 房间等不到（超时）自己会放行；这边还有一层 fetch 超时兜底。
//   · 只拦她自己说话的那些发送（私聊 + 对话路径）。命令回执、错误提示、审批提示
//     这类系统消息不走这里，不然「桥接连不上房间」会连报错都发不出来。
//
// 可测：fetch / log / now 全部注入，单测不联网。

export const SHE_SEND_GATE_DEFAULTS = Object.freeze({
  enabled: true,
  waitMs: 12000,       // 最多等她这么久（房间侧同一个数；到点都放行）
  keys: ['private'],   // 只拦私聊：群里发言不该按「她在不在手机前」来卡
  cacheMs: 1200,       // 刚放行过就复用（一次回复拆成几条时不必每条都问）
  requestPadMs: 3000   // fetch 超时 = waitMs + 这个余量，别比房间先放弃
});

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export function sheSendGateConf(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const arr = Array.isArray(src.keys) && src.keys.length
    ? src.keys.map((k) => String(k)).filter(Boolean)
    : SHE_SEND_GATE_DEFAULTS.keys.slice();
  return {
    enabled: src.enabled !== false,
    waitMs: Math.max(0, num(src.waitMs, SHE_SEND_GATE_DEFAULTS.waitMs)),
    keys: arr,
    cacheMs: Math.max(0, num(src.cacheMs, SHE_SEND_GATE_DEFAULTS.cacheMs)),
    requestPadMs: Math.max(0, num(src.requestPadMs, SHE_SEND_GATE_DEFAULTS.requestPadMs))
  };
}

/**
 * @param {object} options
 *   conf      socialV2.sheRoom.sendGate（缺字段退回默认）
 *   roomUrl   演出页地址（和 sheRoom 用同一个）
 *   log / fetchImpl / nowImpl  注入
 */
export function createSheSendGate(options = {}) {
  const conf = sheSendGateConf(options.conf);
  const log = typeof options.log === 'function' ? options.log : () => {};
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : (...a) => globalThis.fetch(...a);
  const nowImpl = typeof options.nowImpl === 'function' ? options.nowImpl : () => Date.now();
  const roomUrl = String(options.roomUrl || 'http://127.0.0.1:8780').replace(/\/+$/, '');

  const okAt = new Map();   // key -> 上次放行的时刻（短缓存）
  const stats = { asks: 0, waits: 0, timeouts: 0, errors: 0, released: 0, last: null };

  function kindOf(key) {
    const s = String(key || '');
    const i = s.indexOf(':');
    return i > 0 ? s.slice(0, i) : '';
  }

  function note(result) {
    stats.last = result;
    return result;
  }

  /**
   * 该不该拦这个 key（不加锁、不发请求）。
   * 返回 null = 要问房间；否则返回一个「直接放行」的理由。
   */
  function skipReason(key) {
    if (!conf.enabled) return 'disabled';
    if (!conf.keys.includes(kindOf(key))) return 'not-private';
    const at = okAt.get(key) || 0;
    if (at && nowImpl() - at < conf.cacheMs) return 'recent';
    return null;
  }

  /**
   * 发送前问一次房间。永远 resolve，永远不抛 —— 最坏情况是放行。
   * @returns {{allow:boolean, code:string, waitedMs:number, skipped:string|null, error:string}}
   */
  async function beforeSend(key) {
    const skipped = skipReason(key);
    if (skipped) return note({ allow: true, code: skipped, skipped, waitedMs: 0, error: '', at: nowImpl() });

    stats.asks += 1;
    const started = nowImpl();
    let payload = null;
    let error = '';
    try {
      const response = await fetchImpl(`${roomUrl}/api/send-gate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ waitMs: conf.waitMs }),
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(conf.waitMs + conf.requestPadMs)
          : undefined
      });
      if (!response.ok) throw new Error(`房间返回 ${response.status}`);
      payload = await response.json().catch(() => null);
    } catch (err) {
      error = String(err?.message || err);
    }

    const waitedMs = nowImpl() - started;
    if (error || !payload) {
      // 房间没开 / 挂了 / 回了个看不懂的东西：放行，并记一行（不刷屏靠调用方限流）。
      stats.errors += 1;
      stats.released += 1;
      return note({ allow: true, code: 'no-room', skipped: null, waitedMs, error, at: nowImpl() });
    }

    const allow = payload.allow !== false;
    const code = String(payload.code || (allow ? 'ok' : 'blocked'));
    if (allow) {
      okAt.set(key, nowImpl());
      if (waitedMs >= 300) stats.waits += 1;
      else stats.released += 1;
    } else {
      // 房间说「等不到」（它自己也该放行了，走到这里说明对方明确说不能发）。
      stats.timeouts += 1;
      okAt.delete(key);
    }
    return note({
      allow, code, skipped: null, waitedMs, error: '',
      state: payload.state ?? null,
      timedOut: payload.timedOut === true,
      at: nowImpl()
    });
  }

  function snapshot() {
    return {
      enabled: conf.enabled, waitMs: conf.waitMs, keys: conf.keys.slice(),
      ...stats, last: stats.last
    };
  }

  return { beforeSend, snapshot, conf };
}
