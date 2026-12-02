// 排版：cmap → gid → hmtx 度量 → 字距（可切换优先级）→ 浮点像素原点与换行
import { getMetrics } from './kerning.js';

/**
 * @param {import('./sfnt.js').FontDoc} doc
 * @param {string} text
 * @param {Object} model createKerningModel 的结果
 * @param {Object} opts { pxSize, width, height, kernMode, lineHeightFactor, marginX, topPad }
 * @returns {{ lines:Array<Array<Object>>, placements:Array<Object>, pxSize, scale, kernMode, width, height }}
 */
export function layoutText(doc, text, cmap, model, opts = {}) {
  const pxSize = opts.pxSize ?? 48;
  const width = opts.width ?? 1024;
  const height = opts.height ?? 512;
  const kernMode = opts.kernMode ?? 'gpos-first';
  const lineHeightFactor = opts.lineHeightFactor ?? 1.25;
  const marginX = opts.marginX ?? 0;
  const topPad = opts.topPad ?? 6;
  const q = pxSize / doc.unitsPerEm;
  const linePitch = pxSize * lineHeightFactor;
  const firstBaseline = topPad + (doc.ascender || 800) * q;

  const chars = Array.from(text); // 按码位迭代（含辅助平面）
  const lines = [];
  let cur = [];
  let cursor = marginX; // 行内 advance 累计（像素，浮点）
  let prevGid = null;
  let lineIndex = 0;

  const pushChar = (cp, ch, gid, kernFu, x, y) => {
    const m = getMetrics(doc, gid);
    const item = {
      char: ch, codepoint: cp, gid,
      x_px: x, y_px: y,
      advance_px: m.advanceWidth * q,
      advance_fu: m.advanceWidth,
      lsb_fu: m.lsb,
      kern_fu: kernFu,
      kern_px: kernFu * q,
      scale: q,
    };
    cur.push(item);
    return item;
  };

  const startLine = () => {
    cur = [];
    cursor = marginX;
    prevGid = null;
  };

  for (const ch of chars) {
    const cp = ch.codePointAt(0);
    const gid = cmap.map(cp);
    const kernRes = prevGid === null ? { value: 0, source: null, hit: false } : model.resolve(prevGid, gid, kernMode);
    const kernFu = kernRes.value;
    const kernPx = kernFu * q;
    let x = cursor + kernPx;
    const advPx = getMetrics(doc, gid).advanceWidth * q;
    const y = firstBaseline + lineIndex * linePitch;

    // 贪心换行： advance 右端超出宽度且行非空 → 换行后重排当前字符（行首无字距）
    if (cur.length > 0 && x + advPx > width + 1e-9) {
      lines.push(cur);
      lineIndex++;
      startLine();
      x = cursor; // marginX + 0
      // 行首字符无字距
      pushChar(cp, ch, gid, 0, x, firstBaseline + lineIndex * linePitch);
      cursor += advPx;
      prevGid = gid;
      continue;
    }
    pushChar(cp, ch, gid, kernFu, x, y);
    cursor += advPx;
    prevGid = gid;
  }
  if (cur.length) lines.push(cur);

  const placements = lines.flat();
  return { lines, placements, pxSize, scale: q, kernMode, width, height, linePitch, firstBaseline };
}

/** 构造 512 字基准文本：循环使用样例字体已映射的码位（含重音、镜像括号、辅助平面图标） */
export function benchmarkText(count = 512) {
  const pool = [
    'A', 'V', 'O', 'e', 'é', '´', '[', ']', '\\', ' ',
    'A', 'V', 'e', 'é', 'O', 'V', '[', ']', '\u{1F700}', ' ', // U+1F700 → gid10 多层复合图标
  ];
  let s = '';
  let i = 0;
  while (Array.from(s).length < count) {
    s += pool[i % pool.length];
    i++;
  }
  return Array.from(s).slice(0, count).join('');
}
