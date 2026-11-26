// QQ 表情包通道（host 插件）：把 dsh-meme 需要的 companionQq 服务接到 QQ 桥接上。
//
// 【为什么存在】dsh-meme 自己没有 QQ 发送能力，它只认两种投递方式：
//   ① 服务名 companionQq 的 sendImage(path, caption)（上游由 dsh-companion 提供）；
//   ② dsh-im 的 dsh_im_return_file（本机没装）。
//   两条都不满足时 send_meme 会退化成 Web 通道：模型写 [表情: 描述] 标记让 WebUI 配图，
//   而 action=send 直接返回「没有可用发送通道」——表情永远到不了 QQ。
//   本插件就是 ①：注册 companionQq，把绝对路径转发给桥接的
//   POST /api/socialV2/send-image（控制台令牌鉴权，路由见 src/bridge.js）。
//
// 【装载顺序】见 cordis.patch.yml：本 bundle 必须排在 dsh-meme 之前。
//
// 【为什么不直连 OneBot】直连会绕过桥接的 sendChain（真人停顿）、频率限制、静默拦截
//   与 recentMessages 记账，她就会「不知道自己发过这张图」。这里只做转发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 诊断日志写系统临时目录（照 qq-mode-console 的口径）：插件是以 link 装进 profile 的，
// 按相对层级往上爬会在别人的机器上凭空造目录。QQ_MEME_DIAG 可覆盖，空字符串=关闭。
const DIAG = process.env.QQ_MEME_DIAG ?? path.join(os.tmpdir(), 'qq-meme-channel.log');
function diag(msg) {
  if (!DIAG) return;
  try {
    fs.mkdirSync(path.dirname(DIAG), { recursive: true });
    fs.appendFileSync(DIAG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {}
}

export const name = 'qq-meme-channel';
// 不 inject：本插件只提供 companionQq，只读盘上的桥接配置与令牌。
export const inject = [];

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const CONFIG_FILE = path.join(DSH_HOME, 'qq-meme-channel.json');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 找桥接仓库根：必须同时存在 src/bridge.js 与 state/console-token。
 * 顺序：环境变量 → 配置文件 → 从本文件往上走 6 层。
 * node 解析软链时给的是真实路径，所以 plugins/qq-meme-channel/lib/index.js 往上两级就是仓库根；
 * 往上走是为了兼容将来把它装到别处（例如 ~/.dsh/plugins 下的实体副本）。
 */
function findBridgeRoot() {
  const candidates = [];
  if (process.env.QQ_BRIDGE_ROOT) candidates.push(String(process.env.QQ_BRIDGE_ROOT));
  const configured = readJson(CONFIG_FILE)?.bridgeRoot;
  if (configured) candidates.push(String(configured));
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) { candidates.push(dir); dir = path.dirname(dir); }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, 'src', 'bridge.js')) && fs.existsSync(path.join(candidate, 'state', 'console-token'))) return candidate;
    } catch {}
  }
  return null;
}

let tokenCache = { file: '', mtimeMs: 0, value: '' };
/** 控制台令牌按 mtime 缓存：桥接重启会重新生成它，缓存不能跨重启一直用旧的。 */
function readConsoleToken(root) {
  const file = path.join(root, 'state', 'console-token');
  const stat = fs.statSync(file);
  if (tokenCache.file !== file || tokenCache.mtimeMs !== stat.mtimeMs) {
    tokenCache = { file, mtimeMs: stat.mtimeMs, value: fs.readFileSync(file, 'utf8').trim() };
  }
  return tokenCache.value;
}

function bridgeEndpoint(root) {
  const local = readJson(CONFIG_FILE) || {};
  const cfg = readJson(path.join(root, 'config.json')) || {};
  const port = Number(local.consolePort) || Number(cfg.consolePort) || 3100;
  // 发给谁：默认主人私聊（桥接 config.json 的 ownerQQ）。要发给群时改
  // ~/.dsh/qq-meme-channel.json 的 targetKey，例如 group:123456。
  const targetKey = String(local.targetKey ?? '').trim() || `private:${String(cfg.ownerQQ ?? '')}`;
  return { port, targetKey, token: readConsoleToken(root) };
}

async function deliver(filePath, caption) {
  try {
    const root = findBridgeRoot();
    if (!root) {
      diag(`发送失败：找不到桥接仓库根（可用 QQ_BRIDGE_ROOT 或 ${CONFIG_FILE} 的 bridgeRoot 指定）`);
      return;
    }
    const { port, targetKey, token } = bridgeEndpoint(root);
    const res = await fetch(`http://127.0.0.1:${port}/api/socialV2/send-image`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': token },
      // 表情不带文字（桥接侧的仿真常识：一个气泡只能是一张图）：caption 只进诊断日志。
      body: JSON.stringify({ key: targetKey, path: String(filePath) }),
      signal: AbortSignal.timeout(20000)
    });
    const data = await res.json().catch(() => ({}));
    diag(`sendImage key=${targetKey} status=${res.status} path=${filePath}${caption ? ` caption=${String(caption).slice(0, 40)}` : ''} resp=${JSON.stringify(data).slice(0, 200)}`);
  } catch (error) {
    diag(`sendImage 异常：${error?.message ?? error} path=${filePath}`);
  }
}

/** dsh-meme 的契约：sendImage(path, caption)。它同步调用且只 catch 同步异常——这里绝不抛、绝不 reject。 */
function sendImage(filePath, caption) {
  void deliver(filePath, caption);
}

async function isOnline() {
  try {
    const root = findBridgeRoot();
    if (!root) return false;
    const { port, token } = bridgeEndpoint(root);
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { 'x-console-token': token },
      signal: AbortSignal.timeout(5000)
    });
    const data = await res.json().catch(() => ({}));
    const snowluma = data?.snowluma ?? {};
    return Boolean(snowluma.good ?? (snowluma.connected && snowluma.accountOnline));
  } catch {
    return false;
  }
}

export function apply(ctx) {
  const service = { sendImage, isOnline };
  try {
    if (typeof ctx.provide === 'function') ctx.provide('companionQq', service);
    else if (typeof ctx.set === 'function') ctx.set('companionQq', service);
    else { diag('提供 companionQq 失败：cordis 上下文没有 provide/set'); return; }
    diag('companionQq 已提供（sendImage/isOnline）');
  } catch (error) {
    diag(`提供 companionQq 失败：${error?.message ?? error}`);
    return;
  }
  // dsh-meme 可能比我们晚 apply：它 apply 时读得到就当场注册，读不到才挂监听。
  // 两种顺序都只需要 emit 一次——重复 emit 会让它重复 registerSendMemeTool（那边没有幂等保护）。
  try { ctx.emit('companionQq/available'); } catch (error) { diag(`emit companionQq/available 失败：${error?.message ?? error}`); }
}
