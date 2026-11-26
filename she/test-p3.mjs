// P3 验收：末端功能（小说 / 天气 / 抖音感知 / 出画 / 经历回流）。
// 全部虚拟时钟 + 虚拟文件系统，零网络、零真实写盘、不改任何素材。
import fs from 'node:fs';
import { bridgeDir, expandHome } from './paths.mjs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  describeWeather, weatherUrl, splitChunk, cleanTitle, firstPersonDouyin,
  firstPersonReading, comfyWorkflow, journalEntry, TerminalFunctions,
  findBodyStart, cleanBookTitle, readingNote, htmlToText, epubToText
} from './terminal.mjs';
import { buildAwareness, EnergyMeter } from './awareness.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const modelRaw = fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
const BRIDGE_PROMPT = bridgeDir() + '/src/she-room-prompt.js';
const bridge = await import(pathToFileURL(BRIDGE_PROMPT).href);

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name); }
};

console.log('# 1. 纯函数：天气 / 分段 / 措辞 / workflow');
{
  const w = describeWeather({ weather_code: 0, temperature_2m: -1.1, wind_speed_10m: 5, is_day: 0 });
  ok('真实天气翻成中文短句', w.includes('晴') && w.includes('气温 -1.1℃') && w.includes('天已经黑了'));
  // 2026-11-21：温度改成保留一位小数（-9.6℃ 比 -10℃ 更像真看了一眼温度计，
  // 也和桥接 window-view.js 同一个接口的说法对齐）。
  ok('温度保留一位小数', describeWeather({ temperature_2m: -9.64 }).includes('气温 -9.6℃'));
  ok('不带句号（供「看见…」续接）', !w.includes('。'));
  ok('缺数据不编造', describeWeather({}) === '');
  ok('未知天气码说不清，不瞎猜', describeWeather({ weather_code: 999 }).includes('天色说不清'));
  const u = weatherUrl({ ...JSON.parse(modelRaw).weather, endpoint: undefined });
  ok('天气 URL 用哈尔滨配置', u.includes('45.8038') && u.includes('126.535') && u.includes('Asia'));
  const u2 = weatherUrl({ endpoint: 'https://x/forecast', lat: 31.2, lon: 121.5, timezone: 'Asia/Shanghai' });
  ok('换城市只改配置就行', u2.includes('31.2') && u2.includes('121.5'));

  const novel = ('窗外落着雪，她把书翻到下一页。'.repeat(30));
  const r = splitChunk(novel, 0, { chunkChars: 160, chunkMaxChars: 220 });
  ok('一小段不塞整章', r.chunk.length > 0 && r.chunk.length <= 220);
  ok('优先在句号处断', r.chunk.endsWith('。'));
  ok('cursor 往前走', r.next > 0 && r.next <= 220);
  const r2 = splitChunk(novel, r.next, { chunkChars: 160, chunkMaxChars: 220 });
  ok('下一段接着读，cursor 继续往前', r2.chunk.length > 0 && r2.next > r.next);
  ok('读完标记 done', splitChunk('短句。', 0, {}).done === true);
  ok('空文本不报错', splitChunk('', 0, {}).done === true);

  ok('标题去话题与平台标注', cleanTitle('@作者 #话题 好看的视频展开疑似使用了 AI 生成技术') === '@作者 好看的视频');
  ok('标题截断', cleanTitle('很长'.repeat(80)).length <= 60);
  ok('读书感知直接给原文', firstPersonReading('窗外落着雪。', '雪国').includes('窗外落着雪。'));
  ok('读书感知第一人称', firstPersonReading('x').startsWith('我刚才'));

  const wf = comfyWorkflow('一只小鲸鱼', { checkpoint: 'X.safetensors', size: 512, seed: 7, steps: 20 });
  ok('出图是 API 格式节点', wf['3'].class_type === 'KSampler' && wf['9'].class_type === 'SaveImage');
  ok('checkpoint / size / seed 生效', wf['4'].inputs.ckpt_name === 'X.safetensors' &&
     wf['5'].inputs.width === 512 && wf['3'].inputs.seed === 7);
  const j = JSON.parse(journalEntry({ at: 1, kind: 'state', state: 'desk', text: '我坐下了' }));
  ok('经历日志是 JSONL 一行', j.kind === 'state' && j.text === '我坐下了');
}

console.log('# 2. 抖音感知：第一人称、只认刚才');
{
  const now = 1_000_000;
  const obs = { videoId: 'v1', title: '@烽烟破晓 #蓝战非 邀你硬核PK！展开疑似使用了 AI 生成技术', author: '烽烟破晓', observedAt: now - 60_000 };
  const t = firstPersonDouyin(obs, { now });
  ok('第一人称「我刚才在书桌刷到」', t.startsWith('我刚才在书桌刷到'));
  ok('带作者', t.includes('@烽烟破晓'));
  ok('话题被去掉', !t.includes('#'));
  ok('不出现「有人 / 她」', !t.includes('有人') && !/她刷/.test(t));
  ok('过期的观察不注入', firstPersonDouyin({ ...obs, observedAt: now - 3_600_000 }, { now }) === '');
  ok('未来时间戳不注入', firstPersonDouyin({ ...obs, observedAt: now + 1000 }, { now }) === '');
  ok('缺标题不注入', firstPersonDouyin({ ...obs, title: '#只有话题' }, { now }) === '');
}

// 虚拟文件系统：所有路径只存在于内存。
function rig(over = {}) {
  const files = new Map();
  const dirs = new Set();
  const posts = [];
  const logs = [];
  let now = 1_000_000;
  const model = JSON.parse(modelRaw);
  if (over.model) Object.assign(model, over.model);
  const t = new TerminalFunctions(model, {
    root: '/virtual',
    now: () => now,
    exists: (p) => files.has(String(p)) || dirs.has(String(p)),
    listDir: (p) => [...files.keys()].filter(k => path.dirname(k) === String(p)).map(k => path.basename(k)),
    readText: (p) => { const v = files.get(String(p)); if (v === undefined) throw new Error('ENOENT ' + p); return v; },
    writeText: (p, s) => files.set(String(p), s),
    appendText: (p, s) => files.set(String(p), (files.get(String(p)) || '') + s),
    fetchJson: over.fetchJson || (async () => { throw new Error('离线'); }),
    postJson: over.postJson || (async (url, body) => { posts.push({ url, body }); return { ok: true }; }),
    log: (line) => logs.push(line)
  });
  return {
    t, files, dirs, posts, logs, model,
    now: (n) => { if (n !== undefined) now = n; return now; },
    put: (p, s) => files.set(String(p), s),
    dir: (p) => dirs.add(String(p)),
    file: (p) => String(p)
  };
}
const BOOK = path.resolve('/virtual', 'books', '雪国.txt');
const PROGRESS = path.resolve('/virtual', 'reading.json');
const JOURNAL = path.resolve('/virtual', 'room-journal.jsonl');
const PERSONA = expandHome(JSON.parse(modelRaw).terminal.douyin.personaState);

console.log('# 3. 默认开关与状态钩子');
{
  const r = rig();
  const e = r.t.status().enabled;
  ok('天气 / 抖音眼睛默认开', e.weather === true && e.douyin === true);
  ok('读书 / 回流 v0.25 起默认开，出画仍默认关', e.reading === true && e.drawing === false && e.memory === true);
  ok('小说开关与 model.reading.enabled 同源', r.t.isEnabled('reading') === (r.model.reading.enabled === true));
  r.t.setEnabled('reading', true);
  ok('打开小说同步写回 model（能力清单跟着变）', r.model.reading.enabled === true && r.t.isEnabled('reading'));
  ok('同一状态重复上报不重复触发', r.t.onRoom({ state: 'desk' }).changed === true &&
     r.t.onRoom({ state: 'desk' }).changed === false);
  ok('到窗边才标记要读天气', r.t.onRoom({ state: 'window' }).changed === true && r.t.flags.weather === 0);
  ok('没拉到天气时 observation 为空（不编造）', r.t.observation() === '');
  r.t.onRoom({ state: 'idle' });
  ok('离开窗边后不再给天气观察', r.t.observation() === '');
  ok('经历日志落在本地', (r.files.get(JOURNAL) || '').includes('从window到了idle'));
}

console.log('# 4. 天气：城市实况一直给，走到窗边才算「亲眼看」');
{
  const r = rig({ fetchJson: async () => ({ current: { weather_code: 71, temperature_2m: -8, wind_speed_10m: 2, is_day: 0 } }) });
  r.t.onRoom({ state: 'window' });
  await r.t._pullWeather(r.now());
  ok('站在窗边且拿到数据才有观察', r.t.observation().includes('小雪') && r.t.observation().includes('气温 -8℃'));
  ok('日志是第一人称「我走到窗边」', (r.files.get(JOURNAL) || '').includes('我走到窗边，看见'));
  ok('窗边那份标记为亲眼看', r.t.weatherLive().sawIt === true);
  r.t.onRoom({ state: 'idle' });
  // 2026-11-21：这里原来是「回床就不给天气」，结果 v2 房间在线时她一份真数据都没有，
  // 只能照背景图编「天黑透了、有星星」。现在实况一直给，只是标清「不是亲眼看的」。
  ok('回到床上仍知道真实天气', r.t.observation().includes('小雪'));
  ok('但标记为不是亲眼看的', r.t.weatherLive().sawIt === false);
  ok('没走过去不写「我走到窗边」的新记忆',
    (r.files.get(JOURNAL) || '').split('我走到窗边，看见').length - 1 === 1);

  // 躺在床上也会按 cacheMs 后台刷新实况（不再绑定 window 状态）。
  const bed = rig({ fetchJson: async () => ({ current: { weather_code: 0, temperature_2m: -9.6, wind_speed_10m: 1, is_day: 0 } }) });
  bed.t.onRoom({ state: 'idle' });
  bed.t.tick(bed.now());
  ok('躺着也会去拉实况（不再绑 window 状态）', bed.t.pending.weather === true);
  await new Promise((res) => setTimeout(res, 20));
  ok('躺着也会拉到城市实况', bed.t.observation().includes('气温 -9.6℃'));
  ok('躺着拉到的同样不冒充看过', bed.t.weatherLive().sawIt === false);

  const bad = rig({ fetchJson: async () => { throw new Error('断网'); } });
  bad.t.onRoom({ state: 'window' });
  await bad.t._pullWeather(bad.now());
  ok('天气接口挂了就留空，绝不编一个下雪', bad.t.observation() === '');
  ok('失败只记错误、不抛', bad.t.lastError?.includes('天气取不到'));
}

console.log('# 5. 小说：放书才喂，逐段投喂 + 进度回写');
{
  const r = rig();
  r.t.setEnabled('reading', true);
  r.t.onRoom({ state: 'read' });
  r.t.tick(r.now());
  ok('没放书就什么都不喂，也不编书名', r.t.last.reading === null && r.t.status().book === null);

  const body = '窗外落着雪，她把书翻到下一页。'.repeat(20);
  r.dir(path.dirname(BOOK)); r.put(BOOK, body);
  r.now(r.now() + 91_000);
  r.t.tick(r.now());
  const first = r.t.last.reading?.text || '';
  ok('喂的是原文，不是摘要', first.includes('窗外落着雪'));
  ok('第一人称', first.startsWith('我刚才在雪国里翻到一段'));
  const saved = JSON.parse(r.files.get(PROGRESS));
  ok('进度写进 reading.json', saved.book === '雪国.txt' && saved.cursor > 0);
  r.now(r.now() + 91_000);
  r.t.tick(r.now());
  const saved2 = JSON.parse(r.files.get(PROGRESS));
  ok('下一段接着读', saved2.cursor > saved.cursor);
  ok('senses 里有这段原文', r.t.senses().some(s => s.includes('窗外落着雪')));
  r.now(r.now() + 400_000);
  ok('离开书架 6 分钟后仍能提刚读到的那段', r.t.senses().some(s => s.includes('窗外落着雪')));
  r.now(r.now() + 8_000_000);
  ok('超过 recallMs（2 小时）就不再挂成「刚才」', r.t.senses().length === 0);
  r.t.setEnabled('reading', false);
  r.now(r.now() + 91_000);
  r.t.tick(r.now());
  const saved3 = JSON.parse(r.files.get(PROGRESS));
  ok('关掉开关后不再推进度', saved3.cursor === saved2.cursor);
}

console.log('# 6. 抖音：当下的感知，不是事后日报');
{
  const r = rig();
  const now = r.now();
  r.put(PERSONA, JSON.stringify({ observations: [
    { videoId: 'old', title: '很久以前', author: 'A', observedAt: now - 3_600_000 },
    { videoId: 'v9', title: '#话题 一只蓝色的小鲸鱼', author: '阿蓝', observedAt: now - 30_000 }
  ] }));
  r.t.onRoom({ state: 'desk' });
  r.t._pullDouyin(now);
  const text = r.t.last.douyin?.text || '';
  ok('只取刚才那条、第一人称', text.startsWith('我刚才在书桌刷到') && text.includes('蓝色的小鲸鱼'));
  ok('旧观察不混进来', !text.includes('很久以前'));
  ok('senses 里是她的感知', r.t.senses().some(s => s.startsWith('我刚才在书桌刷到')));
  const before = r.logs.length;
  r.t._pullDouyin(now + 16_000);
  ok('同一视频不重复注入', r.logs.length === before);
  r.t.onRoom({ state: 'idle' }, now + 20_000);
  ok('离开书桌超过 2 分钟不再挂着', r.t.senses(now + 200_000).length === 0);
}

console.log('# 7. 出画降级与经历回流');
{
  const bad = rig({ postJson: async () => { throw new Error('8188 没起'); } });
  bad.t.setEnabled('drawing', true);
  bad.t.onRoom({ state: 'draw' });
  await bad.t._draw(bad.now());
  ok('ComfyUI 没起时 ok:false，不抛', bad.t.last.drawing.ok === false);
  ok('日志写「纸还是空的」，不编造画了什么', (bad.files.get(JOURNAL) || '').includes('纸还是空的'));

  const good = rig({ postJson: async () => ({ prompt_id: 'p-1' }) });
  good.t.setEnabled('drawing', true);
  good.t.onRoom({ state: 'draw' });
  await good.t._draw(good.now());
  ok('服务在时提交 API workflow 并拿到 prompt_id', good.t.last.drawing.ok === true && good.t.last.drawing.promptId === 'p-1');

  const m = rig();
  m.t.onRoom({ state: 'desk' });
  // v0.25：memory 默认打开，但 kinds 只收 reading —— 刷到的视频标题不进长期记忆。
  m.t.setEnabled('memory', false);
  m.t._pushMemory('我刚才在书桌刷到一条视频', m.now(), 'douyin');
  await new Promise(res => setImmediate(res));
  ok('关掉回流时一条都不写', m.posts.length === 0);
  m.t.setEnabled('memory', true);
  m.t._pushMemory('我刚才在书桌刷到一条视频', m.now(), 'douyin');
  await new Promise(res => setImmediate(res));
  ok('memory.kinds 只放行读书，抖音标题不进记忆库', m.posts.length === 0);
  m.t._pushMemory('我刚才在雪国里翻到一段', m.now(), 'reading');
  await new Promise(res => setImmediate(res));
  ok('读书那一路会 POST /api/memory', m.posts.some(p => p.url.endsWith('/api/memory')));
  ok('文本标 [房间] 且第一人称', m.posts[0]?.body.text.startsWith('[房间] 我刚才'));
  const count = m.posts.length;
  m.t._pushMemory('又读到一段', m.now() + 1000, 'reading');
  await new Promise(res => setImmediate(res));
  ok('30 分钟内不重复刷记忆', m.posts.length === count);
}

console.log('# 8. 注入链路：recent 只收第一人称');
{
  const model = JSON.parse(modelRaw);
  const room = { ready: true, at: '床', state: 'idle', doing: '躺着发呆', sinceMs: 1000, quietMs: 1000, atKey: 'bed',
    lit: ['bed'], dark: ['desk'], task: null, awareness: '她躺回床上（第三人称旁白，绝不能注入）', awarenessAgeMs: 100,
    memory: [], spots: { bed: '床', desk: '书桌' } };
  const aware = buildAwareness(room, {
    model, linked: true, energy: new EnergyMeter(), now: 1_000_000,
    weather: model.weather, senses: ['我刚才在书桌刷到一条视频', '我刚才翻到一段原文']
  });
  ok('末端感知挂成 recent 行', aware.lines.filter(l => l.tag === 'recent').length === 2);
  ok('页面文本与注入同源', aware.text.includes('【刚才】我刚才在书桌刷到一条视频'));
  ok('第三人称旁白仍不注入', !aware.text.includes('她躺回床上（第三人称'));
  const dirty = buildAwareness(room, {
    model, linked: true, energy: new EnergyMeter(), now: 1_000_000,
    weather: model.weather, senses: ['x'.repeat(600), 12345, null]
  });
  ok('超长 / 非字符串的脏感知被丢', !dirty.lines.some(l => l.tag === 'recent'));

  const data = { ready: true, at: '床', doing: '躺着发呆', sinceMs: 183000, state: 'idle',
    lit: ['bed'], dark: ['desk'], spots: { bed: '床', desk: '书桌' }, light: '一小块光',
    v2: { version: 2, lines: [
      { tag: 'room', text: '我躺在床上' },
      { tag: 'recent', text: '我刚才在书桌刷到一条视频' },
      { tag: 'recent', text: '她躺回床上' }
    ] } };
  const injected = bridge.formatRoomV2(data);
  ok('桥接放行第一人称 recent', injected.includes('【刚才】我刚才在书桌刷到一条视频'));
  ok('桥接丢掉第三人称 recent（不会出现另一个她）', !injected.includes('她躺回床上'));
}

console.log('# 9. 页面与模型契约');
{
  ok('五个末端开关都在高级区', (html.match(/data-term=/g) || []).length === 5);
  ok('高级区默认折叠', /<details id="advanced">/.test(html) && !/<details id="advanced" open/.test(html));
  ok('页面轮询 /api/terminal', html.includes("pollTerminal") && html.includes("'/api/terminal'"));
  const m = JSON.parse(modelRaw);
  ok('小说节奏仍是 160 字 / 90 秒', m.reading.chunkChars === 160 && m.reading.intervalMs === 90_000);
  ok('天气仍固定哈尔滨且可改', m.weather.city === '哈尔滨' && Number.isFinite(m.weather.lat));
  ok('末端配置独立成段', !!m.terminal?.enabled && !!m.terminal?.journalFile);
  ok('390 项旧契约不受影响：第一版词表仍在兜底', Array.isArray(m.commands.intents));
}

console.log('# 10. 书架：导入、书单、进度、脏输入');
{
  const r = rig();
  r.dir(path.resolve('/virtual', 'books'));
  ok('空书架时没有进度', r.t.progress() === null && r.t.books().length === 0);
  ok('只收 txt / md，epub 直接拒', r.t.importBook('三体.epub', 'x'.repeat(200)).ok === false);
  ok('太短的正文不收', r.t.importBook('短.txt', '太短了').ok === false);

  // 恶意文件名单独一个环境测，别污染下面「读到的是刚导入那本」的断言。
  const evilRig = rig();
  evilRig.dir(path.resolve('/virtual', 'books'));
  const evil = evilRig.t.importBook('../逃出书架.txt', '窗外落着雪，她把书翻到下一页。'.repeat(3));
  ok('名字里的路径被打平，写不出 books/', evil.ok === true && !evil.name.includes('..') && !evil.name.includes('/'));
  ok('落盘位置仍在 books/ 里',
    [...evilRig.files.keys()].every(k => path.dirname(k) === path.resolve('/virtual', 'books')));

  const good = r.t.importBook('三体3.txt', '给岁月以文明，而不是给文明以岁月。'.repeat(6));
  ok('导入成功并报字数', good.ok === true && good.chars > 100);
  ok('书单里能看到这本', r.t.books().some(b => b.name === '三体3.txt'));
  const p = r.t.progress();
  ok('还没读时进度是 0%', p && p.book === '三体3.txt' && p.cursor === 0 && p.percent === 0);

  r.t.setEnabled('reading', true);
  r.t.onRoom({ state: 'read' });
  r.now(r.now() + 91_000);
  r.t.tick(r.now());
  ok('她在书架前读到的就是刚导入的那本', (r.t.last.reading?.text || '').includes('给岁月以文明'));
  ok('进度随投喂往前走', r.t.progress().cursor > 0);
  ok('status.reading 报得出开关、书数与进度',
    r.t.status().reading.enabled === true && r.t.status().reading.books >= 1 && !!r.t.status().reading.progress);
}

console.log('# 11. 正文起点 / 书名清洗 / 删书与换书（v0.26）');
{
  // 目录里的标题一行一条挨得紧，正文的章节之间隔得远 —— 靠疏密认正文，不靠关键词。
  const toc = [
    '某某全集', '', '版权信息', '书名：某某', '作者：某人', '版权归某某文化所有', '',
    '第一章 开端', '第二章 相遇', '第三章 别离', '第四章 归来', '',
    '第一章 开端', '', '他推开门，屋里只有一盏灯。', '第二章 相遇', '', '她坐在窗边，手里翻着一本书。'
  ].join('\n');
  const s = findBodyStart(toc);
  ok('跳过版权页和目录，落在正文第一章', toc.slice(s, s + 5) === '第一章 开');
  ok('版权页那些字不会进她嘴里', !toc.slice(s).includes('版权归'));
  ok('全角空格缩进的标题也认', findBodyStart('　　第一章　夜\n\n' + '正文。'.repeat(300) + '\n第二章　晨') === 0);
  ok('没有目录时从第一个标题读起', findBodyStart('第一章 夜\n\n' + '正文。'.repeat(300) + '\n第二章 晨') === 0);
  ok('整本没有章节标题就从头读', findBodyStart('窗外落着雪，她把书翻到下一页。') === 0);
  ok('空文本返回 0', findBodyStart('') === 0);

  ok('去掉下载站的括号和副本编号',
    cleanBookTitle('三体全集（共3册） (刘慈欣) (z-library.sk, 1lib.sk, z-lib.sk)(1).txt') === '三体全集（共3册）(刘慈欣)');
  ok('干净书名原样不动', cleanBookTitle('红楼梦.txt') === '红楼梦');
  ok('书名尾巴上的网址去掉', cleanBookTitle('小说 - www.abc.com.txt') === '小说');
  ok('分册号不是副本编号，保留', cleanBookTitle('文明之光(1).txt') === '文明之光(1)');
  ok('原文换行压成一行进处境', !firstPersonReading('第一行\n\n\n第二行', '某书').includes('\n'));

  // 正在读的那本被删掉：不能整架停摆，要接着读架上剩下的。
  const a = rig();
  a.dir(path.resolve('/virtual', 'books'));
  a.t.importBook('a.txt', '甲段落的正文内容，一节一节往下写。'.repeat(6));
  a.t.importBook('b.txt', '乙段落的正文内容，一节一节往下写。'.repeat(6));
  a.t.setEnabled('reading', true);
  a.t.onRoom({ state: 'read' });
  a.now(a.now() + 91_000);
  a.t.tick(a.now());
  ok('先读书架排序第一本', a.t.progress().book === 'a.txt');
  a.files.delete(path.resolve('/virtual', 'books', 'a.txt'));
  a.t.book = null; a.t.bookIndex = null;          // 等价于服务重启后重新摸书架
  a.now(a.now() + 91_000);
  a.t.tick(a.now());
  ok('删掉正在读的书后接着读架上剩下的', (a.t.last.reading?.text || '').includes('乙段落'));
  ok('换书不套旧书的进度', a.t.progress().book === 'b.txt' && a.t.progress().cursor < 200);

  // 读到底：进度要归零落盘，否则重启后又从末尾空读一轮才回到开头。
  const b = rig();
  b.dir(path.resolve('/virtual', 'books'));
  b.t.importBook('短.txt', '短书一共就这么几个字，一会儿就能翻完的。');
  b.t.setEnabled('reading', true);
  b.t.onRoom({ state: 'read' });
  b.now(b.now() + 91_000);
  b.t.tick(b.now());
  ok('短书第一段就读完了', (b.t.last.reading?.text || '').includes('短书一共'));
  b.now(b.now() + 91_000);
  b.t.tick(b.now());
  ok('读完后进度归零并写进 reading.json',
    JSON.parse(b.files.get(PROGRESS)).cursor === 0 && b.t.progress().percent === 0);
}

console.log('\n# 12. P4 收尾：读书笔记 / epub / 换书 / 抖音当下感知');
{
  const chunk = '他推开门，屋里只有一盏灯。她把书翻到下一页，纸上有淡淡的墨味。';
  const note = readingNote(chunk);
  const quote = note.replace(/^我记下了一句：「/, '').replace(/」$/, '');
  ok('读书笔记是原文里挑出来的一句', note.startsWith('我记下了一句：「') && quote.length > 0 && chunk.includes(quote));
  ok('笔记不编造：空段返回空', readingNote('') === '' && readingNote(null) === '');
  ok('笔记不塞整段、长度有上限', readingNote('很长的一句话没有标点'.repeat(30)).length < 100);
  const clean = htmlToText('<p>甲&amp;乙</p><script>bad()</script><br><h2>丙</h2>');
  ok('XHTML 去标签、脚本与实体', !clean.includes('<') && !clean.includes('bad') && clean.includes('甲&乙') && clean.includes('丙'));

  // 纯 Node 手搓一个最小 EPUB(ZIP)：stored + deflate 两种条目、OPF spine 倒序。
  const makeZip = (files) => {
    const locals = [], centrals = [];
    let offset = 0;
    for (const f of files) {
      const name = Buffer.from(f.name, 'utf8');
      const raw = Buffer.from(f.data, 'utf8');
      const body = f.deflate ? zlib.deflateRawSync(raw) : raw;
      const method = f.deflate ? 8 : 0;
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(method, 8);
      lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(raw.length, 22);
      lh.writeUInt16LE(name.length, 26);
      locals.push(lh, name, body);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(method, 10);
      ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(raw.length, 24);
      ch.writeUInt16LE(name.length, 28);
      ch.writeUInt32LE(offset, 42);
      centrals.push(ch, name);
      offset += 30 + name.length + body.length;
    }
    const cd = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, eocd]);
  };
  const opf = '<?xml version="1.0"?><package><manifest>'
    + '<item id="c1" href="chap1.xhtml"/><item id="c2" href="chap2.xhtml"/></manifest>'
    + '<spine><itemref idref="c2"/><itemref idref="c1"/></spine></package>';
  const epub = makeZip([
    { name: 'mimetype', data: 'application/epub+zip' },
    { name: 'OEBPS/content.opf', data: opf },
    { name: 'OEBPS/chap1.xhtml', data: '<html><body><h1>第一章</h1><p>外面下着雪，屋里只有一盏灯。</p></body></html>' },
    { name: 'OEBPS/chap2.xhtml', data: '<html><body><p>第二章&nbsp;天亮了。</p></body></html>', deflate: true },
    { name: 'OEBPS/noise.css', data: 'body{}' }
  ]);
  const book = epubToText(epub);
  ok('epub 两种压缩方式都读得出', book.includes('第一章') && book.includes('第二章'));
  ok('epub 按 OPF spine 排章节', book.indexOf('第二章') < book.indexOf('第一章'));
  ok('epub 不把 css / 标签带进正文', !book.includes('body{}') && !book.includes('<p>'));
  ok('不是 zip 就返回空，不编内容', epubToText(Buffer.from('根本不是书')) === '');

  // 换书：进度归零、旧感知清掉、下一拍立刻读新书。
  const c = rig();
  c.dir(path.resolve('/virtual', 'books'));
  // 中文书名按码点排序时「乙」在「甲」前，所以文件名加 a/b 前缀把顺序钉死。
  c.t.importBook('a甲.txt', '甲书的开头，写着一个很长很长的故事，慢慢往下读。'.repeat(4));
  c.t.importBook('b乙.txt', '乙书的开头，写着另一个很长很长的故事，慢慢往下读。'.repeat(4));
  c.t.setEnabled('reading', true);
  c.t.onRoom({ state: 'read' });
  c.now(c.now() + 91_000);
  c.t.tick(c.now());
  ok('先读书架排序第一本', (c.t.last.reading?.text || '').includes('甲书') && c.t.progress().book === 'a甲.txt');
  const sw = c.t.switchBook('b乙.txt', c.now());
  ok('换到架上真有的那本', sw.ok === true && sw.title.includes('乙'));
  ok('换书进度归零并落盘', c.t.progress().book === 'b乙.txt' && c.t.progress().cursor === 0);
  ok('换书清掉上一本那段的感知', c.t.last.reading === null);
  ok('拒绝架上没有的书名', c.t.switchBook('不存在.txt').ok === false);
  c.now(c.now() + 1000);
  c.t.tick(c.now());
  ok('换书后不用等 90 秒就读新书', (c.t.last.reading?.text || '').includes('乙书'));
  ok('status 报出书单和清洗后的书名',
    c.t.status().reading.titles.length === 2 && c.t.status().reading.title.includes('乙'));

  const obs2 = {
    videoId: 'v2', title: '一个视频', author: '某人', observedAt: 940_000,
    playback: { time: 1.5, duration: 134 }
  };
  const dt = firstPersonDouyin(obs2, { now: 1_000_000 });
  ok('抖音当下感知带时长', dt.includes('2 分 14 秒'));
  ok('抖音当下感知带看到第几秒', dt.includes('第 2 秒'));
  ok('没有 playback 时还是原来那句',
    !firstPersonDouyin({ videoId: 'v3', title: '视频', observedAt: 940_000 }, { now: 1_000_000 }).includes('分'));
}

console.log(`\ntest-p3: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
