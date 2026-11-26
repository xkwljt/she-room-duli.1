// 端到端探针：以 MCP stdio 协议真实调用本仓库的 MCP server 工具（默认 self_edit）。
// 用法：node scripts/probe-mcp-tool.mjs <toolName> <jsonArgs> [serverPath]
//   serverPath 省略时用 src/mcp-web-search-safe.js；QQ 工具在 src/mcp-snowluma-safe.js，
//   例如：node scripts/probe-mcp-tool.mjs she_room '{"say":"回床上躺会儿"}' src/mcp-snowluma-safe.js
import { spawn } from 'node:child_process';
import path from 'node:path';

const toolName = process.argv[2] || 'self_edit';
const toolArgs = JSON.parse(process.argv[3] || '{}');
const serverPath = process.argv[4]
  ? path.resolve(process.argv[4])
  : path.resolve(import.meta.dirname, '..', 'src', 'mcp-web-search-safe.js');

const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
let buffered = '';
const pending = new Map();
child.stdout.on('data', (chunk) => {
  buffered += chunk.toString('utf8');
  let nl;
  while ((nl = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, nl).trim();
    buffered = buffered.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
child.stderr.on('data', (c) => process.stderr.write('[server stderr] ' + c));

function send(msg) { child.stdin.write(JSON.stringify(msg) + '\n'); }
function request(id, method, params) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout: ' + method)), 60000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const init = await request(1, 'initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'probe-mcp-tool', version: '1.0.0' },
});
send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
const call = await request(2, 'tools/call', { name: toolName, arguments: toolArgs });

console.log(JSON.stringify({
  server: init.result?.serverInfo,
  isError: call.result?.isError === true,
  jsonrpcError: call.error ?? null,
  text: (call.result?.content ?? []).map((c) => c.text).join('\n'),
}, null, 2));
child.kill();
process.exit(0);
