// 屋子实况照片：把「她此刻待的那间屋」抽一帧给她自己看。
//
// 为什么不用屏幕截图：屏上是播放器（顶栏、控制台、画卡片都在），她看到的会是
// 「一个播放器截图」，还会把 UI 上的字当成屋里的东西。真正的屋子在片段里 ——
// 她躺床上就是发呆循环的那一帧，坐在书桌前就是看电脑循环的那一帧：同一间屋、
// 同一个机位、那一小块亮着的灯也在。她低头看见什么，就给她什么。
//
// 为什么按状态取片段、而不是取「当前播放到第几秒」：她在循环里来回播，帧帧都在动，
// 但屋子没变。抽 at[0] 后一点点（skipSec）就能避开片头过渡，稳、快、不会抽到黑帧。
//
// 抽帧走管道（-f image2pipe -vcodec png -），不落盘：一次几百毫秒，返回 base64，
// 直接作为 image 内容块进她的视觉上下文。取不到就返回 ok:false —— 不拿旧图充数。

export const ROOM_PHOTO_DEFAULTS = {
  width: 1280,        // 1280 宽足够她看清家具位置，base64 也不会太大
  quality: 3,         // ffmpeg -q:v（2 最好、31 最差；3 在这张素材上看不出差别）
  skipSec: 0.7,       // 从片段 at[0] 往后挪一点，避开片头那几帧过渡
  cacheMs: 20_000,    // 同一状态同一秒的图缓存 20 秒（她连问两遍不必重抽）
  timeoutMs: 9000
};

/**
 * @param {object} opts
 * @param {object}   opts.model      model-v9.json 的内容（要 states / clips / room）
 * @param {string}   opts.clipsRoot  片段根目录（CLIPS_ROOT）
 * @param {Function} [opts.execFile] (cmd, args, opts) => Promise<{stdout:Buffer}|Buffer>
 * @param {Function} [opts.now]
 * @param {Function} [opts.log]
 * @param {Function} [opts.exists]   (p) => boolean，默认 fs.existsSync
 */
export function createRoomPhoto(opts = {}) {
  const model = opts.model || {};
  const clipsRoot = String(opts.clipsRoot || '').replace(/[\\/]+$/, '');
  const now = opts.now || (() => Date.now());
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const conf = { ...ROOM_PHOTO_DEFAULTS, ...(opts.conf || {}) };

  let cached = null;          // { key, at, value }
  let lastError = '';

  const stripPrefix = (src) => String(src || '').replace(/^clips[\\/]/, '');
  const absPath = (src) => {
    const s = stripPrefix(src);
    if (!s) return '';
    return clipsRoot ? `${clipsRoot}/${s}` : s;
  };

  /** 这个状态该看哪一段、看第几秒。 */
  function frameFor(state) {
    const st = model.states?.[state] || model.states?.idle || {};
    const clipName = st.clip || 'idle';
    const clip = model.clips?.[clipName] || null;
    if (!clip?.src) return null;
    const at = Array.isArray(clip.at) ? clip.at : [0, 0];
    const start = Number(at[0]) || 0;
    const end = Number(at[1]) || 0;
    let t = start + conf.skipSec;
    // 片段特别短时别越过尾巴：退回到中点。
    if (end > start && t >= end) t = start + (end - start) / 2;
    return { clipName, clip, src: clip.src, file: absPath(clip.src), t };
  }

  /** 第一人称那句：她在哪、亮着哪块。图是眼睛，这句是「我认得这是哪儿」。 */
  function describe(state) {
    const st = model.states?.[state] || {};
    const spotKey = st.spot || null;
    const spots = model.room?.spots || {};
    const spot = spotKey ? spots[spotKey] : null;
    // label 本身就带谓语（躺着发呆 / 在看书 / 在窗边），前面不必再加「在床」，
    // 否则会变成「我躺着发呆，在床」这种半句话。
    const doing = st.label || state;
    const where = (spot?.label && spotKey !== 'bed' && !doing.includes(spot.label))
      ? `（${spot.label}那边）` : '';
    const light = spot?.light ? `，屋里亮着${spot.light}` : '';
    return `我抬眼看了看这间屋子：我现在${doing}${where}${light}。`;
  }

  async function runFfmpeg(file, t) {
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(Math.max(0, t).toFixed(3)),
      '-i', file,
      '-frames:v', '1',
      '-vf', `scale=${conf.width}:-2`,
      // JPEG 而不是 PNG：PNG 一帧 1MB、base64 后 1.3MB，进她的上下文太重；
      // q3 的 1280 宽 JPEG 约 120KB，家具轮廓、灯的颜色全都看得清。
      '-q:v', String(conf.quality),
      '-f', 'image2pipe', '-vcodec', 'mjpeg', '-'
    ];
    if (opts.execFile) return await opts.execFile('ffmpeg', args, conf.timeoutMs);
    const { execFile } = await import('node:child_process');
    return await new Promise((resolve, reject) => {
      execFile('ffmpeg', args, {
        windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer', timeout: conf.timeoutMs
      }, (err, stdout) => {
        if (err && !stdout?.length) reject(err);
        else resolve(stdout);
      });
    });
  }

  /**
   * 抽一张。
   * @param {string} state  她现在的状态（idle / phone / desk / read / draw / window / sleep）
   * @returns {Promise<{ok:boolean, base64?:string, mime?:string, text?:string, clip?:string, at?:number, error?:string}>}
   */
  async function shot(state = 'idle') {
    const frame = frameFor(state);
    if (!frame) { lastError = 'no-clip'; return { ok: false, error: lastError }; }

    // 文件在不在：不在就老实说找不到，不要跑 ffmpeg 之后返回一个空串。
    let exists = true;
    if (opts.exists) exists = Boolean(opts.exists(frame.file));
    else {
      try { const fs = await import('node:fs'); exists = fs.existsSync(frame.file); } catch { exists = false; }
    }
    if (!exists) { lastError = 'clip-missing'; return { ok: false, error: lastError, clip: frame.clipName }; }

    // 同一段、同一秒级时间点：直接给缓存（她连问两遍是常事）。
    const key = `${frame.src}#${Math.floor(frame.t)}#${state}`;
    if (cached && cached.key === key && now() - cached.at < conf.cacheMs) {
      return { ...cached.value, cached: true };
    }

    let buf;
    try { buf = await runFfmpeg(frame.file, frame.t); } catch (error) {
      lastError = `ffmpeg-failed:${error?.message || error}`;
      log(`[屋子] 抽帧失败：${lastError}`);
      return { ok: false, error: lastError, clip: frame.clipName };
    }
    const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    if (bytes.length < 1024) { lastError = 'png-empty'; return { ok: false, error: lastError, clip: frame.clipName }; }

    const value = {
      ok: true,
      base64: bytes.toString('base64'),
      mime: 'image/jpeg',
      bytes: bytes.length,
      clip: frame.clipName,
      state,
      at: Math.round(frame.t * 1000) / 1000,
      text: describe(state)
    };
    cached = { key, at: now(), value };
    lastError = '';
    return value;
  }

  return {
    shot,
    status: () => ({ ok: true, cached: Boolean(cached), cachedKey: cached?.key || null, lastError })
  };
}
