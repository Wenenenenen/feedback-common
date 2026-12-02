// glyf / loca 解析、轮廓展开与复合字形递归
// 约定见 samples/truetype-raster-cases.zip 内 convention.md 第 1、2 节
import { Reader, FontError, patchS16 } from './binary.js';

export const MAX_COMPOSITE_DEPTH = 8;

// 复合标志位
export const F_ARG_1_AND_2_ARE_WORDS = 0x0001;
export const F_ARGS_ARE_XY_VALUES = 0x0002;
export const F_ROUND_XY_TO_GRID = 0x0004;
export const F_WE_HAVE_A_SCALE = 0x0008;
export const F_MORE_COMPONENTS = 0x0020;
export const F_WE_HAVE_AN_X_AND_Y_SCALE = 0x0040;
export const F_WE_HAVE_A_TWO_BY_TWO = 0x0080;
export const F_WE_HAVE_INSTRUCTIONS = 0x0100;
export const F_USE_MY_METRICS = 0x0200;
export const F_OVERLAP_COMPOUND = 0x0400;
export const F_SCALED_COMPONENT_OFFSET = 0x0800;
export const F_UNSCALED_COMPONENT_OFFSET = 0x1000;

/** 取 loca 偏移数组（带缓存与边界校验） */
export function getLocaOffsets(doc) {
  if (doc._locaOffsets) return doc._locaOffsets;
  const loca = doc.tables.get('loca').raw;
  const r = new Reader(loca);
  const n = doc.numGlyphs + 1;
  const offs = new Array(n);
  if (doc.indexToLocFormat === 0) {
    for (let i = 0; i < n; i++) offs[i] = r.u16(2 * i) * 2;
  } else {
    for (let i = 0; i < n; i++) offs[i] = r.u32(4 * i);
  }
  const glyfLen = doc.tables.get('glyf').raw.length;
  for (let i = 0; i < n; i++) {
    if (offs[i] > glyfLen) {
      throw new FontError(`loca[${i}]=${offs[i]} 超出 glyf 表长度 ${glyfLen}`, { table: 'loca', gid: Math.min(i, doc.numGlyphs) });
    }
  }
  doc._locaOffsets = offs;
  return offs;
}

/** 某 gid 在 glyf 表内的字节区间 [start,end) */
export function glyphRange(doc, gid) {
  if (gid < 0 || gid >= doc.numGlyphs) {
    throw new FontError(`字形号 gid=${gid} 超出 numGlyphs=${doc.numGlyphs}`, { table: 'glyf', gid });
  }
  const offs = getLocaOffsets(doc);
  return { start: offs[gid], end: offs[gid + 1] };
}

function glyfRecord(doc, gid) {
  const { start, end } = glyphRange(doc, gid);
  const glyf = doc.tables.get('glyf').raw;
  return { bytes: glyf.subarray(start, end), start, end, empty: start === end };
}

/** 解码简单字形的全部存储点（增量坐标 + REPEAT_FLAG） */
export function decodeSimpleGlyph(doc, gid) {
  const rec = glyfRecord(doc, gid);
  if (rec.empty) return { gid, type: 'empty', points: [], contourEnds: [] };
  const b = rec.bytes;
  const r = new Reader(b);
  const numberOfContours = r.s16(0);
  if (numberOfContours < 0) {
    // 复合字形交给 parseComposite
    return parseComposite(doc, gid, rec);
  }
  if (numberOfContours === 0) return { gid, type: 'simple', numberOfContours: 0, points: [], contourEnds: [], bbox: readBBox(b) };

  const contourEnds = [];
  r.seek(10); // 跳过 numberOfContours(2) + bbox(8)
  for (let i = 0; i < numberOfContours; i++) contourEnds.push(r.u16());
  const instructionLength = r.u16();
  const instructions = b.subarray(r.p, r.p + instructionLength);
  r.p += instructionLength;

  const numPoints = contourEnds[contourEnds.length - 1] + 1;
  const flags = [];
  while (flags.length < numPoints) {
    const f = r.u8();
    flags.push(f);
    if (f & 0x08) {
      const rep = r.u8();
      for (let k = 0; k < rep; k++) flags.push(f);
    }
  }
  if (flags.length !== numPoints) {
    throw new FontError(`glyf gid=${gid} 标志位解压点数 ${flags.length} 与 endPts 推断 ${numPoints} 不符`, { table: 'glyf', gid });
  }

  const xs = new Array(numPoints), ys = new Array(numPoints);
  // x 坐标
  for (let i = 0; i < numPoints; i++) {
    const f = flags[i];
    if (f & 0x02) { // x-Short
      const v = r.u8();
      xs[i] = (f & 0x10) ? v : -v;
    } else if (!(f & 0x10)) {
      xs[i] = r.s16();
    } else xs[i] = 0;
  }
  // y 坐标
  for (let i = 0; i < numPoints; i++) {
    const f = flags[i];
    if (f & 0x04) { // y-Short
      const v = r.u8();
      ys[i] = (f & 0x20) ? v : -v;
    } else if (!(f & 0x20)) {
      ys[i] = r.s16();
    } else ys[i] = 0;
  }
  let ax = 0, ay = 0;
  const points = new Array(numPoints);
  for (let i = 0; i < numPoints; i++) {
    ax += xs[i]; ay += ys[i];
    points[i] = { x: ax, y: ay, on: !!(flags[i] & 0x01), flag: flags[i] };
  }
  return { gid, type: 'simple', numberOfContours, bbox: readBBox(b), points, contourEnds, instructions };
}

function readBBox(b) {
  return { xMin: new Reader(b).s16(2), yMin: new Reader(b).s16(4), xMax: new Reader(b).s16(6), yMax: new Reader(b).s16(8) };
}

/** 解析复合字形记录的组件描述（保留重编码所需的全部原始信息） */
export function parseComposite(doc, gid, recIn) {
  const rec = recIn ?? glyfRecord(doc, gid);
  if (rec.empty) return { gid, type: 'empty', components: [] };
  const b = rec.bytes;
  const r = new Reader(b);
  const numberOfContours = r.s16(0);
  if (numberOfContours !== -1) {
    throw new FontError(`glyf gid=${gid} 标记为复合但 numberOfContours=${numberOfContours}（应为 -1）`, { table: 'glyf', gid });
  }
  const bbox = readBBox(b);
  r.seek(10);
  const components = [];
  let lastFlags = 0;
  for (;;) {
    if (r.p + 4 > b.length) throw new FontError(`glyf gid=${gid} 复合组件头越界`, { table: 'glyf', gid });
    const flags = r.u16();
    const compGid = r.u16();
    lastFlags = flags;
    let arg1, arg2, argWords;
    if (flags & F_ARG_1_AND_2_ARE_WORDS) {
      argWords = true;
      arg1 = r.s16(); arg2 = r.s16();
    } else {
      argWords = false;
      arg1 = r.u8(); arg2 = r.u8();
    }
    let scaleKind = 'none';
    let matrix = [1, 0, 0, 1];
    let scaleRaw = [];
    if (flags & F_WE_HAVE_A_TWO_BY_TWO) {
      scaleKind = '2x2';
      const raw = [r.s16(), r.s16(), r.s16(), r.s16()];
      scaleRaw = raw;
      matrix = raw.map(v => v / 16384);
    } else if (flags & F_WE_HAVE_AN_X_AND_Y_SCALE) {
      scaleKind = 'xy';
      const sx = r.s16(), sy = r.s16();
      scaleRaw = [sx, sy];
      matrix = [sx / 16384, 0, 0, sy / 16384];
    } else if (flags & F_WE_HAVE_A_SCALE) {
      scaleKind = 'scale';
      const sc = r.s16();
      scaleRaw = [sc];
      matrix = [sc / 16384, 0, 0, sc / 16384];
    }
    components.push({
      flags, gid: compGid, arg1, arg2, argWords,
      xy: !!(flags & F_ARGS_ARE_XY_VALUES),
      scaleKind, matrix, scaleRaw,
      useMyMetrics: !!(flags & F_USE_MY_METRICS),
      scaledOffset: !!(flags & F_SCALED_COMPONENT_OFFSET),
      unscaledOffset: !!(flags & F_UNSCALED_COMPONENT_OFFSET),
      more: !!(flags & F_MORE_COMPONENTS),
      overlap: !!(flags & F_OVERLAP_COMPOUND),
      hasInstructions: !!(flags & F_WE_HAVE_INSTRUCTIONS),
    });
    if (!(flags & F_MORE_COMPONENTS)) break;
    if (components.length > MAX_COMPOSITE_DEPTH * 4 + 16) {
      throw new FontError(`glyf gid=${gid} 组件数量异常（可能损坏）`, { table: 'glyf', gid });
    }
  }
  let instructions = new Uint8Array(0);
  if (lastFlags & F_WE_HAVE_INSTRUCTIONS) {
    if (r.p + 2 > b.length) throw new FontError(`glyf gid=${gid} 复合指令长度越界`, { table: 'glyf', gid });
    const il = r.u16();
    instructions = b.subarray(r.p, r.p + il);
    r.p += il;
  }
  return { gid, type: 'composite', numberOfContours: -1, bbox, components, instructions, recordLength: b.length };
}

const mid = (p, q) => ({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, on: true, implicit: true });

/**
 * 把简单字形的存储点转换为二次/直线段，并插入隐式中点。
 * 返回 contours（段，沿存储方向）与 alignPoints（展开点序列，供点对齐索引）。
 */
export function buildContours(points, contourEnds) {
  const contours = [];
  const alignPoints = [];
  let start = 0;
  for (let ci = 0; ci < contourEnds.length; ci++) {
    const end = contourEnds[ci];
    const cp = points.slice(start, end + 1);
    start = end + 1;
    const seq = [];
    for (let i = 0; i < cp.length; i++) {
      seq.push(cp[i]);
      const j = (i + 1) % cp.length;
      if (!cp[i].on && !cp[j].on) seq.push(mid(cp[i], cp[j]));
    }
    const contour = [];
    const m = seq.length;
    for (let i = 0; i < m; i++) {
      if (!seq[i].on) continue;
      let k = 1;
      let next = null;
      const offs = [];
      while (k <= m) {
        const j = (i + k) % m;
        if (seq[j].on) { next = { j, p: seq[j] }; break; }
        offs.push(seq[j]);
        k++;
      }
      if (!next) throw new FontError('轮廓展开失败：找不到下一个在曲线点', { table: 'glyf' });
      const a = seq[i];
      const b = next.p;
      if (offs.length === 0) {
        contour.push({ a: [a.x, a.y], c: null, b: [b.x, b.y] });
      } else if (offs.length === 1) {
        const c = offs[0];
        contour.push({ a: [a.x, a.y], c: [c.x, c.y], b: [b.x, b.y] });
      } else {
        throw new FontError(`轮廓展开失败：两个在曲线点之间出现 ${offs.length} 个连续离曲线点（隐式中点插入逻辑异常）`, { table: 'glyf' });
      }
    }
    contours.push(contour);
    for (const p of seq) alignPoints.push([p.x, p.y]);
  }
  return { contours, alignPoints };
}

export function transformPoint(p, M) {
  return [M[0] * p[0] + M[1] * p[1], M[2] * p[0] + M[3] * p[1]];
}
export function transformSeg(s, M) {
  return {
    a: transformPoint(s.a, M),
    c: s.c ? transformPoint(s.c, M) : null,
    b: transformPoint(s.b, M),
  };
}
export function translateSeg(s, dx, dy) {
  return { a: [s.a[0] + dx, s.a[1] + dy], c: s.c ? [s.c[0] + dx, s.c[1] + dy] : null, b: [s.b[0] + dx, s.b[1] + dy] };
}
/** 负行列式镜像：翻转整条轮廓的点序列方向（段序反转 + 每段端点交换，控制点不变） */
export function reverseContour(contour) {
  const out = new Array(contour.length);
  for (let i = 0; i < contour.length; i++) {
    const s = contour[contour.length - 1 - i];
    out[i] = { a: s.b, c: s.c ? [s.c[0], s.c[1]] : null, b: s.a };
  }
  return out;
}

export function bboxFromContours(contours) {
  let xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
  const eat = (x, y) => { if (x < xMin) xMin = x; if (y < yMin) yMin = y; if (x > xMax) xMax = x; if (y > yMax) yMax = y; };
  for (const cnt of contours) for (const s of cnt) {
    eat(s.a[0], s.a[1]); eat(s.b[0], s.b[1]);
    if (s.c) eat(s.c[0], s.c[1]);
  }
  if (!isFinite(xMin)) return { xMin: 0, yMin: 0, xMax: 0, yMax: 0 };
  return { xMin, yMin, xMax, yMax };
}

/**
 * 递归展开字形为最终轮廓（字体单位坐标）。
 * @param {Object} compositeEdits 键 `${gid}:${componentIndex}` → {dx,dy,arg1,arg2,xy,scaledOffset,m:[a,b,c,d]}
 * @param {number[]} chain 当前递归路径上的 gid（循环检测）
 * @param {number} level 当前嵌套层（根=0）
 */
export function expandGlyph(doc, gid, compositeEdits = {}, chain = null, level = 0) {
  if (gid < 0 || gid >= doc.numGlyphs) {
    throw new FontError(`复合组件引用了不存在的字形 gid=${gid}（numGlyphs=${doc.numGlyphs}）`, { table: 'glyf', gid });
  }
  const path = chain ? chain.slice() : [];
  if (path.includes(gid)) {
    throw new FontError(`检测到循环复合字形：${[...path, gid].map(g => 'gid=' + g).join(' → ')}；原字体字节保持不变`, { table: 'glyf', gid });
  }
  if (level > MAX_COMPOSITE_DEPTH) {
    throw new FontError(`复合嵌套超过 ${MAX_COMPOSITE_DEPTH} 层限制（到达 glyf 表 gid=${gid}，路径 ${[...path, gid].join('→')}）`, { table: 'glyf', gid });
  }
  const rec = glyfRecord(doc, gid);
  if (rec.empty) {
    return { gid, empty: true, contours: [], alignPoints: [], bbox: { xMin: 0, yMin: 0, xMax: 0, yMax: 0 }, kind: 'empty', placed: [] };
  }
  const nc = new Reader(rec.bytes).s16(0);
  if (nc >= 0) {
    const simple = decodeSimpleGlyph(doc, gid, rec);
    const { contours, alignPoints } = buildContours(simple.points, simple.contourEnds);
    return { gid, empty: false, kind: 'simple', contours, alignPoints, bbox: bboxFromContours(contours), simple, placed: [] };
  }

  const model = parseComposite(doc, gid, rec);
  const nextChain = [...path, gid];
  const contours = [];
  const parentPoints = [];
  const placed = [];
  let inheritedMetricsGid = null;

  model.components.forEach((c, ci) => {
    const edit = compositeEdits[`${gid}:${ci}`] || null;
    const child = expandGlyph(doc, c.gid, compositeEdits, nextChain, level + 1);

    const M = edit && edit.m ? edit.m.slice() : c.matrix.slice();
    const xy = edit && edit.xy !== undefined ? !!edit.xy : c.xy;
    const dx = edit && edit.dx !== undefined ? Number(edit.dx) : c.arg1;
    const dy = edit && edit.dy !== undefined ? Number(edit.dy) : c.arg2;
    const arg1 = edit && edit.arg1 !== undefined ? Number(edit.arg1) : c.arg1;
    const arg2 = edit && edit.arg2 !== undefined ? Number(edit.arg2) : c.arg2;
    const scaled = edit && edit.scaledOffset !== undefined ? !!edit.scaledOffset : c.scaledOffset;

    let childContours = child.contours.map(cnt => cnt.map(s => transformSeg(s, M)));
    let childPoints = child.alignPoints.map(p => transformPoint(p, M));

    let tx, ty, alignInfo = null;
    if (xy) {
      if (scaled) {
        // SCALED_COMPONENT_OFFSET：位移先乘 2x2 矩阵再平移
        tx = M[0] * dx + M[1] * dy;
        ty = M[2] * dx + M[3] * dy;
      } else {
        // 默认 / UNSCALED：直接加 (dx,dy)
        tx = dx; ty = dy;
      }
    } else {
      // 点对齐：parentPts[arg1] - childPts[arg2]
      if (arg1 < 0 || arg1 >= parentPoints.length) {
        throw new FontError(`点对齐参数 arg1=${arg1} 越界：gid=${gid} 的第 ${ci + 1} 个组件引用前序已组装点数 ${parentPoints.length}`, { table: 'glyf', gid });
      }
      if (arg2 < 0 || arg2 >= childPoints.length) {
        throw new FontError(`点对齐参数 arg2=${arg2} 越界：组件 gid=${c.gid} 展开点数 ${childPoints.length}`, { table: 'glyf', gid: c.gid });
      }
      tx = parentPoints[arg1][0] - childPoints[arg2][0];
      ty = parentPoints[arg1][1] - childPoints[arg2][1];
      alignInfo = { arg1, arg2, parent: parentPoints[arg1].slice(), child: childPoints[arg2].slice(), tx, ty };
    }

    childContours = childContours.map(cnt => cnt.map(s => translateSeg(s, tx, ty)));
    childPoints = childPoints.map(p => [p[0] + tx, p[1] + ty]);

    const det = M[0] * M[3] - M[1] * M[2];
    let reversed = false;
    if (det < 0) {
      // 负行列式镜像：翻转点序列方向，使内外环绕向与其他正手性组件一致
      childContours = childContours.map(reverseContour);
      reversed = true;
    }

    contours.push(...childContours);
    parentPoints.push(...childPoints);
    if (c.useMyMetrics) inheritedMetricsGid = c.gid;
    placed.push({
      ci, gid: c.gid, flags: c.flags, M, dx: xy ? dx : null, dy: xy ? dy : null,
      xy, scaledOffset: scaled, tx, ty, det, reversed, align: alignInfo,
      useMyMetrics: c.useMyMetrics,
      edit: !!edit,
    });
  });

  return {
    gid, empty: false, kind: 'composite', contours, alignPoints: parentPoints,
    bbox: bboxFromContours(contours), components: model.components, placed,
    inheritedMetricsGid,
  };
}

/** 供 UI 使用：获取任意字形的结构摘要（简单点列或组件树） */
export function inspectGlyph(doc, gid, compositeEdits = {}) {
  const rec = glyfRecord(doc, gid);
  if (rec.empty) return { gid, empty: true };
  const nc = new Reader(rec.bytes).s16(0);
  if (nc >= 0) {
    const simple = decodeSimpleGlyph(doc, gid, rec);
    const { contours, alignPoints } = buildContours(simple.points, simple.contourEnds);
    return { gid, empty: false, kind: 'simple', bbox: simple.bbox, points: simple.points, contourEnds: simple.contourEnds, contours, alignPoints };
  }
  const model = parseComposite(doc, gid, rec);
  const expanded = expandGlyph(doc, gid, compositeEdits);
  return { gid, empty: false, kind: 'composite', bbox: model.bbox, components: model.components, expanded };
}

function f2dot14(v) {
  const raw = Math.round(v * 16384);
  return Math.max(-32768, Math.min(32767, raw));
}

/**
 * 根据复合变换编辑重建整个 glyf + loca（切换为长 loca）。
 * 未编辑的字形保留原始记录字节；编辑过的复合字形按规范重编码。
 * 返回 { glyf:Uint8Array, loca:Uint8Array, indexToLocFormat:1, editedGids:number[] }
 */
export function encodeGlyfWithEdits(doc, compositeEdits) {
  const offs = getLocaOffsets(doc);
  const glyfOrig = doc.tables.get('glyf').raw;
  const parts = [];
  const newOffsets = [0];
  const editedGids = [];
  let cursor = 0;

  for (let gid = 0; gid < doc.numGlyphs; gid++) {
    const s = offs[gid], e = offs[gid + 1];
    const recBytes = glyfOrig.subarray(s, e);
    const hasEdit = Object.keys(compositeEdits).some(k => k.startsWith(gid + ':'));
    let out;
    if (recBytes.length === 0) {
      out = new Uint8Array(0);
    } else if (hasEdit && new Reader(recBytes).s16(0) === -1) {
      const model = parseComposite(doc, gid, { bytes: recBytes, empty: false });
      out = encodeCompositeRecord(doc, gid, model, compositeEdits);
      editedGids.push(gid);
    } else {
      out = new Uint8Array(recBytes);
    }
    parts.push(out);
    cursor += out.length;
    if (cursor & 1) { parts.push(new Uint8Array([0])); cursor += 1; } // 偶对齐
    newOffsets[gid + 1] = cursor;
  }

  const glyf = concat(parts);
  const loca = new Uint8Array((doc.numGlyphs + 1) * 4);
  const dv = new DataView(loca.buffer);
  for (let i = 0; i < newOffsets.length; i++) dv.setUint32(4 * i, newOffsets[i] >>> 0, false);
  return { glyf, loca, indexToLocFormat: 1, editedGids };
}

function concat(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function encodeCompositeRecord(doc, gid, model, compositeEdits) {
  // 先用编辑后的展开结果计算新 bbox（含控制点）
  const expanded = expandGlyph(doc, gid, compositeEdits);
  const bb = expanded.bbox;
  const out = [];
  const pushU16 = v => { out.push((v >> 8) & 255, v & 255); };
  const pushS16 = v => { v = Math.max(-32768, Math.min(32767, v | 0)); out.push((v >> 8) & 255, v & 255); };
  const pushBytes = arr => { for (const b of arr) out.push(b & 255); };

  pushS16(-1);
  pushS16(Math.round(bb.xMin)); pushS16(Math.round(bb.yMin)); pushS16(Math.round(bb.xMax)); pushS16(Math.round(bb.yMax));

  model.components.forEach((c, ci) => {
    const edit = compositeEdits[`${gid}:${ci}`] || {};
    let flags = c.flags;
    // 参数一律规范化为有符号 16 位字
    flags |= F_ARG_1_AND_2_ARE_WORDS;
    const xy = edit.xy !== undefined ? !!edit.xy : c.xy;
    if (xy) flags |= F_ARGS_ARE_XY_VALUES; else flags &= ~F_ARGS_ARE_XY_VALUES;
    if (edit.scaledOffset !== undefined) {
      if (edit.scaledOffset) flags |= F_SCALED_COMPONENT_OFFSET;
      else flags &= ~F_SCALED_COMPONENT_OFFSET;
    }
    // 矩阵
    const m = edit.m ? edit.m.slice() : c.matrix.slice();
    const matrixEdited = !!edit.m;
    if (matrixEdited) {
      flags &= ~(F_WE_HAVE_A_SCALE | F_WE_HAVE_AN_X_AND_Y_SCALE);
      flags |= F_WE_HAVE_A_TWO_BY_TWO;
    }
    // MORE 位以模型顺序为准（最后一个组件必须清除）
    if (ci < model.components.length - 1) flags |= F_MORE_COMPONENTS; else flags &= ~F_MORE_COMPONENTS;

    pushU16(flags);
    pushU16(c.gid);
    if (xy) {
      const dx = edit.dx !== undefined ? Math.round(Number(edit.dx)) : c.arg1;
      const dy = edit.dy !== undefined ? Math.round(Number(edit.dy)) : c.arg2;
      pushS16(dx); pushS16(dy);
    } else {
      const a1 = edit.arg1 !== undefined ? Math.round(Number(edit.arg1)) : c.arg1;
      const a2 = edit.arg2 !== undefined ? Math.round(Number(edit.arg2)) : c.arg2;
      pushS16(a1); pushS16(a2);
    }
    if (flags & F_WE_HAVE_A_TWO_BY_TWO) {
      pushS16(f2dot14(m[0])); pushS16(f2dot14(m[1])); pushS16(f2dot14(m[2])); pushS16(f2dot14(m[3]));
    } else if (flags & F_WE_HAVE_AN_X_AND_Y_SCALE) {
      pushS16(f2dot14(m[0])); pushS16(f2dot14(m[3]));
    } else if (flags & F_WE_HAVE_A_SCALE) {
      // 均匀缩放取矩阵 a（若编辑了 m 但未走 2x2？矩阵编辑总是置 2x2）
      pushS16(f2dot14(m[0]));
    }
  });

  if (model.instructions && model.instructions.length) {
    pushU16(model.instructions.length);
    pushBytes(model.instructions);
  }
  return new Uint8Array(out);
}

// 供导出模块打补丁使用：把 s16 写入 Uint8Array 视图
export { patchS16 };
