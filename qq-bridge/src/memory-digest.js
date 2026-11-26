// 记忆整理（2026-11-03）。她现在的长期记忆只有个位数条目 —— 检索层面已经是满分
// （17 条评估集 recall@1 100%），缺的是**条目本身**：真正发生过的事都散在会话上下文里，
// 会话一重置就没了。
//
// 这个模块只做三件纯函数的事：从聊天记录里挑出「上次整理之后」的部分、拼成一段提问、
// 把模型的回答解析成可以交给 addMemory() 的条目。真正的读写与调用在 bridge.js。
// 刻意不放进每轮路径：一天一次离线跑，一次模型调用，几分钱。
export const MEMORY_DIGEST_DEFAULTS = Object.freeze({
  enabled: true,
  dailyAt: '04:30',
  maxTranscriptChars: 12000,
  maxItems: 6,
  minMessages: 6,
  minIntervalMs: 72000000, // 20 小时：错过一次就顺延，不补跑第二次
})

const DIGEST_KINDS = ['core', 'normal', 'trivia']
const DIGEST_TEXT_MAX_CHARS = 120
const DIGEST_TAG_MAX_CHARS = 8

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

// 聊天记录一行一条 JSON：{at, key, role:'user'|'assistant', text}
// 坏行跳过（进程被杀时会留半行），不因一行脏数据让整天白跑。
export function parseDigestLog(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed[0] !== '{') continue
    let row
    try { row = JSON.parse(trimmed) } catch { continue }
    const at = num(row?.at)
    // 记事时就已经压过空白，这里再压一次：老日志/手写的行也能进整理，不把换行带进提示词。
    const body = String(row?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!at || !body) continue
    const role = row?.role === 'assistant' ? 'assistant' : 'user'
    out.push({ at, key: String(row?.key ?? ''), role, text: body })
  }
  return out.sort((a, b) => a.at - b.at)
}

export function collectDigestEntries(text, sinceMs = 0) {
  const since = num(sinceMs)
  return parseDigestLog(text).filter((e) => e.at > since)
}

function clockOf(at) {
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

// 超长时**留最近的**：整理昨天的尾巴比整理前天的开头有用。
export function formatDigestTranscript(entries, { maxChars = MEMORY_DIGEST_DEFAULTS.maxTranscriptChars } = {}) {
  const budget = Math.max(200, num(maxChars) || MEMORY_DIGEST_DEFAULTS.maxTranscriptChars)
  const lines = (Array.isArray(entries) ? entries : [])
    .map((e) => `[${clockOf(e.at)}] ${e.role === 'assistant' ? '她' : '他'}：${String(e.text ?? '').replace(/\s+/g, ' ').trim()}`)
    .filter((line) => line.length > 6)
  const kept = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cost = lines[i].length + 1
    if (used + cost > budget) break
    kept.unshift(lines[i])
    used += cost
  }
  return kept.join('\n')
}

// 提示词只描述事实边界，不描述人格：整理出来的是「发生过什么」，
// 不是「她该怎么说话」（那是人格卡的事）。
export function buildDigestPrompt({ transcript = '', existing = [], maxItems = MEMORY_DIGEST_DEFAULTS.maxItems } = {}) {
  const limit = Math.max(1, Math.min(12, num(maxItems) || MEMORY_DIGEST_DEFAULTS.maxItems))
  const known = (Array.isArray(existing) ? existing : [])
    .map((item) => String(typeof item === 'string' ? item : item?.text ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 40)
  return [
    '下面是一段聊天记录（他和她）。请从中提炼值得长期记住的内容，只输出 JSON，不要解释、不要 Markdown 代码块。',
    '',
    '输出格式：',
    '{"items":[{"text":"一句话，第三人称，能单独看懂","kind":"core|normal|trivia","tags":["短标签"]}]}',
    '',
    '规则：',
    '1. 只写记录里真实出现过的信息，不推断、不脑补、不写"他们聊了聊"这种空话。',
    '2. 只留"以后还用得上"的：约定与承诺、重要事件、他的偏好与处境、关系变化、她自己的结论。寒暄、语气词、重复内容一律不要。',
    `3. 最多 ${limit} 条；没有值得记的就输出 {"items":[]}。`,
    `4. 每条不超过 ${DIGEST_TEXT_MAX_CHARS} 字，用第三人称写（"他说…""她答应…"）。`,
    '5. kind：core 只给承诺与约定、关系定义、身份与自我认知；normal 给其余有长期价值的事；trivia 给小事与偏好碎片。',
    '6. tags 最多 3 个，每个不超过 4 个字，用来做以后的检索索引。',
    '7. 下面是已经记住的内容，不要重复，也不要把它们换个说法再写一遍。',
    '',
    known.length ? `已有记忆：\n${known.map((t, i) => `${i + 1}. ${t}`).join('\n')}` : '已有记忆：（暂无）',
    '',
    '聊天记录：',
    transcript,
  ].join('\n')
}

// 模型偶尔会加代码块、加前言、返回数组而不是对象 —— 全部容忍，解析不出来就当没抽出东西。
export function parseDigestItems(reply, { maxItems = MEMORY_DIGEST_DEFAULTS.maxItems } = {}) {
  const limit = Math.max(1, Math.min(12, num(maxItems) || MEMORY_DIGEST_DEFAULTS.maxItems))
  const text = String(reply ?? '').trim()
  if (!text) return []
  const fenced = /\`\`\`(?:json)?\s*([\s\S]*?)\`\`\`/i.exec(text)
  const body = fenced ? fenced[1] : text
  // 先出现的括号说了算：模型可能返回 {"items":[...]}，也可能直接返回数组。
  // 如果一律优先找花括号，数组那一路会被切成 {"text":"…"} 然后解析成一个对象、条目全丢。
  const objStart = body.indexOf('{')
  const arrStart = body.indexOf('[')
  const preferArray = arrStart >= 0 && (objStart < 0 || arrStart < objStart)
  let parsed = null
  const tryParse = (open, close) => {
    const from = body.indexOf(open)
    const to = body.lastIndexOf(close)
    if (from < 0 || to <= from) return null
    try { return JSON.parse(body.slice(from, to + 1)) } catch { return null }
  }
  parsed = preferArray ? (tryParse('[', ']') ?? tryParse('{', '}')) : (tryParse('{', '}') ?? tryParse('[', ']'))
  const rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : [])
  const out = []
  const seen = new Set()
  for (const raw of rawItems) {
    const item = typeof raw === 'string' ? { text: raw } : raw
    const clean = String(item?.text ?? '').replace(/\s+/g, ' ').trim()
    if (!clean || clean.length < 4) continue
    const dedupe = clean.replace(/[，。、！？,.!?\s]/g, '')
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    const kind = DIGEST_KINDS.includes(item?.kind) ? item.kind : 'normal'
    const tags = (Array.isArray(item?.tags) ? item.tags : [])
      .map((t) => String(t ?? '').replace(/\s+/g, '').trim())
      .filter((t) => t && t.length <= DIGEST_TAG_MAX_CHARS)
      .slice(0, 3)
    out.push({ text: clean.slice(0, DIGEST_TEXT_MAX_CHARS), kind, tags })
    if (out.length >= limit) break
  }
  return out
}

// 到点了、并且真有新聊天记录，才跑。
export function shouldDigest({ now = Date.now(), cfg = {}, lastRunAt = 0, messageCount = 0 } = {}) {
  const conf = { ...MEMORY_DIGEST_DEFAULTS, ...(cfg ?? {}) }
  if (conf.enabled !== true) return { run: false, reason: 'disabled' }
  const minMessages = Math.max(1, num(conf.minMessages) || MEMORY_DIGEST_DEFAULTS.minMessages)
  if (num(messageCount) < minMessages) return { run: false, reason: 'too-few-messages' }
  const minIntervalMs = Math.max(0, num(conf.minIntervalMs))
  if (minIntervalMs > 0 && now - num(lastRunAt) < minIntervalMs) return { run: false, reason: 'too-soon' }
  const todayAt = dailyOccurrence(now, conf.dailyAt)
  if (!todayAt) return { run: false, reason: 'bad-daily-at' }
  if (now < todayAt) return { run: false, reason: 'not-yet' }
  if (num(lastRunAt) >= todayAt) return { run: false, reason: 'done-today' }
  return { run: true, reason: 'daily' }
}

export function dailyOccurrence(now, dailyAt) {
  const text = String(dailyAt ?? '').trim()
  const match = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!match) return 0
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return 0
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return 0
  const date = new Date(now)
  date.setHours(hour, minute, 0, 0)
  return date.getTime()
}
