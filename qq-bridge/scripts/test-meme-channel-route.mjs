// /api/socialV2/send-image 回归（给桌面插件 qq-meme-channel 的表情包通道用）。
//
// 为什么值得单独钉一条：这条路由是「她发表情」的唯一通路，而它有三个刻意的
// 反直觉设计，任何一个被后人『顺手统一』都会静默改变安全边界：
//   ① 只认控制台令牌 —— 带 x-agent-call / x-agent-token 必须 403（模型侧工具
//      不该有『把任意本机文件发出去』的能力）；
//   ② 不挂 stickerEnabled() —— 旧表情系统关掉之后这条通道必须还活着；
//   ③ 路径白名单只有 DSH 数据目录 / OneBot 网关目录 / 系统临时目录。
// 另外它必须仍然走频率限制与 recentMessages 记账，否则她『不知道自己发过这张图』。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE = { 'x-console-token': 'fixture-console-token' };
// 合法 1×1 PNG（与 audit-bridge-harness 的 fixture 网关同一份字节）。
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64');
const OWNER_KEY = 'private:123';
let failures = 0;

async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures += 1; console.error('FAIL', name, '—', error?.stack ?? error); }
}

function call(port, pathname, { method = 'POST', headers = {}, body } = {}) {
  const h = { 'content-type': 'application/json', ...CONSOLE, ...headers };
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: h }, (response) => {
      let data = '';
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: response.statusCode, json, body: data });
      });
    });
    request.on('error', reject);
    request.setTimeout(30000, () => request.destroy(new Error('request hung')));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(h, run) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try { await run(server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

await test('合法路径：发出的是 base64 图片段，并记进 recentMessages 与 sendTimes', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('closed-agent');
    const file = path.join(h.temp, 'meme-ok.png');
    fs.writeFileSync(file, PNG);
    await withServer(h, async (port) => {
      const before = (h.getSocialV2State(OWNER_KEY).sendTimes || []).length;
      const res = await call(port, '/api/socialV2/send-image', { body: { key: OWNER_KEY, path: file } });
      assert.equal(res.status, 200, `期望 200，实际 ${res.status} ${res.body}`);
      assert.equal(res.json.ok, true, JSON.stringify(res.json));
      assert.equal(res.json.bytes, PNG.length);
      const sent = h.calls.http.at(-1);
      assert.ok(String(sent.url).endsWith('/send_private_msg'), `应发私聊消息，实际 ${sent.url}`);
      assert.equal(sent.body.user_id, 123);
      assert.equal(sent.body.message.length, 1, '表情气泡里只能有一段');
      assert.equal(sent.body.message[0].type, 'image');
      assert.ok(String(sent.body.message[0].data.file).startsWith('base64://'), '图片段必须是 base64://');
      const st = h.getSocialV2State(OWNER_KEY);
      assert.equal(st.sendTimes.length, before + 1, '发送必须计入频率额度');
      assert.match(st.recentMessages.at(-1).text, /^\[表情包:/, '必须记进 recentMessages（否则她不知道自己发过）');
      assert.equal(st.recentMessages.at(-1).isSelf, true);
    });
  } finally { await h.close(); }
});

await test('白名单外的路径一律拒绝（哪怕它是合法图片）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('closed-agent');
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/send-image', { body: { key: OWNER_KEY, path: path.join(ROOT, 'package.json') } });
      assert.equal(res.status, 500, `期望 500，实际 ${res.status} ${res.body}`);
      assert.match(String(res.json.error), /拒绝发送该路径/, res.body);
      assert.equal(h.calls.http.length, 0, '被拒的路径不得触发任何发送');
    });
  } finally { await h.close(); }
});

await test('非图片文件在允许根里也拒绝（不是有效图片）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('closed-agent');
    const file = path.join(h.temp, 'not-an-image.txt');
    fs.writeFileSync(file, 'hello');
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/send-image', { body: { key: OWNER_KEY, path: file } });
      assert.equal(res.status, 500, res.body);
      assert.match(String(res.json.error), /不是有效图片/, res.body);
    });
  } finally { await h.close(); }
});

await test('智能体调用（x-agent-call / x-agent-token）必须 403', async () => {
  const h = await bridgeHarness();
  try {
    // 用 reserved2：带 agent token 的 /api/socialV2/* 只在这个模式放行，
    // 否则请求会被更早的「模式隔离」关卡拦下，测不到本路由自己的那道防御。
    h.setMode('reserved2');
    const file = path.join(h.temp, 'meme-agent-call.png');
    fs.writeFileSync(file, PNG);
    await withServer(h, async (port) => {
      // ① 带 x-agent-call 不带令牌：被**集中关卡**（bridge.js 的智能体调用隔离）挡下，
      //    报文措辞是那句 "必须携带有效的会话令牌"——它比本路由更早，属于第一层。
      const byCall = await call(port, '/api/socialV2/send-image', { headers: { 'x-agent-call': '1' }, body: { key: OWNER_KEY, path: file } });
      assert.equal(byCall.status, 403, byCall.body);
      assert.match(String(byCall.json.error), /智能体/, byCall.body);
      // ② 只带 x-agent-token（合法会话令牌时才会走到本路由的第二层防御）：
      //    没带 x-agent-call 时集中关卡放行，因此这里断言的正是路由自己的拒绝文案。
      const byToken = await call(port, '/api/socialV2/send-image', { headers: { 'x-agent-token': 'whatever' }, body: { key: OWNER_KEY, path: file } });
      assert.equal(byToken.status, 403, byToken.body);
      assert.match(String(byToken.json.error), /不接受智能体调用/, byToken.body);
      assert.equal(h.calls.http.length, 0, '被拒的调用不得触发发送');
    });
  } finally { await h.close(); }
});

await test('key 缺失或格式非法返回 400；模式不允许的目标返回 403', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('closed-agent');
    const file = path.join(h.temp, 'meme-bad-key.png');
    fs.writeFileSync(file, PNG);
    await withServer(h, async (port) => {
      const missing = await call(port, '/api/socialV2/send-image', { body: { key: OWNER_KEY } });
      assert.equal(missing.status, 400, missing.body);
      const badKey = await call(port, '/api/socialV2/send-image', { body: { key: 'private:abc', path: file } });
      assert.equal(badKey.status, 400, badKey.body);
      // closed-agent 只放行 owner 私聊：群聊目标必须被 modeAllowed 挡下。
      const group = await call(port, '/api/socialV2/send-image', { body: { key: 'group:456', path: file } });
      assert.equal(group.status, 403, group.body);
      assert.equal(h.calls.http.length, 0, '被拒的请求不得触发发送');
    });
  } finally { await h.close(); }
});

await test('sticker.enabled=false 时这条通道仍然可用（不挂旧表情系统开关）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('closed-agent');
    h.cfg.socialV2 = { ...(h.cfg.socialV2 || {}), sticker: { ...(h.cfg.socialV2?.sticker || {}), enabled: false } };
    const file = path.join(h.temp, 'meme-sticker-off.png');
    fs.writeFileSync(file, PNG);
    await withServer(h, async (port) => {
      const res = await call(port, '/api/socialV2/send-image', { body: { key: OWNER_KEY, path: file } });
      assert.equal(res.status, 200, `旧表情系统关闭后本通道必须仍可用：${res.status} ${res.body}`);
      assert.ok(String(h.calls.http.at(-1).url).endsWith('/send_private_msg'));
    });
  } finally { await h.close(); }
});

console.log(failures === 0 ? '\n✅ meme-channel 路由回归通过' : `\n❌ ${failures} 条失败`);
process.exit(failures === 0 ? 0 : 1);
