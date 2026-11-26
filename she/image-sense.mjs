/**
 * 她能「看见」自己画的那张纸。
 *
 * 为什么需要这个文件：她下笔时只有一个英文 prompt，画完只知道自己**要求**画什么，
 * 读不到一个像素。所以他问「你觉得画得怎么样」，她只能说「我按想好的画的」；
 * 他看着四张一个模子刻出来的图，她也说不出「确实都挤在中间、四边空得一样」。
 *
 * 这里做的事很克制：解码 PNG，算出主色、明暗、墨量分布、留白、对称、边缘密度，
 * 再把它们翻成几句人能说的话。全部是从像素里数出来的，不是编的 ——
 * 「画面里有几种东西」这种事仍然只有看图的人知道，她照旧不许说。
 *
 * 只支持 PNG 8bit（RGB / RGBA / 灰度 / 调色板）—— ComfyUI 的 SaveImage 与她自己
 * 那支铅笔都落 PNG。JPEG 解不开就返回 null，调用方当作「没看见」处理。
 */
import zlib from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const clamp01 = (n) => Math.max(0, Math.min(1, n));

/** 解出 RGB 像素：{ width, height, rgb }。失败抛错，由上层降级。 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) throw new Error('不是 PNG');
  if (buf.subarray(0, 8).compare(PNG_SIG) !== 0) throw new Error('不是 PNG');
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!width || !height) throw new Error('PNG 没有尺寸');
  if (bitDepth !== 8) throw new Error('只认 8bit PNG');
  if (interlace !== 0) throw new Error('不支持隔行 PNG');
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 0 ? 1
    : colorType === 4 ? 2 : colorType === 3 ? 1 : 0;
  if (!channels) throw new Error('不认识的 PNG 颜色类型 ' + colorType);
  if (colorType === 3 && !palette) throw new Error('调色板 PNG 缺 PLTE');

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channels;
  const stride = width * bpp;
  const px = Buffer.alloc(stride * height);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
  };
  let rp = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[rp]; rp += 1;
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const v = raw[rp + x];
      const a = x >= bpp ? px[rowStart + x - bpp] : 0;
      const b = y > 0 ? px[prevStart + x] : 0;
      const c = (x >= bpp && y > 0) ? px[prevStart + x - bpp] : 0;
      let out;
      switch (filter) {
        case 0: out = v; break;
        case 1: out = v + a; break;
        case 2: out = v + b; break;
        case 3: out = v + ((a + b) >> 1); break;
        case 4: out = v + paeth(a, b, c); break;
        default: throw new Error('PNG 过滤类型 ' + filter);
      }
      px[rowStart + x] = out & 0xff;
    }
    rp += stride;
  }

  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i += 1) {
    const s = i * channels;
    let r, g, b;
    if (colorType === 2 || colorType === 6) { r = px[s]; g = px[s + 1]; b = px[s + 2]; }
    else if (colorType === 0 || colorType === 4) { r = g = b = px[s]; }
    else {
      const idx = px[s] * 3;
      r = palette[idx] || 0; g = palette[idx + 1] || 0; b = palette[idx + 2] || 0;
      if (trns && px[s] < trns.length && trns[px[s]] === 0) { r = 255; g = 255; b = 255; }
    }
    rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b;
  }
  return { width, height, rgb };
}

function rgbToHsv(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

/** 色相 → 中文色名。低饱和一律算灰白，免得把浅粉说成红。 */
export function colorName(r, g, b) {
  const { h, s, v } = rgbToHsv(r, g, b);
  // 浅粉/浅青的饱和度也就 0.15~0.25，阈值定得太高会把一整张粉底说成「奶白」。
  if (s < 0.06) return v > 0.86 ? '白' : v > 0.55 ? '浅灰' : v > 0.28 ? '灰' : '黑';
  if (s < 0.10) return v > 0.72 ? '奶白' : '灰调';
  if (h < 12 || h >= 345) return v > 0.75 ? '粉红' : '红';
  if (h < 40) return v > 0.7 ? '橙' : '赭';
  if (h < 65) return '黄';
  if (h < 100) return '黄绿';
  if (h < 155) return '绿';
  if (h < 190) return '青绿';
  if (h < 250) return '蓝';
  if (h < 290) return '紫';
  return '品红';
}

/**
 * 把一张 PNG 读成「她眼里的那张纸」。
 * 返回 null 表示读不了（JPEG / 16bit / 损坏），调用方不许拿它编话。
 */
export function imageSense(buf, options = {}) {
  let img;
  try { img = decodePng(buf); } catch { return null; }
  const { width, height, rgb } = img;
  const grid = Math.max(12, Math.min(48, Math.floor(options.grid || 24)));
  const cellW = width / grid, cellH = height / grid;
  // 每格：墨量（和纸底的差距）、平均色、边缘响应
  const cells = [];
  let inkTotal = 0;
  let edgeTotal = 0;
  const hist = new Map();
  let sumV = 0, sumS = 0, n = 0;
  for (let gy = 0; gy < grid; gy += 1) {
    for (let gx = 0; gx < grid; gx += 1) {
      const x0 = Math.floor(gx * cellW), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * cellW));
      const y0 = Math.floor(gy * cellH), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * cellH));
      let r = 0, g = 0, b = 0, cnt = 0, sub = 0, subEdge = 0;
      for (let y = y0; y < Math.min(y1, height); y += 2) {
        for (let x = x0; x < Math.min(x1, width); x += 2) {
          const i = (y * width + x) * 3;
          r += rgb[i]; g += rgb[i + 1]; b += rgb[i + 2]; cnt += 1;
          const { s, v } = rgbToHsv(rgb[i], rgb[i + 1], rgb[i + 2]);
          sumS += s; sumV += v; n += 1;
          // 局部对比：和右边/下边相邻像素的差，够大就算一条线
          const ir = (y * width + Math.min(x + 2, width - 1)) * 3;
          const id = (Math.min(y + 2, height - 1) * width + x) * 3;
          const d1 = Math.abs(rgb[i] - rgb[ir]) + Math.abs(rgb[i + 1] - rgb[ir + 1]) + Math.abs(rgb[i + 2] - rgb[ir + 2]);
          const d2 = Math.abs(rgb[i] - rgb[id]) + Math.abs(rgb[i + 1] - rgb[id + 1]) + Math.abs(rgb[i + 2] - rgb[id + 2]);
          if (Math.max(d1, d2) > 90) subEdge += 1;
          sub += 1;
        }
      }
      if (!cnt) continue;
      const ar = Math.round(r / cnt), ag = Math.round(g / cnt), ab = Math.round(b / cnt);
      const { s, v } = rgbToHsv(ar, ag, ab);
      // 纸底接近纯白：越白越「没东西」，越暗/越花越「有东西」
      const ink = clamp01(Math.max(1 - v, s * 0.6) * 1.15);
      cells.push({ gx, gy, r: ar, g: ag, b: ab, ink, edge: sub ? subEdge / sub : 0 });
      inkTotal += ink;
      edgeTotal += cells[cells.length - 1].edge;
      const key = colorName(ar, ag, ab);
      hist.set(key, (hist.get(key) || 0) + 1);
    }
  }
  const cellCount = cells.length || 1;
  const density = clamp01(inkTotal / cellCount);
  const edgeDensity = clamp01(edgeTotal / cellCount);
  // 四边留白：正方形四分之一区域的平均墨量
  const quadInk = { left: 0, right: 0, top: 0, bottom: 0 };
  const quadN = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const c of cells) {
    if (c.gx < grid / 2) { quadInk.left += c.ink; quadN.left += 1; } else { quadInk.right += c.ink; quadN.right += 1; }
    if (c.gy < grid / 2) { quadInk.top += c.ink; quadN.top += 1; } else { quadInk.bottom += c.ink; quadN.bottom += 1; }
  }
  for (const k of Object.keys(quadInk)) quadInk[k] = quadInk[k] / (quadN[k] || 1);
  // 重心：墨量的加权中心，落在画面 0.5 附近算居中
  let wx = 0, wy = 0, wsum = 0;
  for (const c of cells) { wx += (c.gx + 0.5) / grid * c.ink; wy += (c.gy + 0.5) / grid * c.ink; wsum += c.ink; }
  const center = wsum > 0.001 ? { x: wx / wsum, y: wy / wsum } : { x: 0.5, y: 0.5 };
  // 左右墨量差：小于 0.06 就算"两边一样沉"
  const sideDiff = quadInk.left - quadInk.right;
  // 空白格比例
  const emptyRatio = cells.filter((c) => c.ink < 0.08).length / cellCount;
  // 主色：按格子数排前两名
  const ranked = [...hist.entries()].sort((a, b) => b[1] - a[1]);
  const dominant = ranked.slice(0, 2).map(([name, cnt]) => ({ name, ratio: cnt / cellCount }));
  // 最密的那一格：说得出"挤在左下/右上"
  let peak = cells[0];
  for (const c of cells) if (c.ink > (peak?.ink || 0)) peak = c;
  // 中文习惯说「右下角」「下边」，不是「下右」。
  const px = peak ? (peak.gx + 0.5) / grid : 0.5;
  const py = peak ? (peak.gy + 0.5) / grid : 0.5;
  const ax = px < 0.34 ? '左' : px > 0.66 ? '右' : '';
  const ay = py < 0.34 ? '上' : py > 0.66 ? '下' : '';
  const where = ax && ay ? ax + ay + '角' : ax ? ax + '边' : ay ? ay + '边' : '中间';

  return {
    width, height,
    density: round2(density),
    edgeDensity: round2(edgeDensity),
    emptyRatio: round2(emptyRatio),
    bright: round2(sumV / Math.max(1, n)),
    saturation: round2(sumS / Math.max(1, n)),
    dominant,
    quadInk: { left: round2(quadInk.left), right: round2(quadInk.right), top: round2(quadInk.top), bottom: round2(quadInk.bottom) },
    center: { x: round2(center.x), y: round2(center.y) },
    sideDiff: round2(sideDiff),
    peak: { at: where, ink: round2(peak?.ink || 0) },
    // 一张 2x2 的墨量缩略图，用来和别的画比"疏密是不是一模一样"
    fingerprint: fingerprintOf(cells, grid),
    // 完整 ink 网格：判「是不是 2×2 拼贴」用（四个象限长得太像就是）
    inkGrid: cells.map((c) => round2(c.ink)),
  };
}

function round2(n) { return Math.round(Number(n) * 100) / 100; }

/** 4x4 墨量指纹：两张画指纹差得很小，就是"一个模子刻出来的"。 */
function fingerprintOf(cells, grid) {
  const out = [];
  const step = grid / 4;
  for (let by = 0; by < 4; by += 1) {
    for (let bx = 0; bx < 4; bx += 1) {
      let sum = 0, cnt = 0;
      for (const c of cells) {
        if (c.gx >= bx * step && c.gx < (bx + 1) * step && c.gy >= by * step && c.gy < (by + 1) * step) {
          sum += c.ink; cnt += 1;
        }
      }
      out.push(cnt ? round2(sum / cnt) : 0);
    }
  }
  return out;
}

/** 两张画有多像：0 = 完全不一样，1 = 一个模子。
 *  墨量分布占大头，主色、明暗、疏密一起算 —— 只看墨量的话，一张月亮和一张花
 *  都是「白底中间一坨」，会被判成 0.9 像。 */
export function likeness(a, b) {
  if (!a || !b) return 0;
  // 优先用 24×24 的细网格：4×4 的指纹太粗，同一道题的两张会被判成完全一样。
  const ga = a.inkGrid || a.fingerprint;
  const gb = b.inkGrid || b.fingerprint;
  if (!ga || !gb) return 0;
  const size = Math.min(ga.length, gb.length);
  let diff = 0;
  for (let i = 0; i < size; i += 1) diff += Math.abs(ga[i] - gb[i]);
  const layout = 1 - diff / size;
  const toneA = a.dominant?.[0]?.name || '';
  const toneB = b.dominant?.[0]?.name || '';
  const tone = toneA && toneA === toneB ? 1 : 0;
  const toneB2 = a.dominant?.[1]?.name || '';
  const nearTone = toneB2 && (toneB2 === toneB) ? 1 : 0;
  const toneScore = Math.max(tone, nearTone * 0.7);
  const bright = 1 - Math.min(1, Math.abs((a.bright || 0) - (b.bright || 0)) * 2);
  const dens = 1 - Math.min(1, Math.abs((a.density || 0) - (b.density || 0)) * 2);
  return round2(clamp01(layout * 0.55 + toneScore * 0.25 + bright * 0.1 + dens * 0.1));
}

/**
 * 把 sense 翻成她能说出口的一两句。只讲纸上**量得出来**的东西：
 * 颜色、明暗、挤不挤、四周空不空、重心偏哪边、线条多不多。
 * 不许出现「画的是X」这种要从内容里认的东西 —— 那是看图的人才能说的。
 */
export function lookText(sense, options = {}) {
  if (!sense) return '';
  const parts = [];
  const tone = sense.dominant?.[0]?.name;
  const second = sense.dominant?.[1];
  if (tone) {
    const tonePart = sense.bright > 0.72 ? `颜色很浅，主要是${tone}` : sense.bright < 0.38 ? `颜色压得深，主要是${tone}` : `颜色主要是${tone}`;
    parts.push(second && second.ratio >= 0.22 ? `${tonePart}和一点${second.name}` : tonePart);
  }
  // 主体小、四周一大片背景色：用「东西不大、挤在某个角」说出来，比「铺满了」准。
  const peak = sense.peak || {};
  const smallSubject = peak.ink >= 0.28 && peak.ink >= (sense.density || 0) * 1.7;
  if (smallSubject) parts.push(`真正画的东西不大，挤在${peak.at}，其余都是大片的底色`);
  else if (sense.emptyRatio >= 0.55) parts.push('四边空得挺多，东西都挤在中间');
  else if (sense.emptyRatio <= 0.18) parts.push('几乎铺满了，边上也没留空');
  else parts.push('四周还留了点空');
  if (Math.abs(sense.sideDiff) <= 0.06) parts.push('左右两边差不多沉');
  else parts.push(sense.sideDiff > 0 ? '左边比右边满' : '右边比左边满');
  if (sense.edgeDensity >= 0.42) parts.push('线条很多，密密麻麻的');
  else if (sense.edgeDensity <= 0.10) parts.push('线条很少，大块平涂');
  const head = options.head || '纸上';
  const tail = parts.length ? '：' + parts.join('，') + '。' : '。';
  return head + tail;
}
