// 上下文自动重置（2026-11-03）。钱是「每一步要重读的上下文 × 步数」花的：
// 会话一旦涨到几十万 token，她每发一条都要把整份重读好几遍，压缩只能压一时。
// 所以给她一个兜底：到点（dailyAt）或涨太大（maxContextTokens）且闲着（idleMs），
// 就把会话重置一次；两次之间至少隔 minIntervalMs，避免刚聊两句就失忆。
//
// 这里只做判断与节流，不碰 DSH：真正停止/归档旧会话由 bridge.js 的
// resetSessionContext() 完成（和控制台那个 /api/session/reset 是同一条路径）。
export const CONTEXT_RESET_DEFAULTS = Object.freeze({
  enabled: false,
  dailyAt: '05:00',
  maxContextTokens: 250000,
  idleMs: 600000,
  minIntervalMs: 21600000,
})

export function parseDailyAt(value) {
  const text = String(value ?? '').trim()
  const match = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null
  return { hour, minute }
}

// 取"最后一步"的上下文大小（cacheMiss + cacheHit = 这一步实际读进去的量）。
// 不是累加：累加会把 12 天的历史算成几千万，重置判据就没意义了。
export function lastStepContextTokens(text) {
  let last = 0
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed[0] !== '{') continue
    let row
    try { row = JSON.parse(trimmed) } catch { continue }
    if (row?.k !== 'turn') continue
    const miss = Number(row?.b?.cacheMiss)
    const hit = Number(row?.b?.cacheHit)
    if (!Number.isFinite(miss) || !Number.isFinite(hit)) continue
    last = Math.max(0, miss + hit)
  }
  return last
}

// 今天这次 dailyAt 到点的时刻（本地时区）。没配到点返回 0。
export function dailyOccurrence(now, dailyAt) {
  const at = parseDailyAt(dailyAt)
  if (!at) return 0
  const date = new Date(now)
  date.setHours(at.hour, at.minute, 0, 0)
  return date.getTime()
}

export function shouldReset({ now, cfg = {}, ctxTokens = 0, lastActiveAt = 0, lastResetAt = 0, busy = false }) {
  const conf = { ...CONTEXT_RESET_DEFAULTS, ...(cfg ?? {}) }
  if (conf.enabled !== true) return { reset: false, reason: 'disabled' }
  if (busy) return { reset: false, reason: 'busy' }
  const minIntervalMs = Math.max(0, Number(conf.minIntervalMs) || 0)
  if (minIntervalMs > 0 && now - Number(lastResetAt || 0) < minIntervalMs) return { reset: false, reason: 'too-soon' }
  const todayAt = dailyOccurrence(now, conf.dailyAt)
  if (todayAt && now >= todayAt && Number(lastResetAt || 0) < todayAt) return { reset: true, reason: 'daily' }
  const maxTokens = Math.max(0, Number(conf.maxContextTokens) || 0)
  const idleMs = Math.max(0, Number(conf.idleMs) || 0)
  if (maxTokens > 0 && Number(ctxTokens) >= maxTokens && now - Number(lastActiveAt || 0) >= idleMs) {
    return { reset: true, reason: 'threshold' }
  }
  return { reset: false, reason: 'idle' }
}

export function createContextResetScheduler({
  cfg = {},
  getCtxTokens,
  getLastActiveAt,
  isBusy,
  reset,
  log = () => {},
  now = Date.now,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  intervalMs = 60000,
  lastResetAt = 0,
} = {}) {
  let timer = null
  let lastReset = Number(lastResetAt) || 0

  async function tick() {
    let ctxTokens = 0
    let lastActiveAt = 0
    let busy = false
    try { ctxTokens = Number(await getCtxTokens?.()) || 0 } catch { ctxTokens = 0 }
    try { lastActiveAt = Number(await getLastActiveAt?.()) || 0 } catch { lastActiveAt = 0 }
    try { busy = Boolean(await isBusy?.()) } catch { busy = true }
    const decision = shouldReset({ now: now(), cfg, ctxTokens, lastActiveAt, lastResetAt: lastReset, busy })
    if (!decision.reset) return decision
    // 先记账再动手：重置本身可能抛错，抛了也不能让它每分钟重试一次。
    lastReset = now()
    log(`[context-reset] 自动重置上下文：reason=${decision.reason} ctxTokens=${ctxTokens}`)
    try {
      await reset?.(decision.reason)
    } catch (error) {
      log(`[context-reset] 自动重置失败：${error?.message ?? error}`)
    }
    return decision
  }

  function start() {
    if (timer) return
    timer = setIntervalImpl(() => { tick().catch(() => {}) }, intervalMs)
    timer?.unref?.()
  }

  function stop() {
    if (!timer) return
    clearIntervalImpl(timer)
    timer = null
  }

  return { start, stop, tick, getLastResetAt: () => lastReset }
}
