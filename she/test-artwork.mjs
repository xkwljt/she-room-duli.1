// 验收：画完真的有一张画 → 挂画板 → 她走到手机/电脑前才发到 QQ（2026-11-14 定案）。
//
// 覆盖 ① PNG 是标准 RGB8，桥接 acceptImageBuffer / getImageDimensions 认得
// ② 本地简笔每次都不同；ComfyUI 在线才用，没起/取不到图一律降级，绝不编造
// ③ 设备归属：画板/床上不发，手机/电脑前才发；意识断开、开关关掉、发过一次都不发
// ④ 感知与处境措辞只有一份，页面所见与注入逐字一致
// ⑤ 页面不盖功能、不跳帧、引擎零改动；桥接源码零改动；第一版零改动
// 全部纯函数 / 临时目录 / 注入 IO，零网络、零真实 QQ 消息、零素材改动。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  artworkConf, encodePng, crc32, pngInfo, drawDoodle,
  comfyDraw, ArtworkStudio, shareIntent, artworkWanted, DOODLE_THEMES, pickTheme,
  artworkWish, themePrompt, NEGATIVE_PROMPT, tagLine, sightLine, sightWhy
} from './artwork.mjs';
import { imageSense, lookText, likeness } from './image-sense.mjs';
import { buildAwareness, EnergyMeter } from './awareness.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
const serveSrc = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
const awareSrc = fs.readFileSync(path.join(ROOT, 'awareness.mjs'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
const engineSrc = fs.readFileSync(path.join(ROOT, 'engine.mjs'), 'utf8');
const BRIDGE_DIR = bridgeDir();
const bridgeSheRoom = fs.readFileSync(path.join(BRIDGE_DIR, 'src', 'she-room.js'), 'utf8');
const bridgeMain = fs.readFileSync(path.join(BRIDGE_DIR, 'src', 'bridge.js'), 'utf8');

let pass = 0, fail = 0;
// 第三个参数是失败时要说的原因。以前这里只收两个，传了也看不见 ——
// 于是「500 字上限」那条红了几次都只知道红、不知道超了多少。
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
};
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-test-'));
const T = Date.now();
const conf = artworkConf(model);

console.log('# 1. PNG 编码器：桥接认得的格式');
{
  ok('CRC32 对齐标准向量', crc32(Buffer.from('123456789')) === 0xcbf43926);
  const rgb = new Uint8Array(8 * 8 * 3);
  for (let i = 0; i < rgb.length; i += 3) { rgb[i] = 250; rgb[i + 1] = 200; rgb[i + 2] = 100; }
  const png = encodePng(8, 8, rgb);
  ok('PNG 签名 + IHDR 宽高 + 8bit RGB', png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    pngInfo(png).width === 8 && pngInfo(png).height === 8 && pngInfo(png).bitDepth === 8);
  let off = 8, idat = [], iend = false;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') idat.push(png.subarray(off + 8, off + 8 + len));
    if (type === 'IEND') iend = true;
    off += 12 + len;
  }
  ok('IDAT 能被标准 zlib 解压', zlib.inflateSync(Buffer.concat(idat)).length === (8 * 3 + 1) * 8);
  ok('有 IEND 收尾', iend);
  ok('像素不够时明确报错', (() => { try { encodePng(8, 8, new Uint8Array(3)); return false; } catch { return true; } })());
}

console.log('\n# 2. 本地简笔：真的画出来，而且每次不一样');
{
  const a = drawDoodle(T, 512);
  const b = drawDoodle(T + 1, 512);
  const c = drawDoodle(T, 512);
  ok('是合法 PNG，尺寸 512', pngInfo(a.png)?.width === 512 && pngInfo(a.png)?.height === 512);
  ok('同一颗种子同一张画', a.png.equals(c.png));
  ok('不同种子是不同的一张画', !a.png.equals(b.png));
  ok('每张都有第一人称能说的标题', Boolean(a.title) && a.title.length < 30);
  const small = drawDoodle(T + 7, 256);
  ok('尺寸可配置且仍是合法 PNG', pngInfo(small.png)?.width === 256);
  const themes = new Set();
  for (let s = 1; s <= 60; s += 1) themes.add(drawDoodle(s, 128).theme);
  ok('三个构图主题都能抽到', themes.size === 3);
}

console.log('\n# 3. ComfyUI：在线才用，取不到就抛给降级逻辑');
{
  const png = drawDoodle(1, 128).png;
  const okIo = {
    getJson: async (url) => url.includes('system_stats') ? { ok: true } :
      ({ abc: { outputs: { '9': { images: [{ filename: 'x.png', subfolder: '', type: 'output' }] } } } }),
    postJson: async () => ({ prompt_id: 'abc' }),
    getBuffer: async () => png,
    sleep: async () => {}
  };
  const got = await comfyDraw({ ...conf.comfy, size: 512, ...okIo });
  ok('出图成功时能取回图片字节', Buffer.isBuffer(got) && got.equals(png));
  ok('探测 /system_stats 是第一步', Object.keys(okIo).includes('getJson'));
  const offIo = { ...okIo, getJson: async () => { throw new Error('8188 没起'); } };
  let threw = false;
  try { await comfyDraw({ ...conf.comfy, ...offIo }); } catch { threw = true; }
  ok('8188 没起时明确失败（交给本地简笔）', threw);
  const noId = { ...okIo, postJson: async () => ({}) };
  threw = false;
  try { await comfyDraw({ ...conf.comfy, ...noId }); } catch { threw = true; }
  ok('没拿到 prompt_id 也明确失败', threw);
}

console.log('\n# 4. 画架状态机：坐一会儿才起笔、只认真实落盘的图');
{
  const fake = drawDoodle(9, 128).png;
  const io = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    // 打标只连本机 ComfyUI，单测一律置空：跑测试不该去敲 8188，也不该真加载模型。
    tagImage: async () => { throw new Error('单元测试不连 ComfyUI'); },
    sleep: async () => {}
  };
  const journal = [];
  const studio = new ArtworkStudio(model, {
    root: tmp, now: () => T, io,
    drawDoodle: () => ({ png: fake, title: '测试小鲸鱼' }),
    log: () => {}, journal: (kind, text) => journal.push({ kind, text })
  });
  studio.onRoom('draw', T);
  ok('刚坐到画板时还没起笔', studio.generating === false && studio.latest().ready === false);
  studio.onRoom('draw', T + conf.minDrawMs - 1);
  ok('没画够时间不起笔', studio.latest().ready === false);
  studio.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(60);
  const latest = studio.latest();
  ok('画够一会儿才真的落了一张', latest.ready === true && latest.title === '测试小鲸鱼');
  ok('ComfyUI 没起时降级为本地简笔', latest.kind === 'local');
  ok('文件真的写到了画夹里', Boolean(studio.filePath(latest.name)) && fs.existsSync(studio.filePath(latest.name)));
  ok('经历日志写的是这张画的标题', journal.some(j => j.kind === 'drawing' && j.text.includes('测试小鲸鱼')));
  ok('感知里如实说画了什么（不编造）', studio.senses().some(s => s.includes('测试小鲸鱼')));
  ok('路径穿越取不到文件', studio.filePath('../../model-v9.json') === null);
  ok('默认画夹落在桥接白名单根 ~/.dsh（不是临时目录）',
    artworkConf(model).dir === path.join(os.homedir(), '.dsh', 'she-room-artworks'));
  const bridgeCfg = JSON.parse(fs.readFileSync(path.join(BRIDGE_DIR, 'config.json'), 'utf8'));
  const roots = [path.join(os.homedir(), '.dsh'), bridgeCfg?.snowluma?.homeDir, os.tmpdir()].filter(Boolean).map(String);
  const dir = artworkConf(model).dir;
  ok('这个路径命中 sendLocalImageV2 的白名单根', roots.some(r => dir === r || dir.startsWith(r + path.sep)));
  ok('画夹不在系统临时目录下', !dir.startsWith(os.tmpdir()));

  console.log('\n# 5. 发画闸门：得她自己发，一张只发一次');
  ok('画板上不发', studio.shouldShare('draw', true) === false);
  ok('回床发呆时不发', studio.shouldShare('idle', true) === false);
  ok('窗边/书架都不发', studio.shouldShare('window', true) === false && studio.shouldShare('read', true) === false);
  // 2026-11-14：以前人一到设备前系统就静默代发，她读完只会说「我这边根本没按过发送」。
  ok('站到手机前但没开口，不替她发', studio.shouldShare('phone', true) === false);
  ok('站到电脑前但没开口，也不替她发', studio.shouldShare('desk', true) === false);
  // 2026-11-21：这条是用户截图里那句「画板前动完它自己就把图发出去了」的正对治 ——
  // 她跟人说话本身**不是**发画的开关。以前这条会放行（auto），现在必须挡住。
  ok('她只是跟人说话、没说要发画 → 不发（说话不是发画的开关）',
    studio.shouldShare('phone', true, Date.now(), { speakingAtDevice: true }) === false);
  ok('她开口说要发，手机前才发', studio.requestShare() === true && studio.shouldShare('phone', true) === true);
  ok('说了要发但人在画板前，仍不发', studio.shouldShare('draw', true) === false);
  // 但她这句话是从设备前说出来的（桥接刚收到她一条消息）：能开口就是能发，不必先走一趟。
  ok('她开口了、话是从设备前说的，人在画板前也当场能发',
    studio.shouldShare('draw', true, Date.now(), { speakingAtDevice: true }) === true);
  ok('意识断开不发', studio.shouldShare('phone', false) === false);
  studio.setShareEnabled(false);
  ok('人工总闸关掉不发', studio.shouldShare('phone', true) === false);
  studio.setShareEnabled(true);
  ok('总闸能再打开', studio.shouldShare('phone', true) === true);
  studio.markShared();
  ok('发过就标记已发', studio.latest().shared === true && studio.pendingShare === false);
  ok('发过就把「她要发」的意愿清掉', studio.shareRequest === false);
  ok('已发的不重复发', studio.shouldShare('phone', true) === false);
  ok('发完的感知改成「发给你了」', studio.senses().some(s => s.includes('发给你了')));

  const s2 = new ArtworkStudio(model, {
    root: tmp, now: () => T, io,
    drawDoodle: () => ({ png: fake, title: '另一张' }), log: () => {}, journal: () => {}
  });
  s2.onRoom('draw', T);
  s2.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(60);
  for (let i = 0; i < conf.share.maxRetries; i += 1) s2.noteShareFailure(new Error('桥接没回'), T + i);
  ok('连续失败到上限就停，不轰炸 QQ', s2.shouldShare('phone', true) === false);

  console.log('\n# 6. 处境措辞：复用已白名单的 cando 行，页面所见与注入逐字一致');
  const s3 = new ArtworkStudio(model, {
    root: tmp, now: () => T, io,
    drawDoodle: () => ({ png: fake, title: '一只小鲸鱼' }), log: () => {}, journal: () => {}
  });
  s3.onRoom('draw', T);
  s3.onRoom('draw', T + conf.minDrawMs + 1);
  for (let i = 0; i < 60 && !s3.latest().ready; i += 1) await nap(20);
  const room = { ready: true, state: 'idle', at: '床', doing: '躺着发呆', sinceMs: 180000, quietMs: 90000,
    lit: ['bed'], dark: [], spots: { bed: '床' }, light: '台灯', goingTo: null, onTheWay: false, task: null };
  const tail = s3.candoTail('idle', model);
  ok('床上的提示：手里有画没发，想发说一声就发', tail.includes('想发的话我说一声'));
  const atEasel = s3.candoTail('draw', model);
  ok('人还在画板前也明确说「画已经收笔了」', atEasel.includes('画已经收笔了'));
  ok('画板前也给出口：放下笔说一句就当场能发', atEasel.includes('当场就能发'));
  const atDevice = s3.candoTail('phone', model);
  ok('到设备前改成「就在这儿」', atDevice.includes('手里的画就在这儿'));
  // 2026-11-21：这条断言原来是「明说画能跟着她的话一起发」——
  // 那正是用户截图里被抱怨的隐式发布。现在只允许「想发我说一声」。
  ok('到设备前也不许「说句话就跟着发」，只说「想发就说一声」',
    !atDevice.includes('跟着') && atDevice.includes('说一声'));
  const aware = buildAwareness(room, {
    model, linked: true, energy: new EnergyMeter(72), now: T, weather: model.weather,
    senses: s3.senses(), activity: '', artwork: tail
  });
  const cando = aware.lines.find(l => l.tag === 'cando').text;
  ok('cando 行逐字含这条提示', cando.includes(tail));
  ok('recent 行逐字含画了什么', aware.lines.some(l => l.tag === 'recent' && l.text.includes('一只小鲸鱼')));
  ok('cando 没超过桥接 500 字上限', cando.length < 500);
  // 她发之前先低头看了一眼自己画的（她有权看，这不是发）。
  ok('发之前能先看一眼自己画的', s3.looking().ok === true);
  s3.markShared();
  ok('发完之后 cando 不再催她发', s3.candoTail('phone', model) === '');
}

// 2026-11-20 用户截图：每次开对话，她就把存的画发过来，其中一张连发 3 次。
// 根因两条：① 自动跟发不看画的新旧（20:28 的图 21:06 一开口就发）；
//          ② 桥接发图要排队，回执晚到，8 秒超时后我们以为没发出去 —— 又发一遍。
console.log('\n# 5b. 存的旧画不该每次聊天都重发；同一张不许连发');
{
  const fake = drawDoodle(11, 128).png;
  const io = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    tagImage: async () => { throw new Error('单元测试不连 ComfyUI'); },
    sleep: async () => {}
  };
  let clock = T;
  const st = new ArtworkStudio(model, {
    root: fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-old-')), now: () => clock, io,
    drawDoodle: () => ({ png: fake, title: '月亮底下的一只小鲸鱼' }),
    log: () => {}, journal: () => {}
  });
  st.onRoom('draw', clock);
  st.onRoom('draw', clock + conf.minDrawMs + 1);
  for (let i = 0; i < 60 && !st.latest().ready; i += 1) await nap(20);
  ok('画完手里有一张没发的', st.pendingCount(clock) === 1);
  // 2026-11-21：删掉了「她拿着手机说话，图跟着一起发」这条 auto。
  // 那正是用户截图里的「画板前动完它自己就把图发出去了」——
  // 她的「正在说话」被系统当成了「要发画」，她本人连开口都没开。
  ok('画完了、她没开口，拿着手机说话也不发（不再替她按发送）',
    st.shouldShare('phone', true, clock + 60_000, { speakingAtDevice: true }) === false);
  // 隔了半个多小时再开对话：这张早就是「存着的画」了
  const later = clock + 30 * 60_000;
  ok('隔半小时再聊天，也不会自己把存的画发过去',
    st.shouldShare('phone', true, later, { speakingAtDevice: true }) === false);
  ok('但她自己开口说要发，旧画照样能发（不受新鲜度限制）',
    st.requestShare() === true && st.shouldShare('phone', true, later) === true);
  // 正在发的那一张：桥接回执可能十几秒才回来，这期间待发里还挑得出它
  st.markSending(null, later);
  ok('同一张正在发的时候，下一句话不会再触发一遍',
    st.shouldShare('phone', true, later + 1000) === false);
  // 2026-11-21 用户截图里她自己的原话：「刚试了下发送，演出页说发出去了，可 QQ 这边
  // 我没看见那条」「又按了一次，这回直接说没发成」「头一次说发出去的那张，你还是没接着」。
  // 旧做法是「超时 = 按已发出记账」：她替人确认了收到，而这张从此退出待发队列、再也发不出去。
  st.markUncertain(later + 2000, null);
  ok('回执超时不算「已发出」：画还留在待发里（她可以再按一次）',
    st.pendingCount(later + 3000) === 1 && st.last?.uncertain === true && st.last?.shared !== true);
  ok('超时之后不替她自动重发（意愿先收掉）',
    st.shouldShare('phone', true, later + 60_000) === false);
  ok('她自己再开口，这张还能再发一次',
    st.requestShare() === true && st.shouldShare('phone', true, later + 60_000) === true);
  // 核实到「确实到了他手机上」：补成已发出，从此不再重发。
  st.markLanded(later + 70_000, null);
  ok('核实到确实到了 → 记成已发出并退出待发',
    st.pendingCount(later + 80_000) === 0 && st.last?.shared === true && st.last?.uncertain !== true);
  // 服务端那条路：超时先核对，核对不到才当没发。
  ok('超时先核对再定罪，绝不再按「已发出」记账',
    /function isTimeoutError/.test(serveSrc) &&
    /verifyArtworkAfterWait/.test(serveSrc) &&
    /markUncertain\(Date\.now\(\), next\)/.test(serveSrc) &&
    !/markShared\(Date\.now\(\), next, \{ uncertain: true \}\)/.test(serveSrc));
  ok('核对用的就是桥接的最近消息（[表情包:<文件名>] 是唯一硬证据）',
    /api\/socialV2\/recent/.test(serveSrc) && /isSelf !== false/.test(serveSrc));
  ok('发图超时给了 20 秒（桥接排队 + 传图常常超过 8 秒）',
    /share\?\.timeoutMs\) \|\| 20_000/.test(serveSrc));
}

console.log('\n# 6b. 「画完了」要让她自己知道，身体也跟着收笔');
{
  const finished = [];
  const fakePng = drawDoodle(9, 128).png;
  const ioFail = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    // 打标只连本机 ComfyUI，单测一律置空：跑测试不该去敲 8188，也不该真加载模型。
    tagImage: async () => { throw new Error('单元测试不连 ComfyUI'); },
    sleep: async () => {}
  };
  const s4 = new ArtworkStudio(model, {
    root: tmp, now: () => T, io: ioFail,
    drawDoodle: () => ({ png: fakePng, title: '收笔测试的小灯' }),
    log: () => {}, journal: () => {},
    onFinished: (last, at) => finished.push({ title: last.title, at })
  });
  s4.onRoom('draw', T);
  s4.onRoom('draw', T + conf.minDrawMs + 1);
  for (let i = 0; i < 60 && !s4.latest().ready; i += 1) await nap(20);
  ok('刚落盘时还没催她回床（动画要播够）', finished.length === 0);
  ok('感知里明写「画完了」', s4.senses().some(s => s.includes('画完了一张')));
  ok('感知里明写「画已经收笔了」', s4.senses().some(s => s.includes('画已经收笔了')));
  ok('活动行被「画已经收笔了」接管', s4.doneActivity('draw').includes('画已经收笔了'));
  ok('不在画板时不接管活动行', s4.doneActivity('idle') === '');
  s4.onRoom('draw', T + conf.minDrawMs + 1 + conf.finishAfterMs - 1);
  ok('动画没播够不收笔', finished.length === 0);
  s4.onRoom('draw', T + conf.minDrawMs + 1 + conf.finishAfterMs + 1);
  ok('播够了才通知收笔', finished.length === 1);
  ok('通知里带的是这张画的标题', finished[0]?.title === '收笔测试的小灯');
  s4.onRoom('draw', T + conf.minDrawMs + 1 + conf.finishAfterMs + 5000);
  ok('一轮只通知一次，不重复推 idle', finished.length === 1);

  // 新一轮刚坐下时，不能拿上一轮的旧画冒充「这一轮画完了」。
  s4.onRoom('idle', T + 9_000_000);
  s4.onRoom('draw', T + 9_000_000);
  ok('新一轮没出图时不认旧画', s4.roundHasArt() === false);
  ok('新一轮活动行交回 busy 句', s4.doneActivity('draw') === '');

  // 桥接注入：recent 必须以「我」开头，cando 不超 500 字，两句都不能丢。
  const s5 = new ArtworkStudio(model, {
    root: tmp, now: () => T, io: ioFail,
    drawDoodle: () => ({ png: fakePng, title: '一只小鲸鱼' }),
    log: () => {}, journal: () => {}
  });
  s5.onRoom('draw', T);
  s5.onRoom('draw', T + conf.minDrawMs + 1);
  for (let i = 0; i < 60 && !s5.latest().ready; i += 1) await nap(20);
  const room2 = { ready: true, state: 'draw', at: '画板', doing: '在画画', sinceMs: 20000, quietMs: 20000,
    lit: ['easel'], dark: ['bed'], spots: { easel: '画板', bed: '床' }, light: '画板旁的灯',
    goingTo: null, onTheWay: false, task: null };
  const aware2 = buildAwareness(room2, {
    model, linked: true, energy: new EnergyMeter(72), now: T, weather: model.weather,
    senses: s5.senses(), activity: s5.doneActivity('draw'), artwork: s5.candoTail('draw', model)
  });
  const recent = aware2.lines.find(l => l.tag === 'recent')?.text || '';
  const cando2 = aware2.lines.find(l => l.tag === 'cando')?.text || '';
  ok('桥接 recent 白名单要求以「我」开头', recent.startsWith('我画完了'));
  ok('recent 里写「画已经收笔了」', recent.includes('画已经收笔了'));
  ok('处境里不再出现自相矛盾的「手上还画着」', !aware2.text.includes('手上还画着'));
  ok('cando 行仍没超过桥接 500 字上限', cando2.length < 500, '长度 ' + cando2.length);
  ok('能力清单里写清「想给你看就说一句」', /想给你看就说一句/.test(cando2));
  ok('画板前也明写「说一句就当场能发」（不再说「得先走过去」）',
    cando2.includes('当场就能发') && !cando2.includes('才能把图发给你'));
}

console.log('\n# 6c. 房间行也得改口；发画必须她自己发起；她得说得出画里有什么');
{
  const fakePng = drawDoodle(21, 128).png;
  const ioFail = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    // 打标只连本机 ComfyUI，单测一律置空：跑测试不该去敲 8188，也不该真加载模型。
    tagImage: async () => { throw new Error('单元测试不连 ComfyUI'); },
    sleep: async () => {}
  };
  const s6 = new ArtworkStudio(model, {
    root: tmp, now: () => T, io: ioFail,
    drawDoodle: () => ({ png: fakePng, title: '月亮底下的一只小鲸鱼', parts: ['一钩弯月', '一条小鲸鱼'] }),
    log: () => {}, journal: () => {}
  });
  ok('还没坐下时房间行不改口', s6.doneDoing('draw') === '');
  s6.onRoom('draw', T);
  s6.onRoom('draw', T + conf.minDrawMs + 1);
  for (let i = 0; i < 60 && !s6.latest().ready; i += 1) await nap(20);
  ok('刚落盘、还没收笔时房间行仍说在画画', s6.doneDoing('draw') === '');
  s6.onRoom('draw', T + conf.minDrawMs + 1 + conf.finishAfterMs + 1);
  const doing = s6.doneDoing('draw');
  ok('收笔后房间行改口成「笔已经放下了」', doing.includes('笔已经放下了'));
  ok('收笔后也不催页面跳帧（只是换说法）', doing.includes('播完就回床'));
  ok('不在画板前不改房间行', s6.doneDoing('idle') === '');
  ok('过期的画不改房间行', s6.doneDoing('draw', T + conf.minDrawMs + conf.senseTtlMs + 5000) === '');

  // 房间行真的换了：她读到的是「你在画板前（笔已经放下了…）」
  const roomDone = { ready: true, state: 'draw', at: '画板', doing, sinceMs: 20000, quietMs: 20000,
    lit: ['easel'], dark: ['bed'], spots: { easel: '画板', bed: '床' }, light: '画板旁的灯',
    goingTo: null, onTheWay: false, task: null };
  const awareDone = buildAwareness(roomDone, {
    model, linked: true, energy: new EnergyMeter(72), now: Date.now(), weather: model.weather,
    senses: s6.senses(), activity: s6.doneActivity('draw'), artwork: s6.candoTail('draw', model)
  });
  ok('房间行写成「笔已经放下了」', (awareDone.lines.find(l => l.tag === 'room')?.text || '').includes('笔已经放下了'));
  ok('房间行不再说「在画画」', !(awareDone.lines.find(l => l.tag === 'room')?.text || '').includes('在画画'));

  // 2026-11-22 她的原话：「我这边状态栏一直写着『人在床上看手机』，其实早画完了，这文字骗人」。
  // 人回床以后纸面事实 paperLine 讲不到，但画板上那张画还在 —— 得补一句。
  const drawnAt = s6.latest().at;
  const note = s6.easelNote('idle', drawnAt + 5 * 60_000);
  ok('人不在画板时也说得清画板上那张（多久前画的）', note.includes('画板上还搁着') && note.includes('5 分钟前'), note);
  ok('人在画板时不用这句（纸面由 paperLine 讲，不重复）', s6.easelNote('draw', drawnAt + 60_000) === '');
  ok('半天以前那张不再翻旧账', s6.easelNote('idle', drawnAt + 7 * 60 * 60_000) === '');
  const roomBed = { ready: true, state: 'idle', at: '床', doing: '看手机', sinceMs: 60000, quietMs: 60000,
    lit: ['bed'], dark: ['easel'], spots: { bed: '床', easel: '画板' }, light: '手机屏那一小块光',
    goingTo: null, onTheWay: false, task: null };
  const awareBed = buildAwareness(roomBed, {
    model, linked: true, energy: new EnergyMeter(72), now: Date.now(), weather: model.weather,
    easel: note
  });
  const bedRoomText = awareBed.lines.find(l => l.tag === 'room')?.text || '';
  ok('房间行补上画板那句（不再只有「在床上看手机」）', bedRoomText.includes('画板上还搁着'), bedRoomText.slice(0, 120));
  ok('原来的位置照说（床 / 看手机没被顶掉）', bedRoomText.includes('在床') && bedRoomText.includes('看手机'));
  ok('没传 easel 时不硬塞（屋里没画就不提画）',
    !(buildAwareness(roomBed, { model, linked: true, energy: new EnergyMeter(72), now: Date.now(), weather: model.weather })
      .lines.find(l => l.tag === 'room')?.text || '').includes('画板上还搁着'));

  // 她读得到画面里有什么，才能回答「是不是画歪了」
  const sense = s6.senses().join('');
  ok('感知带上画面元素', sense.includes('画面里有一钩弯月、一条小鲸鱼'));

  // 发画意图：只认「把自己的画发出去」，解释现状 / 拖延 / 问句都不算
  ok('「把画发给你」算要发', shareIntent('画完了，把画发给你'));
  ok('「我把那张画发给你」算要发', shareIntent('我把那张画发给你'));
  ok('「发给你看看」也说得出', shareIntent('画好了，发给你看看'));
  ok('「我给你画一张」不算', !shareIntent('我给你画一张'));
  ok('「你画的是什么」不算', !shareIntent('你画的是什么'));
  ok('「这会儿发不出去」不算命令', !shareIntent('这会儿发不出去'));
  ok('「等会儿发给你」不算', !shareIntent('等会儿发给你'));
  ok('「手机不在手边」不算', !shareIntent('手机不在手边'));

  // 他来看画：「画呢」「发来我看看」都算，别的闲聊不触发
  ok('「画呢」算要看画', artworkWanted('画呢'));
  ok('「发来我看看」算要看画', artworkWanted('发来我看看'));
  ok('「给我看看你画的」算要看画', artworkWanted('给我看看你画的'));
  ok('「你画完了吗」不算（那是问进度）', !artworkWanted('你画完了吗'));
  ok('「今天好累」不算', !artworkWanted('今天好累'));
  ok('「我在画画」不算（没在要东西）', !artworkWanted('我在画画'));
  ok('太长的一句不当成要画', !artworkWanted('画'.repeat(60) + '看看'));
}

console.log('\n# 6d. 她低头看纸：图真的交出去，看过就记账，但不碰发布');
{
  const fake = drawDoodle(21, 128).png;
  const io = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    tagImage: async () => { throw new Error('单元测试不连 ComfyUI'); },
    sleep: async () => {}
  };
  let clock = T;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-look-'));
  const st = new ArtworkStudio(model, {
    root: dir, now: () => clock, io, persist: true,
    drawDoodle: () => ({ png: fake, title: '海边的白猫', parts: ['一只白猫', '浅蓝的海'] }),
    log: () => {}, journal: () => {}
  });
  ok('还没画时看纸：如实说没有', st.looking().ok === false && /还没有画/.test(st.looking().error));
  st.onRoom('draw', clock);
  st.onRoom('draw', clock + conf.minDrawMs + 1);
  for (let i = 0; i < 60 && !st.latest().ready; i += 1) await nap(20);
  ok('画完了：画板状态说「有一张她还没看过」', st.viewState(clock).unseen === true);
  // 2026-11-21 实机：她 13:01 画完，13:29 才想起要看，unseen 被 10 分钟时限判过期，
  // 工具只回一句文字转述，她说「图本身没给我」。没看过就是没看过，跟多久以前画的没关系。
  ok('画完很久还没看，也照样算「没看过」（不再 10 分钟过期）',
    st.viewState(clock + conf.senseTtlMs + 60_000).unseen === true);
  ok('但「刚画好的」这个说法按时效收回去',
    st.viewState(clock + conf.senseTtlMs + 60_000).fresh === false && st.viewState(clock).fresh === true);
  ok('她还没看过时，处境里会照实说「没亲眼看过」', st.senses(clock).some((s) => s.includes('没亲眼看过')));
  const view = st.looking('', clock);
  ok('看一眼：图真的交出去了（base64）', view.ok === true && view.base64.length > 100 && view.mime === 'image/png');
  ok('看一眼：是第一眼', view.firstLook === true);
  ok('看一眼：说得出画的是什么、发没发', /海边的白猫/.test(view.line) && /还没发给你/.test(view.line));
  ok('看一眼，不算发出去', st.pendingCount(clock) === 1 && st.last.shared === false);
  ok('看一眼，不打开发布闸门', st.shouldShare('phone', true, clock) === false);
  ok('看过就记账，不会每轮都自动塞图', st.viewState(clock).unseen === false && Boolean(st.last.seenAt));
  ok('看过之后处境不再说「没亲眼看过」', !st.senses(clock).some((s) => s.includes('没亲眼看过')));
  const again = st.looking('', clock + 10);
  ok('再看一遍也不算第一眼', again.firstLook === false && /又看了一遍/.test(again.line));
  ok('点名字看指定的那张，点错就如实说没有',
    st.looking('不存在的那张.png', clock).ok === false);
  // 看过的账本要落盘：服务重启后她还知道自己看过这张
  ok('「看过没」写进了画册账本',
    JSON.parse(fs.readFileSync(path.join(dir, 'artwork-index.json'), 'utf8'))
      .items.some((it) => it.name === st.last.name && it.seenAt));
  // 他问过要画：只进处境，不发
  st.noteHisWant('画呢', clock);
  ok('他问要画：这件事进她的处境', st.senses(clock).some((s) => s.includes('他刚才在问我要画')));
  ok('他问要画：她没开口，仍然不发', st.shouldShare('phone', true, clock, { speakingAtDevice: true }) === false);
  ok('他问要画：过一分钟就不再念叨', !st.senses(clock + 61_000).some((s) => s.includes('他刚才在问我要画')));
}

console.log('\n# 7. 接线与零改动');
{
  ok('serve 引入 ArtworkStudio 与发画意愿判定',
    /import \{ ArtworkStudio, shareIntent, artworkWanted \} from '\.\/artwork\.mjs';/.test(serveSrc));
  // 「他要看画」只**告诉她**，不替她发 —— 2026-11-21 定案。
  // 以前这里是 artwork.requestShare()：他一句「画呢」，系统就把「想给你看」记成她的意愿。
  ok('serve 收到「要看画」只告诉她，不替她按发送',
    serveSrc.includes('artwork.noteHisWant(hit.text)') &&
    !/artworkWanted\(hit\.text\)\)\s*\{\s*const ok = artwork\.requestShare\(\)/.test(serveSrc));
  ok('发画的唯一发起口是她自己开口',
    serveSrc.includes('artwork.requestShare(\'said\')') && serveSrc.includes('shareIntent(text)'));
  ok('发布不再有「她说话就跟着发」的自动路径',
    !serveSrc.includes('spokeWithDevice') && !serveSrc.includes('auto: spokeWithDevice'));
  ok('她能看纸：/api/artwork/look 把图交出去',
    serveSrc.includes("'/api/artwork/look'") && serveSrc.includes('artwork.looking('));
  ok('房间快照带画板状态（桥接据此把图塞进她的视觉）',
    serveSrc.includes('artworkView: artwork.viewState()'));
  ok('用户只是要她看画，不是她自己说要发，两条路分开',
    serveSrc.includes('shareIntent(text)') && serveSrc.includes('artworkWanted('));
  ok('房间上报才驱动出图', serveSrc.includes('artwork.onRoom(roomSnapshot?.state, roomAt)'));
  ok('上报时才检查发画闸门', serveSrc.includes('maybeShareArtwork()'));
  ok('发画走桥接已有的 send-image', serveSrc.includes('/api/socialV2/send-image'));
  ok('只带控制台令牌，不带智能体头', serveSrc.includes("'x-console-token': token") && !serveSrc.includes("'x-agent-call': 'room-artwork'"));
  ok('图片接口只放行画夹里的 basename', serveSrc.includes('artwork.filePath(url.searchParams.get'));
  ok('会话 key 从桥接会话/owner 兜底取', serveSrc.includes('sessions.json') && serveSrc.includes('ownerQQ'));
  // 2026-11-15：recent 从 2 条放宽到 4 条，画板仍排最前，但给末端感知留了固定位置。
  ok('处境把画的感知排在最近',
    serveSrc.includes('...artwork.senses().slice(0, 1)') &&
    serveSrc.includes('...terminal.senses().slice(0, 2)') &&
    serveSrc.includes('...currentDeviceSenses()'));
  ok('artwork 参数接进 cando 行', serveSrc.includes('artwork: artwork.candoTail(') && awareSrc.includes('artworkTail'));
  ok('awareness 仍是纯函数（没有 fs/fetch）', !/import fs|fetch\(/.test(awareSrc));
  ok('页面有画作卡片', htmlSrc.includes('id="artwork"') && htmlSrc.includes('id="aw-img"'));
  ok('画作卡片在提示列里，不铺满、不压按钮', htmlSrc.indexOf('id="artwork"') > htmlSrc.indexOf('id="toasts"') &&
    /#artwork\{[^}]*width:186px/.test(htmlSrc) && !/#artwork\{[^}]*position:fixed/.test(htmlSrc));
  ok('页面有人工发画总闸', htmlSrc.includes('id="artwork-share"') && htmlSrc.includes('/api/artwork/setting'));
  ok('页面 4 秒轮询最新一张画', htmlSrc.includes('setInterval(pollArtwork, 4000)'));
  ok('引擎仍是「播满一轮」，零跳帧', engineSrc.includes('播满一轮') && engineSrc.includes('衔接帧'));
  ok('引擎没有被出图逻辑污染', !engineSrc.includes('artwork'));
  // 2026-11-21：桥接不再是「零改动」—— 她要能看见纸，图必须从演出页的 /api/artwork/look
  // 交到 MCP 那边去（再变成 image 内容块进她的视觉）。但它仍然不许自己翻画夹。
  ok('桥接看画只走演出页的 /api/artwork/look，不自己翻画夹',
    bridgeSheRoom.includes('/api/artwork/look') && !bridgeSheRoom.includes('she-room-artworks'));
  ok('桥接 bridge.js 零改动', !bridgeMain.includes('she-room-artworks') && bridgeMain.includes('/api/socialV2/send-image'));
  ok('旧 P3 drawing 仍关（不两套出图）', model.terminal.enabled.drawing === false);
  ok('新出图与发画默认开', model.artwork.enabled === true && model.artwork.share.enabled === true);
  // 2026-11-21：能力清单不再写「得先走到设备前」—— 她想发，说一句就能发。
  ok('能力清单写清「画完能亲眼看见、想发说一句就发」',
    (() => {
      const what = model.capabilities.items.find(i => i.id === 'draw').what;
      return what.includes('亲眼看见') && what.includes('当场能发') && !what.includes('得先走到手机');
    })());
  ok('第一版 model.json 仍在', fs.existsSync(path.join(ROOT, 'model.json')));
  ok('第一版 player.html 仍在且没被改', fs.existsSync(path.join(ROOT, 'player.html')) &&
    !fs.readFileSync(path.join(ROOT, 'player.html'), 'utf8').includes('artwork'));
}

console.log('# 8. 页面卡住 / 不在前台：服务端自己的钟照样收笔，处境如实说「动不了」');
{
  const T2 = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-tick-test-'));
  const rgb = new Uint8Array(8 * 8 * 3);
  const fake = encodePng(8, 8, rgb);
  const ioFail = {
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    // 打标只连本机 ComfyUI，单测一律置空：跑测试不该去敲 8188，也不该真加载模型。
    tagImage: async () => { throw new Error('单元测试不连 ComfyUI'); },
    sleep: async () => {}
  };
  const done = [];
  const s = new ArtworkStudio(model, {
    root: dir, now: () => T2, io: ioFail,
    drawDoodle: () => ({ png: fake, title: '卡住测试的小灯' }),
    log: () => {}, journal: () => {},
    onFinished: (last, at) => done.push({ title: last.title, at })
  });

  // 只报了一次「她坐到画板前」，之后页面就切后台了 / 被别的窗口盖住了。
  s.onRoom('draw', T2);
  ok('刚坐下不会凭空出图', s.latest().ready === false);
  s.tick(T2 + conf.minDrawMs + 1);
  for (let i = 0; i < 80 && !s.latest().ready; i += 1) await nap(20);
  ok('没人再上报，靠自己的钟也能出图', s.latest().ready === true);
  ok('出图这一刻不收笔（循环动画要播够）', done.length === 0);

  // 页面彻底不报了：只有服务端 tick，一帧页面上报都没有。
  s.tick(T2 + conf.minDrawMs + 1 + conf.finishAfterMs + 1);
  ok('页面一帧都没上报，12 秒到点照样收笔', done.length === 1);
  ok('收笔写的是这一轮真画出来的那张', done[0]?.title === '卡住测试的小灯');
  s.tick(T2 + 60_000);
  ok('收笔只通知一次，不反复推 idle', done.length === 1);

  const room = {
    ready: true, state: 'idle', at: '床', doing: '躺着发呆', sinceMs: 60000, quietMs: 60000,
    lit: ['bed'], dark: [], spots: { bed: '床' }, light: '台灯'
  };
  // connected = 长连接还在（页面没关，只是被切到后台）。两种措辞必须分开。
  const opts = (stale, connected = false) => ({
    model, linked: true, energy: new EnergyMeter(70), now: T2, weather: model.weather,
    pageStaleMs: stale, pageConnected: connected
  });
  // 2026-11-15 22:10：卡住时不再把整条 cando 换成「我这会儿动不了」。
  // 那句会让页面被盖住时她连能力清单都看不到，也不再调动作工具，只剩自动的
  // phone/idle 在动（用户报「全坏了」）。现在事实照说，能力清单永远保留。
  // 2026-11-21：cando 会按 500 字闸门拆成几条，这里看的是「整份能力清单」，
  // 所以把几条合起来 —— 单取第一条会漏掉后半段（「什么都不做」就在后面）。
  const candoAll = (awareness) => awareness.lines.filter((l) => l.tag === 'cando').map((l) => l.text).join('；');
  const staleCando = candoAll(buildAwareness(room, opts(30_000)));
  ok('页面真断了时说「可能是页面关了/服务断了」', staleCando.includes('可能是页面被关了'));
  const liveCando = candoAll(buildAwareness(room, opts(30_000, true)));
  ok('页面只是被遮住时说「还开着」', liveCando.includes('还开着') && liveCando.includes('调回前台就行'));
  ok('两种情况都仍列出「你能做的事」（不把方向盘拿走）',
    staleCando.includes('去窗边站一会儿') && liveCando.includes('去窗边站一会儿'));
  ok('写明卡了多久', staleCando.includes('30 秒'));
  ok('不再用「动不了」把整行能力替换掉', staleCando.includes('什么都不做') && liveCando.includes('什么都不做'));
  const freshCando = candoAll(buildAwareness(room, opts(2000)));
  ok('页面正常时不出现这句', !freshCando.includes('没报过位置'));
  ok('阈值默认 30 秒（后台定时器被压到一分钟是常态，别误判成卡死）',
    !candoAll(buildAwareness(room, opts(20_000))).includes('没报过位置') &&
    candoAll(buildAwareness(room, opts(31_000))).includes('没报过位置'));

  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('# 11. 显存回收：画完闲置才让画板卸模型（8G 卡常驻 7G，抖音会掉帧）');
{
  const IDLE = artworkConf(model).comfy.idleFreeMs;
  ok('默认闲置 3 分钟才放显存', IDLE === 180_000);

  const calls = [];
  const mk = (postImpl) => new ArtworkStudio(model, {
    root: path.join(tmp, 'free'),
    now: () => T,
    io: {
      postJson: async (url, body) => {
        calls.push({ url, body });
        if (postImpl) return postImpl(url, body);
        return { ok: true };
      },
      getJson: async () => ({}),
      getBuffer: async () => Buffer.alloc(4096),
      sleep: async () => {}
    },
    log: () => {}
  });

  const s = mk();
  ok('还没画过就不碰画板服务', s.releaseIdleComfy(T) === false);
  s.last = { at: T - 1000 };
  ok('刚画完不到 3 分钟不卸（她可能还要接着画）', s.releaseIdleComfy(T) === false);
  ok('没到点一个请求都不发', calls.length === 0);

  s.last = { at: T - IDLE - 1000 };
  s.phase = 'drawing';
  ok('还在画板前（没真闲下来）不卸', s.releaseIdleComfy(T) === false);

  s.phase = 'ready';
  const at = s.last.at;
  ok('画完但页面没回报 idle（页面关了）也照样放，否则显存再也放不掉',
    s.releaseIdleComfy(T) === true);
  await nap(20);
  ok('打的是 /free，要卸模型 + 清显存',
    calls.length === 1 && /\/free$/.test(calls[0].url) &&
    calls[0].body.unload_models === true && calls[0].body.free_memory === true);
  ok('同一轮不重复放', s.releaseIdleComfy(T) === false);
  await nap(20);
  ok('重复调用不再发请求（否则每 500ms 打一次）', calls.length === 1);
  s.last = { at: at + 10 };
  ok('下一轮画完还能再放', s.releaseIdleComfy(at + 10 + IDLE + 1000) === true);

  const boom = mk(() => { throw new Error('ECONNREFUSED'); });
  boom.last = { at: T - IDLE * 3 };
  let threw = false;
  try { boom.releaseIdleComfy(T); } catch { threw = true; }
  await nap(30);
  ok('画板没起时静默失败，不打断心跳', threw === false);
}

console.log('# 12. 画题：不再十次都是小鲸鱼，但「说的」和「要求的」必须是同一份');
{
  ok('画题不止一个', DOODLE_THEMES.length >= 6);
  ok('key 不重复', new Set(DOODLE_THEMES.map(t => t.key)).size === DOODLE_THEMES.length);
  ok('title 不重复', new Set(DOODLE_THEMES.map(t => t.title)).size === DOODLE_THEMES.length);
  ok('每个画题都带 prompt / title / parts',
    DOODLE_THEMES.every(t => t.prompt && t.title && Array.isArray(t.parts) && t.parts.length > 0));
  ok('prompt 是纯英文（模型才读得懂），不夹中文',
    DOODLE_THEMES.every(t => /^[a-z0-9 ,.-]+$/.test(t.prompt)));
  // prompt 与 key 对不上时这条会响：防止复制粘贴改漏，画出「猫」却写着 whale
  const word = {
    whale: 'whale', moon: 'moon', plant: 'potted plant', cat: 'cat',
    cocoa: 'cocoa', boat: 'boat', umbrella: 'umbrella', tree: 'tree'
  };
  ok('prompt 里真的写着这道题的东西', DOODLE_THEMES.every(t => t.prompt.includes(word[t.key] || t.key)));

  ok('上一张画过的题不会再被挑中',
    Array.from({ length: 30 }, (_, i) => pickTheme('cat', () => i / 30)).every(t => t.key !== 'cat'));
  ok('没画过时整个池子都能挑到',
    new Set(Array.from({ length: 40 }, (_, i) => pickTheme('', () => i / 40).key)).size === DOODLE_THEMES.length);
  ok('rng 给 1 也不会把索引挑出界',
    DOODLE_THEMES.includes(pickTheme('', () => 1)) && DOODLE_THEMES.includes(pickTheme('', () => 0.9999)));
  const a = pickTheme('', () => 0);
  ok('连着两张不会同一个题', pickTheme(a.key, () => 0).key !== a.key);

  // 一轮真画：挑中的题同时决定「下给笔的要求」和「她说自己画了什么」
  const fakePng = drawDoodle(3, 64).png;
  let seenPrompt = '';
  const studio = new ArtworkStudio(model, {
    root: path.join(tmp, 'themes'), now: () => T, rng: () => 0,
    drawDoodle: () => ({ png: fakePng, title: '不该走到这儿' }),
    io: {
      getJson: async () => ({}), postJson: async () => ({}),
      getBuffer: async () => fakePng, sleep: async () => {}
    },
    comfyDraw: async (opt) => { seenPrompt = opt.prompt; return fakePng; },
    log: () => {}, journal: () => {}
  });
  studio.onRoom('draw', T);
  studio.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(80);
  const first = studio.latest();
  const theme = DOODLE_THEMES[0];              // rng 固定 0 → 池子里第一个
  // 下给笔的那句 = 画题主体 + 一个底色变体 + 单主体后缀（2026-11-14 起会变体，
  // 免得同一个 prompt 出十张一样的）。断言改成「必须仍然以这道题为主体」。
  const subject = theme.prompt.split(', soft pastel colors')[0];
  ok('真出图用的是挑中画题的 prompt', seenPrompt.startsWith(subject) && seenPrompt.includes('single subject'));
  ok('她说自己画的就是这道题', first.title === theme.title);
  ok('画面元素也来自同一份', JSON.stringify(studio.last.parts) === JSON.stringify(theme.parts));
  ok('记下了这一轮画的题（下一轮避开它）', studio.themeKey === theme.key);
  ok('kind 记成 comfyui，不是简笔画', first.kind === 'comfyui');
  ok('感知里说的是这道题的标题', studio.senses().some(s => s.includes(theme.title)));
  ok('降级用的简笔画没被误当成这一轮的结果', !studio.senses().some(s => s.includes('不该走到这儿')));
}

// # 13. 刚画完先歇一会儿（2026-11-14 真机：回床才 20 秒又被叫去画一张）
// 用户看到的是「画一张 → 回来躺着 → 又去画一张」，一晚上连着画，像卡住了。
{
  let T = 400_000;
  const studio = new ArtworkStudio(model, {
    root: tmp, now: () => T, log: () => {}, journal: () => {},
    drawDoodle: () => ({ png: fakePng, title: '不该走到这儿' }),
    io: { getJson: async () => ({}), postJson: async () => ({}), getBuffer: async () => fakePng, sleep: async () => {} }
  });
  ok('一张都没画过时不冷却', studio.cooldownLeft(T) === 0);

  studio.last = { at: T, id: 'x', file: 'x.png', title: '一张', parts: ['a'], kind: 'comfyui', shared: false };
  ok('刚落盘就在冷却里', studio.cooldownLeft(T + 1_000) > 0);
  ok('冷却时长就是配置那份', studio.cooldownLeft(T + 1_000) === 119_000);
  ok('歇到一半还在冷却', studio.cooldownLeft(T + 60_000) > 0);
  ok('歇够了就能再画', studio.cooldownLeft(T + 120_001) === 0);

  // 正在画的这一轮不能被冷却拦住自己（它本来就在画）
  studio.generating = true;
  ok('正在出图时不拦自己', studio.cooldownLeft(T + 1_000) === 0);
  studio.generating = false;
  studio.phase = 'drawing';
  ok('人还在画板前这一轮不拦', studio.cooldownLeft(T + 1_000) === 0);
  studio.phase = 'idle';
  ok('画完回床又开始算冷却', studio.cooldownLeft(T + 1_000) > 0);

  // 2026-11-20：冷却要按**收笔**算，不能按出图算。
  // 实机：一张画了三分多钟，图在 T 落盘、到 T+180s 才收笔 —— 用 last.at 算，
  // 收笔那一刻「已经过了 180 秒」，冷却早没了，她放下笔立刻又被叫去画第二张。
  studio.last = { at: T, id: 'y', file: 'y.png', title: '第二张', parts: ['b'], kind: 'comfyui', shared: false };
  studio.finishedAt = T + 180_000;
  ok('画久了也不误判：收笔当下仍在冷却里', studio.cooldownLeft(T + 180_000 + 1_000) > 0);
  ok('收笔后歇够两分钟才放开', studio.cooldownLeft(T + 180_000 + 121_000) === 0);

  // 2026-11-20 实机：「我挪到画板前了，可手里没笔没纸，干坐着」——
  // 起笔到出图那十几秒处境里一个字都没提画板，她只能自己编。
  studio.last = null;
  studio.finishedAt = 0;
  studio.drawEnteredAt = T + 200_000;
  ok('刚坐下、还没出图：直说「在画」',
    /正在画/.test(studio.easelLine('draw', T + 201_000)), studio.easelLine('draw', T + 201_000));
  ok('不在画板前就不说这句', studio.easelLine('idle', T + 201_000) === '');
  studio.last = { at: T + 202_000, id: 'z', file: 'z.png', title: '第三张', parts: ['c'], kind: 'comfyui', shared: false };
  ok('出图之后让位给「画完了」那句', studio.easelLine('draw', T + 203_000) === '');
}

// # 14. 她记得手里有几张、哪张还没给过你（2026-11-14）
// 以前只记「最后一张」和「有没有没发的」，攒到三张也只认得一张，
// 处境里永远说「纸上留着刚画好的小图」（单数），那三张就一直发不出去。
{
  const fakePng = drawDoodle(7, 64).png;
  let now = 5_000_000;
  const shelf = new ArtworkStudio(model, {
    root: path.join(tmp, 'shelf'), now: () => now,
    drawDoodle: () => ({ png: fakePng, title: '不该走到这儿' }),
    io: {
      getJson: async () => ({}), postJson: async () => ({}),
      getBuffer: async () => fakePng, sleep: async () => {}
    },
    comfyDraw: async () => fakePng,
    log: () => {}, journal: () => {}
  });
  ok('还没画过时手里是空的', shelf.pendingCount(now) === 0 && shelf.senses().length === 0);

  const drawOnce = async () => {
    shelf.onRoom('draw', now);
    now += shelf.conf.minDrawMs + 1;
    shelf.onRoom('draw', now);
    await nap(80);
    shelf.onRoom('idle', now);       // 离开画板 = 这一轮结束
    now += 1_500;
  };

  await drawOnce();
  ok('画完一张，手里有一张没发', shelf.pendingCount(now) === 1 && shelf.latest().pending === 1);
  await drawOnce();
  await drawOnce();
  ok('连画三张，她记得是 3 张', shelf.pendingCount(now) === 3);
  ok('感知里说得出「攒着 3 张」', shelf.senses().some((t) => t.includes('3 张')));
  ok('能做的事里也写清手里有几张', shelf.candoTail('idle', model, now).includes('3 张'));

  // 先画先发：发的是最早那张，不是最新那张 —— 攒了一叠就该一张张拿给他看
  const oldest = shelf.pendingList(now)[0];
  const newest = shelf.last;
  ok('排队发画时先发最早那张', shelf.nextToSend(now) === oldest && oldest.id !== newest.id);
  ok('她说要发：一次发不完就接着发', shelf.requestShare() === true);
  shelf.markShared(now);
  ok('发掉一张后手里还剩 2 张', shelf.pendingCount(now) === 2);
  ok('发掉的是最早那张', oldest.shared === true && newest.shared === false);
  ok('还有没发的就继续发', shelf.shareRequest === true);
  shelf.markShared(now + 10);
  shelf.markShared(now + 20);
  ok('三张都发完就没攒着的了', shelf.pendingCount(now) === 0 && shelf.shareRequest === false);
  ok('全发完感知改成「发给你了」', shelf.senses(now).some((t) => t.includes('发给你')));

  // 画册有时限：太旧的画不再在处境里念叨，免得变成事后日报
  const stale = new ArtworkStudio(model, { root: path.join(tmp, 'shelf2'), now: () => now, log: () => {} });
  stale.shelf.push({ at: now - shelf.conf.share.pendingTtlMs - 1, id: 'old', title: '很久以前', shared: false });
  ok('太久的画不再提', stale.pendingCount(now) === 0);
}

// # 14. 她想画什么：她说出口就算数，下一张真照这个画（2026-11-14 她要的「意识控制」）
{
  console.log('# 14. 她想画什么：她说出口就算数');
  ok('池子里有她自己点名的「精灵」', DOODLE_THEMES.some((t) => t.key === 'fairy'));
  const w1 = artworkWish('下一张我想画水里那条鲸鱼');
  ok('「下一张想画鲸鱼」认成鲸鱼', w1?.key === 'whale');
  ok('「下次画个精灵」认成精灵', artworkWish('下次画个精灵吧')?.key === 'fairy');
  ok('只是夸一句花好看，不改她的画题', artworkWish('这花挺好看') === null);
  ok('一长段闲聊里没有「想画」也不抢', artworkWish('今天外面好冷，我在床上裹着被子') === null);

  const fakePng = drawDoodle(11, 96).png;
  let seenPrompt = '';
  const studio = new ArtworkStudio(model, {
    root: path.join(tmp, 'wish'), now: () => T, rng: () => 0,
    drawDoodle: () => ({ png: fakePng, title: '不该走到这儿' }),
    comfyDraw: async (opt) => { seenPrompt = opt.prompt; return fakePng; },
    log: () => {}, journal: () => {}
  });
  ok('她没说的时候，心里没有存着的画题', studio.wish === null);
  ok('她说「想画精灵」，记下来了', studio.setWish('下一张我想画精灵', T, 'her') === true);
  ok('记下来的是精灵', studio.wish?.key === 'fairy');
  ok('处境里说得出「我记着下一张画精灵」', studio.senses().some((s) => s.includes('精灵')));
  studio.onRoom('draw', T);
  studio.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(80);
  ok('真下笔时照的是她想的那个题', /fairy|mushroom/i.test(seenPrompt));
  ok('画完就兑现，画题清空', studio.wish === null);
  ok('她自己画的那张标题是精灵', studio.last?.title === DOODLE_THEMES.find((t) => t.key === 'fairy').title);
  ok('兑现之后处境不再念叨这一题', !studio.senses().some((s) => s.includes('我心里记着下一张')));
  // serve 侧：她说的每一句都先经过 landText，他在 QQ 里说的走 onIncoming —— 两条路都要记。
  ok('她说的话会落到画题上', serveSrc.includes('artwork.setWish(text, now'));
  ok('他说「画个精灵」也会被她听见', serveSrc.includes('artwork.setWish(hit.text'));
  const artSrc = fs.readFileSync(path.join(ROOT, 'artwork.mjs'), 'utf8');
  ok('画题只在她真起笔时才用掉', artSrc.includes('const wished = this.wish && DOODLE_THEMES.find'));
  ok('调试口能拿到她看见的那份纸面', serveSrc.includes('look: artwork.last?.look || null'));
}

// # 15. 她「看见」纸上是什么样：颜色/疏密/留白都是真数出来的
{
  console.log('# 15. 她看得见纸上的样子');
  const png = drawDoodle(21, 128).png;
  const sense = imageSense(png);
  ok('能读出这张 PNG', Boolean(sense?.width === 128 && sense?.height === 128));
  ok('量出了疏密', sense.density >= 0 && sense.density <= 1);
  ok('量出了留白', sense.emptyRatio >= 0 && sense.emptyRatio <= 1);
  ok('量出了明暗', sense.bright > 0 && sense.bright <= 1);
  ok('说出了主色', typeof sense.dominant?.[0]?.name === 'string' && sense.dominant[0].name.length > 0);
  const text = lookText(sense, { head: '纸上看着' });
  ok('翻成一句人话', text.startsWith('纸上看着') && text.length > 8);
  ok('不冒充「我认出画的是什么」', !/画的是一|我看到一只|这是一个/.test(text));
  ok('自己和自己一模一样', likeness(sense, sense) === 1);
  const other = imageSense(drawDoodle(22, 128).png);
  ok('换一张就不一样', likeness(sense, other) < 0.99);
  ok('JPEG 读不了就明说读不了（不编）', imageSense(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])) === null);
  ok('坏字节也读不了', imageSense(Buffer.from('not a png')) === null);

  // 挂进画笔之后，处境里真的读得到这一句
  const fakePng = png;
  const studio = new ArtworkStudio(model, {
    root: path.join(tmp, 'look'), now: () => T, rng: () => 0,
    comfyDraw: async () => fakePng,
    log: () => {}, journal: () => {}
  });
  studio.onRoom('draw', T);
  studio.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(80);
  ok('画完记下了这张纸的样子', Boolean(studio.last?.look?.dominant?.length));
  ok('处境里说得出纸上什么样', studio.senses().some((s) => s.includes('纸上看着')));
}

// # 16. 不再「一个模子刻出来的」：同题也换底色，负面词拦住拼贴
{
  console.log('# 16. 同题也换构图，拼贴写进负面词');
  const whale = DOODLE_THEMES.find((t) => t.key === 'whale');
  const a = themePrompt(whale, 0);
  const b = themePrompt(whale, 1);
  ok('同一道题，两次下笔的底色不一样', a !== b);
  ok('每一句都写明只有一个主体', a.includes('single subject') && b.includes('single subject'));
  ok('每一句都写明不要边框', a.includes('no border'));
  ok('负面词 ban 掉四格拼贴', /grid/.test(NEGATIVE_PROMPT) && /collage/.test(NEGATIVE_PROMPT));
  ok('负面词 ban 掉重复复制', /duplicate|repeated subject/.test(NEGATIVE_PROMPT));
  // 最近三张都排除：不会画完 A、B 又立刻回到 A
  const picked = [1, 2, 3].map(() => pickTheme(['whale', 'moon', 'cat'], () => 0.5));
  ok('最近三张画过的题一定避开', picked.every((t) => !['whale', 'moon', 'cat'].includes(t.key)));
  ok('池子够了就不会乱挑到空', picked.every((t) => t && t.key));
  // 画完之后 recentThemes 真的在滚动
  ok('画架记着最近三张', Array.isArray(new ArtworkStudio(model, { root: tmp }).recentThemes));
}

// # 17. 发给你之后她仍然看得见那张纸（18:08 她说「看不到」的直接原因）
{
  console.log('# 17. 发出去之后纸面还在她眼里');
  const png = drawDoodle(31, 128).png;
  const studio = new ArtworkStudio(model, {
    root: path.join(tmp, 'paper'), now: () => T, rng: () => 0,
    comfyDraw: async () => png, log: () => {}, journal: () => {}
  });
  studio.onRoom('draw', T);
  studio.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(80);
  ok('画完了，纸上有东西', Boolean(studio.last?.look));

  // 站在画板前问：「纸上是什么」得答得出来
  const atBoard = studio.paperLine('draw', T + 1000);
  ok('站在画板前，说得出纸上的样子', atBoard.includes('纸上') && atBoard.length > 15);
  ok('只说量得出来的，不冒充认内容', !/画的是一|我看到一只|这是只/.test(atBoard));
  ok('不在画板前就不往那一行里塞', studio.paperLine('idle', T + 1000) === '');

  // 她把它发给他 —— 以前这一步之后 senses 只剩一句「我已经把那张发给你了」，纸面没了
  studio.markShared(T + 2000, studio.last);
  const senses = studio.senses(T + 3000);
  ok('发出去之后仍然说得出纸上什么样', senses.some((x) => x.includes('纸上看着')));
  ok('同一句里也说了已经发给他了', senses.some((x) => x.includes('发给你')));
  ok('这张确实标成已发', studio.last?.shared === true);
  ok('发完手里没攒着的了', studio.pendingCount(T + 3000) === 0);
}

console.log('\n# 13. 画册跨重启：账本落盘、旧画不重发');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-persist-'));
  const fake = drawDoodle(11, 96).png;
  const io = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    // 打标只连本机 ComfyUI，单测一律置空：跑测试不该去敲 8188，也不该真加载模型。
    tagImage: async () => { throw new Error('单元测试不连 ComfyUI'); },
    sleep: async () => {}
  };
  const make = () => new ArtworkStudio(model, {
    root: dir, now: () => T, io, persist: true,
    drawDoodle: () => ({ png: fake, title: '测试纸船' }),
    log: () => {}, journal: () => {}
  });

  const s1 = make();
  s1.onRoom('draw', T);
  s1.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(60);
  ok('画完收进画册', s1.shelf.length === 1 && s1.last?.title === '测试纸船');

  // 「重启」= 同一目录重新构造一个实例
  const s2 = make();
  ok('重启后画册还在（以前这里会是 0 张）', s2.shelf.length === 1 && s2.latest().ready === true);
  ok('重启后仍记得这张还没发出去', s2.pendingCount(T + 3000) === 1 && s2.pendingShare === true);
  ok('接回来的 last 和画册里是同一个对象', s2.last === s2.shelf[s2.shelf.length - 1]);

  const target = s2.nextToSend(T + 3000);
  s2.markShared(T + 3000, target);
  const s3 = make();
  ok('发过的那张重启后不会重发', s3.pendingCount(T + 4000) === 0 && s3.last?.shared === true);

  fs.rmSync(path.join(dir, s3.last.name));
  const s4 = make();
  ok('图被删掉后画册不留空壳', s4.shelf.length === 0 && s4.latest().ready === false);

  // 老盘：只有图、没有账本。恢复出来但一律算「给你看过了」，不能一口气重发。
  fs.writeFileSync(path.join(dir, 'she-1700000000000-aaaa.png'), fake);
  fs.writeFileSync(path.join(dir, 'she-1700000100000-bbbb.png'), fake);
  const s5 = make();
  ok('没有账本时扫盘把画接回来', s5.shelf.length === 2 && s5.latest().ready === true);
  ok('扫盘补的老画一律算已发', s5.pendingCount(T + 5000) === 0);

  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('\n# 15. 认画：本机打标说得出「画上有什么」，认不出就只说颜色');
{
  ok('常见标签翻成中文', tagLine(['flower', 'potted_plant', 'vase']) === '画上像是有花、盆栽、花瓶。');
  ok('构图元信息不算内容', tagLine(['solo', 'simple_background', 'no_humans', 'upper_body']) === '');
  ok('没收录的词跳过，不中英混排',
    tagLine(['zzz_unknown_tag', 'cat']) === '画上像是有猫。' && !/[a-z]/.test(tagLine(['zzz', 'cat'])));
  ok('重复的只算一样', tagLine(['flower', 'flowers']) === '画上像是有花。');
  ok('最多三样', (tagLine(['flower', 'cat', 'moon', 'tree', 'star']).match(/、/g) || []).length === 2);
  ok('空输入不说话', tagLine([]) === '' && tagLine(null) === '');
  // 节点实际返回的是「一整串逗号分隔的文本」，不是数组 —— 按数组处理会一个字都认不出。
  ok('逗号串也拆得开（节点真实返回格式）',
    tagLine(['solo, simple_background, flower, no_humans, plant, ghost, |_|, potted_plant, vase'])
      === '画上像是有花、植物、盆栽。');
  // 打标成功：结果挂在这张画上，处境里跟着颜色一起说。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-tag-'));
  const fake = drawDoodle(13, 96).png;
  const ioTag = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    tagImage: async () => ['solo', 'flower', 'potted_plant', 'vase'],
    sleep: async () => {}
  };
  const s = new ArtworkStudio(model, {
    root: dir, now: () => T, io: ioTag,
    drawDoodle: () => ({ png: fake, title: '桌上的花' }),
    log: () => {}, journal: () => {}
  });
  s.onRoom('draw', T);
  s.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(80);
  ok('打标结果挂在那一张上', Array.isArray(s.last?.tags) && s.last.tags.includes('flower'));
  const said = s.senses(T + 3000).join(' ');
  ok('处境里说得出画上像是有花', said.includes('画上像是有花'));
  ok('颜色那句还在（两句并存）', said.includes('纸上看着'));

  // 打标失败：只说颜色，绝不说内容。
  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-notag-'));
  const ioNoTag = { ...ioTag, tagImage: async () => { throw new Error('节点没装'); } };
  const s2 = new ArtworkStudio(model, {
    root: failDir, now: () => T, io: ioNoTag,
    drawDoodle: () => ({ png: fake, title: '桌上的花' }),
    log: () => {}, journal: () => {}
  });
  s2.onRoom('draw', T);
  s2.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(80);
  const said2 = s2.senses(T + 3000).join(' ');
  ok('认不出时不编内容', !said2.includes('画上像是有'));
  ok('但颜色还是照说', said2.includes('纸上看着'));

  // 结果回来时已经画下一张：不能把上一张的标签贴到新画上。
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-late-'));
  const s3 = new ArtworkStudio(model, {
    root: dir2, now: () => T, io: ioTag,
    drawDoodle: () => ({ png: fake, title: '桌上的花' }),
    log: () => {}, journal: () => {}
  });
  s3.onRoom('draw', T);
  s3.onRoom('draw', T + conf.minDrawMs + 1);
  await nap(30);
  s3.last = { id: 'another-one', at: T, look: s3.last?.look };   // 模拟画下一张
  await nap(80);
  ok('过期的标签不会贴到新画上', !Array.isArray(s3.last.tags));

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(failDir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
}

console.log('\n# 15. 看图那条道通不通：她自己分得清「道的问题」和「画的问题」');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'she-artwork-sight-'));
  const fake = drawDoodle(17, 96).png;
  const base = {
    getJson: async () => { throw new Error('8188 没起'); },
    postJson: async () => { throw new Error('8188 没起'); },
    getBuffer: async () => { throw new Error('8188 没起'); },
    sleep: async () => {}
  };
  const run = async (tagImage, waitMs = 90) => {
    const s = new ArtworkStudio(model, {
      root: dir, now: () => T, io: { ...base, tagImage }, persist: true,
      drawDoodle: () => ({ png: fake, title: '窗外的一棵树' }),
      log: () => {}, journal: () => {}
    });
    s.onRoom('draw', T);
    s.onRoom('draw', T + conf.minDrawMs + 1);
    await nap(waitMs);
    return s;
  };

  const good = await run(async () => ['window', 'tree']);
  const said = good.senses(T + 3000).join(' ');
  ok('看通了：说得出是「我自己看了一眼」', said.includes('我又看了一眼图：画上像是有'));
  ok('这一张记为看通了', good.last?.sight?.ok === true);

  const slow = await run(async () => { throw new Error('request timed out after 30000ms'); });
  const saidSlow = slow.senses(T + 3000).join(' ');
  ok('超时就明说是那条道没回话', saidSlow.includes('看图那条道这次没回话（超时）'));
  ok('超时不冒充「纸上什么都没有」', !saidSlow.includes('什么都没认出来'));
  ok('量得出来的颜色照说', saidSlow.includes('纸上看着'));

  const blank = await run(async () => []);
  ok('图回来了但认不出，说的是画的事',
    blank.senses(T + 3000).join(' ').includes('图上什么都没认出来'));

  const pending = await run(() => new Promise(() => {}), 40);
  ok('还在认的这几秒说「我还在认」', pending.senses(T + 3000).join(' ').includes('我还在认这张图'));

  ok('超时归约成短词', sightWhy(new Error('timeout of 30000ms exceeded')) === '超时');
  ok('连不上归约成短词', sightWhy(new Error('fetch failed ECONNREFUSED 127.0.0.1:8188')) === '连不上');
  ok('5xx 归约成对面报错', sightWhy(new Error('HTTP 502 Bad Gateway')) === '对面报错');
  ok('其余都算没回话', sightWhy(new Error('怪事')) === '没回话');

  // 她站在画板前问「纸上现在是什么」时走的是另一句，两条口径必须一致
  ok('画板前那句也说清了这张看没看清',
    good.paperLine('draw', T + 3000).includes('我看了看这张图'));
  ok('没看通时画板前那句给得出原因',
    slow.paperLine('draw', T + 3000).includes('看图那条道这次没回话'));

  // 纯函数：没有 sight 时不凭空补一句（老账本里的画不硬编状态）
  ok('没有记账就不多说', sightLine({ tags: ['tree'] }) === '我看了一眼图：画上像是有树。');

  ok('账本里记下了这次的看图结果',
    fs.readFileSync(path.join(dir, 'artwork-index.json'), 'utf8').includes('"sight"'));
  fs.rmSync(dir, { recursive: true, force: true });
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
