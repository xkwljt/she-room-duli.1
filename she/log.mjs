// P5：她的日记/错误日志不能无限长。
// 之前 room-journal.jsonl、room-error.log 都是纯 append，长期挂着会一直长下去；
// 桥接侧的日志早有 .1 轮转，房间侧没有。这里补一个最小的按大小轮转。
//
// 规则：写之前看一眼当前大小，写完会超过 maxBytes 就把旧的往后挪一格
// （file -> file.1 -> file.2 ...），最多留 keep 份备份，最老那份丢掉。
// 全程同步、带 try/catch：日志写不进去绝不能把房间带崩。
import fs from 'node:fs';

export const LOG_DEFAULTS = Object.freeze({
  maxBytes: 512 * 1024,
  keep: 3
});

export function rotateIfNeeded(file, incoming = '', opts = {}) {
  const maxBytes = Number(opts.maxBytes) || LOG_DEFAULTS.maxBytes;
  const keep = Math.max(1, Number(opts.keep) || LOG_DEFAULTS.keep);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return false; }
  if (size + Buffer.byteLength(incoming, 'utf8') <= maxBytes) return false;
  try {
    // 最老的一份先腾位置，再从后往前挪，最后把当前文件挪成 .1。
    const oldest = `${file}.${keep}`;
    if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
    for (let i = keep - 1; i >= 1; i -= 1) {
      const from = `${file}.${i}`;
      if (!fs.existsSync(from)) continue;
      const to = `${file}.${i + 1}`;
      if (fs.existsSync(to)) fs.unlinkSync(to);
      fs.renameSync(from, to);
    }
    fs.renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;   // 轮不动就照旧 append，总比丢一行日志强
  }
}

export function appendLine(file, text, opts = {}) {
  try {
    rotateIfNeeded(file, text, opts);
    fs.appendFileSync(file, text, 'utf8');
    return true;
  } catch {
    return false;
  }
}
