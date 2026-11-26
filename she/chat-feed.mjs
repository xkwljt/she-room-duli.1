// 桌面上那个「框」的料：QQ 双向对话 + 她自己的碎碎念，合成一条时间线。
//
// 为什么读 chat-digest.jsonl 而不是让桥接另开接口：
//   桥接早就在写这份摘要了（`state/chat-digest.jsonl`，一行一条
//   `{at, key, role:'user'|'assistant', text}`），bridge-echo 也是读它做意图识别的。
//   同一个文件既能拿「他说了什么」，也能拿「她回了什么」，不用改 bridge.js、
//   不用再开一条 session、更不用碰 QQ 侧。
//
// 碎碎念不在这个文件里 —— 那是桌宠插件自己的模型生成的，写在桌宠的
// `pets.<id>.say` 叶子上（pet-link 的 say() 负责读），由 serve 侧喂进来。
//
// 这一层只做三件事：增量读文件、去重、给出「最近 N 条」。不做语义、不做筛选 ——
// 框里要显示的就是原话，别替他们概括。

import fs from 'node:fs';

/** 单条最长多少字：超过的多半是整段输出，不是聊天。 */
const MAX_TEXT = 500;

/** 文件里 role 的两个值 → 框里的说话人。 */
const ROLE_MAP = { user: 'him', assistant: 'her' };

/**
 * 一行 JSONL → 框里的一条。不是对话就返回 null。
 */
export function parseChatLine(line) {
  let rec;
  try { rec = JSON.parse(String(line || '')); } catch { return null; }
  if (!rec || typeof rec !== 'object') return null;
  const who = ROLE_MAP[String(rec.role || '')];
  if (!who) return null;
  const text = String(rec.text ?? '').trim();
  if (!text || text.length > MAX_TEXT) return null;
  return {
    at: Number(rec.at) || 0,
    who,
    text,
    // 去重键：同一条消息在日志里可能被写两遍（重试 / 补写）。
    key: `${rec.at || ''}|${who}|${text.slice(0, 40)}`
  };
}

export function createChatFeed(options = {}) {
  const file = String(options.chatLog || '');
  const limit = Math.max(4, Math.round(Number(options.limit) || 60));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {};

  let items = [];
  let offset = 0;
  let remainder = '';
  let seen = new Set();
  let rev = 0;
  let lastError = null;

  const trim = () => {
    if (items.length <= limit) return;
    items = items.slice(items.length - limit);
    seen = new Set(items.map((x) => x.key));
  };

  const push = (item) => {
    if (!item || !item.text) return false;
    if (seen.has(item.key)) return false;
    seen.add(item.key);
    items.push(item);
    trim();
    rev += 1;
    return true;
  };

  // 广播时把「这一拍新进来的」一起给出去。
  // 只给最近 12 条的全景是不够的 —— 消费方（serve 往桌宠气泡里写）需要知道
  // 哪几条是**刚到的**，否则重连一次就会把旧话重新念一遍。
  // 一条新的都没有就不通知：日志里重写同一句（重试 / 补写）不该再念第二遍。
  const commit = (added = []) => {
    if (!rev || !added.length) return;
    onChange({ ...snapshot(), added });
  };

  /** 从文件里读增量（末尾半行留给下次）。 */
  const poll = () => {
    if (!file) return 0;
    let size;
    try { size = fs.statSync(file).size; } catch { return 0; }
    if (size < offset) { offset = 0; remainder = ''; }   // 日志被轮换 / 重写
    if (size === offset) return 0;
    const len = size - offset;
    const buf = Buffer.alloc(len);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      fs.readSync(fd, buf, 0, len, offset);
    } catch (error) {
      lastError = String(error?.message || error);
      return 0;
    } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 关不掉也不影响读到的内容 */ } } }
    offset = size;
    const raw = remainder + buf.toString('utf8');
    const lines = raw.split('\n');
    remainder = lines.pop() || '';
    const fresh = [];
    for (const line of lines) {
      const item = parseChatLine(line);
      if (item && push(item)) fresh.push(item);
    }
    commit(fresh);
    return fresh.length;
  };

  /**
   * 开机先把「最近这几句」捞出来，框里别一打开是空的。
   *
   * 只读文件尾巴，不整读：这份日志会一直长，它只是个摘要，没必要全量解析。
   */
  const seed = (take = 20) => {
    if (!file) return 0;
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return 0; }
    const from = Math.max(0, size - 64 * 1024);
    const len = size - from;
    if (len <= 0) return 0;
    const buf = Buffer.alloc(len);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      fs.readSync(fd, buf, 0, len, from);
    } catch (error) {
      lastError = String(error?.message || error);
      return 0;
    } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 同上 */ } } }
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    if (from > 0) lines.shift();       // 第一行多半是被切断的半句
    const parsed = [];
    for (const line of lines) {
      const item = parseChatLine(line);
      if (item) parsed.push(item);
    }
    let added = 0;
    for (const item of parsed.slice(-take)) if (push(item)) added += 1;
    // 续读起点要停在**最后一条完整行**的末尾：文件末尾那半行还没写完，
    // 直接把 offset 推到 size 就等于把「他刚发的那句」吞掉了。
    const lastNl = text.lastIndexOf('\n');
    offset = lastNl === -1 ? from : from + Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
    remainder = '';
    // 播种不算「新消息」：不广播，页面自己会来拉一次。
    return added;
  };

  /** 她的一句碎碎念。没有 at 就用当下时刻，并且打上 whisper 标记。 */
  const whisper = (text, at) => {
    const body = String(text ?? '').trim();
    if (!body) return false;
    const stamp = Number(at) || now();
    const item = { at: stamp, who: 'whisper', text: body, key: `w|${stamp}|${body.slice(0, 40)}` };
    const added = push(item);
    if (added) commit([item]);
    return added;
  };

  function snapshot() {
    return { rev, items: items.slice(-12) };
  }

  return {
    poll,
    seed,
    whisper,
    /** 外部喂一条（测试 / 别的来源用）。 */
    push: (item) => { const added = push(item); if (added) commit([item]); return added; },
    snapshot,
    /** 拉多少条（页面按需）。 */
    list(n) {
      const k = Math.max(1, Math.min(limit, Math.round(Number(n) || 20)));
      return items.slice(-k);
    },
    status() {
      return { rev, count: items.length, file: file || null, offset, lastError };
    },
    /** 清空（测试用）。 */
    clear() {
      items = [];
      seen = new Set();
      rev = 0;
    }
  };
}
