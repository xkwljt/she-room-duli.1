// P5：房间服务守护。老的 _supervise-room.bat 只管「进程退出了就拉起来」，
// 进程还在却卡死（事件循环堵住、端口不回话）时它一点办法都没有 —— 页面还开着、
// 桥接也活着，她只会一路说「我这边喊不动了」。
//
// 现在做两件事：① 退出照旧 3 秒拉起；② 每 15 秒探一次 /api/health，连续三次不回话
// 就判定卡死，结束旧进程让守护重新拉起。日志也按大小轮转，长期挂着不会无限长。
//
// 人工开关：在 she\ 下放一个 .room-no-auto-restart 文件，就只记录不重启（不抢方向盘）。
// 彻底停止仍然用根目录「5 停止房间服务.bat」写 .room-stop，守护看到就自己退出。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendLine } from './log.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.SHE_PORT || 8790);
const STOP_FILE = path.join(ROOT, '.room-stop');
const NO_RESTART_FILE = path.join(ROOT, '.room-no-auto-restart');
const LOG = path.join(ROOT, 'room-supervisor.log');
const INTERVAL = Number(process.env.SHE_HEALTH_INTERVAL_MS || 15_000);
const PROBE_TIMEOUT = Number(process.env.SHE_HEALTH_TIMEOUT_MS || 3_000);
const FAIL_LIMIT = Number(process.env.SHE_HEALTH_FAIL_LIMIT || 3);

let child = null;
let failures = 0;
let cooldownUntil = 0;
let restarting = false;
let stopping = false;

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}\n`;
  appendLine(LOG, text, { maxBytes: 256 * 1024, keep: 2 });
  console.log('[守护] ' + line);
}

function start() {
  if (stopping || child) return;
  child = spawn(process.execPath, [path.join(ROOT, 'serve.mjs')], {
    stdio: 'inherit', cwd: ROOT, env: process.env
  });
  child.on('error', (error) => log(`启动失败：${error?.message || error}`));
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return;
    log(`serve.mjs 退出（代码 ${code} / ${signal || '-'}），3 秒后重新拉起`);
    setTimeout(start, 3_000);
  });
}

async function probeHealth() {
  if (stopping || !child || restarting || Date.now() < cooldownUntil) return;
  let ok = false;
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT)
    });
    ok = response.ok && (await response.json()).ok === true;
  } catch { /* 超时 / 连接被拒都算没回话 */ }
  if (ok) { failures = 0; return; }

  failures += 1;
  log(`健康探测没回话（${failures}/${FAIL_LIMIT}）`);
  if (failures < FAIL_LIMIT) return;
  failures = 0;
  cooldownUntil = Date.now() + 90_000;
  if (fs.existsSync(NO_RESTART_FILE)) {
    log('看到 .room-no-auto-restart：只记录不重启（人工开关）');
    return;
  }
  log('连续三次没回话，判定卡死：结束旧进程，守护马上重新拉起');
  restarting = true;
  const victim = child;
  try { victim.kill(); } catch {}
  // 有些卡死连信号都收不到，3 秒后补一刀；6 秒后解除重启中的标记。
  setTimeout(() => { try { if (victim && !victim.killed) victim.kill('SIGKILL'); } catch {} }, 3_000);
  setTimeout(() => { restarting = false; }, 6_000);
}

setInterval(() => {
  if (!fs.existsSync(STOP_FILE)) return;
  stopping = true;
  log('看到停止标记，守护退出');
  try { fs.unlinkSync(STOP_FILE); } catch {}
  try { if (child) child.kill(); } catch {}
  process.exit(0);
}, 1_000);

setInterval(probeHealth, INTERVAL);
log(`守护启动：${PORT} 健康探测每 ${INTERVAL}ms 一次，连续 ${FAIL_LIMIT} 次失败才动手`);
start();
