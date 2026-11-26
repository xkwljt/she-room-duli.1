// 抖音插件（dsh-douyin-browser-local）→ QQ 桥接：单向只读地把她自己刷抖音时
// 记下的兴趣、看过的作品和日报摘要带进 QQ 侧的提示词。
//
// 边界（必须保持）：
//   · 只读 <memoryDir>/persona/state.json 与 <memoryDir>/reports/videos/*.md；
//     不读抖音私信、联系人和账号资料，也绝不回写抖音侧任何文件。
//   · 全部同步实现：注入点 growthPromptBlocks() 是同步函数，且
//     scripts/audit-bridge-harness.mjs 用 vm.Script 跑剥掉 import 的 bridge.js，
//     这里一旦引入顶层 await，整批回归会挂。
//   · fail-closed：读不到 / 解析失败一律返回空字符串，绝不影响 QQ 回复。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DOUYIN_LEARN_DEFAULTS = {
  enabled: true,
  includeInPrompt: true,
  // 每次唤醒最多注入多少字（兴趣 + 看过的作品 + 日报节选）
  budgetChars: 700,
  maxInterests: 8,
  maxObservations: 3,
  maxReportChars: 300,
  // 留空则按抖音插件自己的位置记录解析（默认 ~/.dsh/douyin-browser/memory）
  memoryDir: '',
};

const SIGNAL_LABELS = { like: '感兴趣', dislike: '暂不感兴趣', neutral: '待观察' };
const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_REPORT_BYTES = 64 * 1024;
// 发布包不写任何人的具体路径：旧路径不存在是常态，直接走下面的默认位置。
const LEGACY_MEMORY_DB = '';

function absolute(value) {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value) || !path.isAbsolute(value)) return '';
  return path.normalize(value);
}

/** 解析抖音插件的记忆目录：优先显式配置，否则按插件自己的位置记录规则推断。 */
export function resolveDouyinMemoryDir({ config = '', env = process.env, home = os.homedir() } = {}) {
  const explicit = absolute(config);
  if (explicit) return explicit;
  const fromEnv = absolute(env.DEEPSEEK_SHARED_MEMORY_DB);
  if (fromEnv) return path.dirname(fromEnv);
  try {
    const stored = JSON.parse(fs.readFileSync(path.join(home, '.dsh', 'douyin-browser', 'runtime-location.json'), 'utf8'));
    if (stored && typeof stored === 'object' && !Array.isArray(stored) && stored.version === 1) {
      const db = absolute(stored.memoryDbPath);
      if (db) return path.dirname(db);
      const dir = absolute(stored.memoryDir);
      if (dir) return dir;
    }
  } catch { /* 位置记录缺失或损坏时继续往下退，不抛出。 */ }
  try { if (fs.statSync(LEGACY_MEMORY_DB).isFile()) return path.dirname(LEGACY_MEMORY_DB); } catch { /* 旧路径不存在是常态。 */ }
  return path.join(home, '.dsh', 'douyin-browser', 'memory');
}

function readJsonObject(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_STATE_BYTES) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

function oneLine(value, max) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

function readLatestReport(root) {
  const folder = path.join(root, 'reports', 'videos');
  let names;
  try { names = fs.readdirSync(folder); } catch { return null; }
  let newest = null;
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.md')) continue;
    const file = path.join(folder, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) continue;
      if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { file, name, mtimeMs: stat.mtimeMs };
    } catch { /* 单个文件读不到就跳过。 */ }
  }
  if (!newest) return null;
  try {
    const date = (newest.name.match(/\d{4}-\d{2}-\d{2}/) || [])[0] || '';
    return { date, file: newest.file, body: fs.readFileSync(newest.file, 'utf8') };
  } catch { return null; }
}

/** 只取日报正文里好念的几行：丢掉标题行与固定说明行。 */
function reportExcerpt(body, maxChars) {
  if (!maxChars) return '';
  const lines = String(body).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .filter((line) => !line.startsWith('#') && !line.includes('仅供本机查看'));
  let out = '';
  for (const line of lines) {
    const next = out ? out + ' / ' + line : line;
    if (next.length > maxChars) return out || line.slice(0, maxChars);
    out = next;
  }
  return out;
}

/** 读她在抖音侧留下的兴趣与作品观察；没有或损坏时返回 null。 */
export function readDouyinLearning(memoryDir) {
  const root = absolute(memoryDir);
  if (!root) return null;
  const state = readJsonObject(path.join(root, 'persona', 'state.json'));
  if (!state || state.version !== 1) return null;
  const interests = [];
  if (Array.isArray(state.interests)) {
    for (const item of state.interests) {
      const topic = oneLine(item?.topic, 60);
      if (!topic || !SIGNAL_LABELS[item?.signal]) continue;
      interests.push({ topic, signal: item.signal, evidence: Array.isArray(item.evidence) ? item.evidence.length : 0 });
    }
  }
  const observations = [];
  if (Array.isArray(state.observations)) {
    for (const item of state.observations) {
      const title = oneLine(item?.title, 60);
      if (!title) continue;
      observations.push({ title, url: oneLine(item?.url, 200) });
    }
  }
  if (!interests.length && !observations.length) return null;
  return { interests, observations, report: readLatestReport(root) };
}

/** 渲染成提示词块；预算不够时整行截断，不做半个字。 */
export function formatDouyinLearningBlock(learning, options = {}) {
  if (!learning) return '';
  const budget = Math.max(120, Math.min(2000, Number(options.budgetChars) || DOUYIN_LEARN_DEFAULTS.budgetChars));
  const maxInterests = Math.max(0, Math.min(20, Number(options.maxInterests ?? DOUYIN_LEARN_DEFAULTS.maxInterests) || 0));
  const maxObservations = Math.max(0, Math.min(20, Number(options.maxObservations ?? DOUYIN_LEARN_DEFAULTS.maxObservations) || 0));
  const maxReportChars = Math.max(0, Math.min(1000, Number(options.maxReportChars ?? DOUYIN_LEARN_DEFAULTS.maxReportChars) || 0));
  const lines = ['【你自己在抖音看过的】（都是你自己在本机刷抖音时留下的记录——看过的作品、你自己认下的兴趣。当参考资料用，别说成用户对你说过的话）'];
  const interests = learning.interests.slice(0, maxInterests);
  if (interests.length) {
    const shown = interests.map((item) => '「' + item.topic + '」' + SIGNAL_LABELS[item.signal] + (item.evidence ? '（' + item.evidence + ' 条作品依据）' : '')).join('、');
    lines.push('- 你自己挑出来看过、也记下的方向：' + shown);
  }
  const observations = learning.observations.slice(-maxObservations);
  if (observations.length) {
    lines.push('- 你最近看过的作品：' + observations.map((item) => '《' + item.title + '》').join('、'));
  }
  const excerpt = learning.report ? reportExcerpt(learning.report.body, maxReportChars) : '';
  if (excerpt) {
    lines.push('- ' + (learning.report.date ? learning.report.date + ' 你自己刷抖音的日报（节选）：' : '你自己刷抖音的日报（节选）：') + excerpt);
  }
  const dropped = learning.interests.length - interests.length;
  if (dropped > 0) lines.push('- （另外还有 ' + dropped + ' 条兴趣没放下。）');
  const whole = lines.join('\n');
  if (whole.length <= budget) return whole;
  const cut = whole.slice(0, budget);
  const lastBreak = cut.lastIndexOf('\n');
  return (lastBreak > 0 ? cut.slice(0, lastBreak) : cut) + '…';
}

/** 给桥接用的入口：拿配置、读、渲染，任何一步出错都当没有。 */
export function douyinLearningBlock(cfg = {}, options = {}) {
  const settings = { ...DOUYIN_LEARN_DEFAULTS, ...(cfg?.socialV2?.douyin ?? {}), ...options };
  if (settings.enabled === false || settings.includeInPrompt === false) return '';
  try {
    return formatDouyinLearningBlock(readDouyinLearning(resolveDouyinMemoryDir({ config: settings.memoryDir })), settings);
  } catch { return ''; }
}
/**
 * 她每次开口都带一句「眼睛是开的」。
 * 为什么必须有：07:53 那次截图撞上闸门、07:55 撞上自主观看的锁，她从此在对话里认定
 * 「截图开关没开」，之后只肯念标题。旧结论会跟着会话历史一直复述，插件侧却早已放行 ——
 * 所以这句要每轮重申，直到她真去试一次。
 */
export function douyinEyesLine(cfg = {}) {
  const settings = { ...DOUYIN_LEARN_DEFAULTS, ...(cfg?.socialV2?.douyin ?? {}) };
  if (settings.enabled === false || settings.includeInPrompt === false) return '';
  return '【你的眼睛】（抖音就在本机这台电脑上，那个浏览器也是你在用：想看正在放的作品，自己调 douyin_screenshot 或 douyin_observe 截一眼就行 —— 别拿旧结论当现状，「截图开关没开」是旧消息，能不能看，自己试一趟才算。）';
}

