// 「她要看的是一张图，不是一句转述」—— 2026-11-21 实机踩到的坑。
//
// 实机原文（她在 QQ 里对我说）：
//   「去了，画板前坐下了，笔也拿了」「但画完我这边没拿到图——我什么都不看见」
//   「画画那个就不行，只塞给我一句文字描述，图本身没给我」
// 而她调用工具时传的是 {"say":"画完了，把纸拿起来看看画成了什么样"} —— 只有 say，没有 look。
// 她的心理模型是「让她看一眼」= 说一句话；工具的语义却是「传 look:true 才给图」。
// 这一层就是那个翻译：话里要看，就把图给她。
//
// 本脚本直接 import qq-bridge 的那份真代码（不是复制品），假 fetch 顶掉网络。
import path from 'node:path';
import { bridgeDir } from './paths.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SRC = process.env.QQ_BRIDGE_SRC
  || bridgeDir() + '/src';
const roomMod = await import(pathToFileURL(path.join(BRIDGE_SRC, 'she-room.js')).href);
const promptMod = await import(pathToFileURL(path.join(BRIDGE_SRC, 'she-room-prompt.js')).href);

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

// ── 1. 「要看」和「要画」得分得开 ────────────────────────────────────────────
console.log('# 她这句话是在要图，还是在要我再画一张');
ok('原话「画完了，把纸拿起来看看画成了什么样」算要看',
  roomMod.asksToLookAtPaper('画完了，把纸拿起来看看画成了什么样') === true);
ok('「低头看一眼那张纸」算要看', roomMod.asksToLookAtPaper('低头看一眼那张纸') === true);
ok('「我画的那个到底什么样」算要看', roomMod.asksToLookAtPaper('我画的那个到底什么样') === true);
ok('「坐到画板前，画一张小图」不算要看（那是要画）',
  roomMod.asksToLookAtPaper('坐到画板前，画一张小图') === false);
ok('「再画一张小鲸鱼」不算要看', roomMod.asksToLookAtPaper('再画一张小鲸鱼') === false);
ok('「回床上躺会儿」不算要看', roomMod.asksToLookAtPaper('回床上躺会儿') === false);
ok('空话不算要看', roomMod.asksToLookAtPaper('') === false);

// ── 2. 假网络：房间 / 看纸 / 投递三条端点 ───────────────────────────────────
const ROOM_URL = 'http://127.0.0.1:8790';
const baseRoom = () => ({
  ready: true, at: '床', doing: '躺着发呆', sinceMs: 183000,
  lit: ['bed'], dark: ['desk'], spots: { bed: '床', desk: '书桌' }, light: '一小块光'
});
const viewSeen = () => ({ has: true, name: 'a.png', title: '窗台上的一小盆绿植', kind: 'comfyui', pending: 0, shared: true, unseen: false, lookedAt: 1795239094154 });

function makeFetch(view, calls) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET' });
    const body = (obj) => {
      const text = JSON.stringify(obj);
      return { ok: true, status: 200, text: async () => text, json: async () => obj };
    };
    if (u.endsWith('/api/room')) return body({ ...baseRoom(), artworkView: view });
    if (u.includes('/api/artwork/look')) {
      return body({
        ok: true, mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUg==',
        name: 'a.png', title: '窗台上的一小盆绿植', firstLook: false,
        line: '我又看了一遍那张：画的是窗台上的一小盆绿植。这张已经发给你了。'
      });
    }
    if (u.includes('/api/command')) return body({ ok: true, id: 7, landed: true, flow: 'travel', text: '好，我看着呢。' });
    throw new Error('没料到的请求：' + u);
  };
}

async function run(options) {
  const calls = [];
  const result = await roomMod.sendRoomCommand({
    url: ROOM_URL,
    fetchImpl: makeFetch(options.view, calls),
    sleepImpl: async () => {},
    observeMs: 0,
    ...options.args
  });
  return { result, calls, looked: calls.some((c) => c.url.includes('/api/artwork/look')) };
}

// ── 3. 只说话、话里要看 → 图跟着回来 ────────────────────────────────────────
console.log('# 只传 say，话里要看：图要跟着回来');
{
  const r = await run({ view: viewSeen(), args: { say: '画完了，把纸拿起来看看画成了什么样' } });
  ok('去取了那张纸', r.looked === true);
  ok('图真的交到她手里（image 内容块）', Boolean(r.result.image?.data) && r.result.image?.mime === 'image/png');
  ok('话还是照常送到演出页', r.calls.some((c) => c.url.endsWith('/api/command') && c.method === 'POST'));
}
{
  const r = await run({ view: viewSeen(), args: { say: '我画的那个到底什么样' } });
  ok('换一种说法也一样给图', r.looked === true && Boolean(r.result.image?.data));
}

// ── 4. 要画 / 普通家常话 → 不塞旧图（否则她当成刚画出来的）─────────────────
console.log('# 要画、或者只是说句家常话：不把上一张塞给她');
{
  const r = await run({ view: viewSeen(), args: { say: '坐到画板前，画一张小图' } });
  ok('要画一张：不去取旧图', r.looked === false);
  ok('要画一张：结果里没有图', !r.result.image);
}
{
  const r = await run({ view: viewSeen(), args: { say: '回床上躺会儿' } });
  ok('家常话：不去取图', r.looked === false && !r.result.image);
}

// ── 5. 没看过就会自动带（不看时间过了多久）──────────────────────────────────
console.log('# 没看过的那张：不用她说，也该给她');
{
  const r = await run({ view: { ...viewSeen(), unseen: true, lookedAt: null, shared: false }, args: { say: '我醒了' } });
  ok('没看过 → 自动带图', r.looked === true && Boolean(r.result.image?.data));
}
{
  const r = await run({ view: { ...viewSeen(), has: false, title: null, lookedAt: null }, args: { say: '我醒了' } });
  ok('画板空着 → 不硬编一张', r.looked === false && !r.result.image);
}

// ── 6. 发布之前先让她看清自己要发的东西 ─────────────────────────────────────
console.log('# 她要按发送：得先看清自己要发的是什么');
{
  const r = await run({ look: false, view: viewSeen(), args: { publish: true } });
  ok('publish 也带图', r.looked === true && Boolean(r.result.image?.data));
  ok('发布回执照旧说实话', /好，我看着呢|发出去/.test(String(r.result.text)));
}

// ── 7. 房间那行会告诉她「画板上还摊着一张没看过的纸」───────────────────────
console.log('# 房间行：她自己该知道有张纸没看过');
{
  const unseenRoom = { ...baseRoom(), artworkView: { has: true, title: '窗台上的一小盆绿植', lookedAt: null } };
  const line = promptMod.formatRoomLine(unseenRoom);
  ok('没看过 → 房间行说出来', /画板上还摊着/.test(line) && /没低头看过/.test(line));
  ok('带上标题，她才认得出是哪张', /窗台上的一小盆绿植/.test(line));

  const seenRoom = { ...baseRoom(), artworkView: { ...unseenRoom.artworkView, lookedAt: 1795239094154 } };
  ok('看过 → 不再念', !/画板上还摊着/.test(promptMod.formatRoomLine(seenRoom)));

  const emptyRoom = { ...baseRoom(), artworkView: { has: false, title: null, lookedAt: null } };
  ok('画板空着 → 不硬说有一张', !/画板上还摊着/.test(promptMod.formatRoomLine(emptyRoom)));

  const noViewRoom = baseRoom();
  ok('没有 artworkView 字段 → 逐字退回老一行',
    promptMod.formatRoomLine(noViewRoom) === promptMod.formatRoomLine({ ...baseRoom(), artworkView: undefined }));

  // v2 那条路会拿房间侧给的 room 行替代老 base：只在 base 里加，v2 开着时等于白加。
  // 实机第一次改就踩了这个坑（房间行照旧没有纸），这里按真数据形状钉住。
  const v2Data = () => ({
    ...baseRoom(),
    artworkView: { has: true, title: '一钩弯月和几颗星星', lookedAt: null },
    v2: {
      version: 2,
      lines: [
        { tag: 'room', text: '你现在在床（躺着发呆），在这儿已经待了 1 分钟。' },
        { tag: 'cando', text: '坐到画板前画画；什么都不做。' }
      ]
    }
  });
  const v2Quiet = promptMod.formatRoomV2(v2Data());
  ok('v2 开着、它自己没念 → 房间行也补上那张纸', /画板上还摊着/.test(v2Quiet));

  const v2Spoken = v2Data();
  v2Spoken.v2.lines.push({ tag: 'recent', text: '我画完了一张小图。这张我还没亲眼看过，只知道机器念的那几个词。' });
  const both = promptMod.formatRoomV2(v2Spoken);
  ok('v2 已经念过「没亲眼看过」→ 不重复第二遍',
    (both.match(/没亲眼看过|画板上还摊着/g) || []).length === 1);
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
