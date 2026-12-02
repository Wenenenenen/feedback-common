// 核心库测试：node --test test/core.test.mjs
// 数据来自 src/core/sample-data.js（由 samples/truetype-raster-cases.zip 生成的两个样例）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SAMPLE_FONTS, base64ToBytes } from '../src/core/sample-data.js';
import { parseSFNT } from '../src/core/sfnt.js';
import { createCmap } from '../src/core/cmap.js';
import { expandGlyph } from '../src/core/glyf.js';
import { createKerningModel, getMetrics, applyValuePatches } from '../src/core/kerning.js';
import { layoutText, benchmarkText } from '../src/core/layout.js';
import { coverageRegion } from '../src/core/raster.js';
import { renderDocument, renderGlyphInspector } from '../src/core/pipeline.js';
import { exportTTF } from '../src/core/export-ttf.js';
import { sha256Hex } from '../src/core/binary.js';

function loadSample(id) {
  const s = SAMPLE_FONTS.find(f => f.id === id);
  const doc = parseSFNT(base64ToBytes(s.base64), { fileName: s.fileName });
  const cmap = createCmap(doc);
  const km = createKerningModel(doc);
  return { doc, cmap, km };
}

test('SFNT 校验和与整文件 adjustment 全部合法（短/长 loca 两样本）', () => {
  for (const id of ['compact_short', 'bench_sans']) {
    const { doc } = loadSample(id);
    assert.equal(doc.validation.allTableOk, true, `${id} 表校验和`);
    assert.equal(doc.validation.fileOk, true, `${id} 整文件 magic`);
    assert.equal(doc.validation.checksumValid, true);
  }
});

test('cmap Format4 非零 idRangeOffset 与 Format12 辅助平面映射', () => {
  const { doc, cmap } = loadSample('compact_short');
  assert.equal(cmap.map(0x20), 1);
  assert.equal(cmap.map(0x41), 2);
  assert.equal(cmap.map(0x56), 3);
  assert.equal(cmap.map(0x4f), 4);
  assert.equal(cmap.map(0x65), 5);
  assert.equal(cmap.map(0xb4), 6);
  assert.equal(cmap.map(0xe9), 7);
  assert.equal(cmap.map(0x5b), 8);
  assert.equal(cmap.map(0x5c), 0, 'U+005C 经 ro=10 自相对查表 → g0');
  assert.equal(cmap.map(0x5d), 9);
  assert.equal(cmap.map(0x1f700), 10, 'Format12 UCS-4 → g10');
  assert.equal(cmap.map(0x78), 0, '未映射回退 .notdef');
  const bench = loadSample('bench_sans').cmap;
  assert.equal(bench.map(0x1f700), 10);
  assert.equal(bench.map(0x5c), 0);
  assert.equal(loadSample('bench_sans').doc.indexToLocFormat, 1);
  assert.equal(doc.indexToLocFormat, 0);
});

test('hmtx 尾项复用：gid>=numberOfHMetrics 复用末项 advance、读自身 lsb', () => {
  const { doc } = loadSample('compact_short');
  // numHMetrics=9；gid9/gid10 的 advance 均复用 gid8 的 400，lsb 分别 80/30
  assert.deepEqual(getMetrics(doc, 8), { advanceWidth: 400, lsb: 80 });
  assert.deepEqual(getMetrics(doc, 9), { advanceWidth: 400, lsb: 80 });
  assert.deepEqual(getMetrics(doc, 10), { advanceWidth: 400, lsb: 30 });
});

test('复合展开：点对齐、负行列式镜像修正、缩放位移约定与嵌套', () => {
  const { doc } = loadSample('compact_short');
  const g7 = expandGlyph(doc, 7);
  assert.equal(g7.placed[0].gid, 5);
  assert.equal(g7.placed[1].gid, 6);
  assert.ok(Math.abs(g7.placed[1].tx - 180) < 1e-9, '点对齐平移 x=parentPts[1](280)-childPts[0](100)=180');
  assert.ok(Math.abs(g7.placed[1].ty - 0) < 1e-9);
  assert.equal(g7.placed[1].align.arg1, 1);
  assert.equal(g7.placed[1].align.arg2, 0);

  const g9 = expandGlyph(doc, 9);
  assert.ok(g9.placed[0].M[0] === -1 && g9.placed[0].M[3] === 1);
  assert.ok(g9.placed[0].reversed === true, 'det<0 翻转点序列');
  assert.equal(g9.placed[0].tx, 400, 'UNSCALED 位移直接加');

  const g10 = expandGlyph(doc, 10);
  assert.ok(Math.abs(g10.placed[0].M[0] - 0.5) < 1e-12);
  assert.ok(Math.abs(g10.placed[0].M[3] - 0.75) < 1e-12);
  assert.ok(Math.abs(g10.placed[1].tx - 150) < 1e-9, 'SCALED_COMPONENT_OFFSET: 300*0.5=150');
  assert.ok(Math.abs(g10.placed[1].ty - 50) < 1e-9, '100*0.5=50');
  assert.ok(g10.placed[1].det > 0);
});

test('复合递归深度：8 层链合法，超过 8 层报具体 gid', () => {
  // 构造仅含 loca/glyf 的最小内存文档：g0→g1→… 单向复合链（单位矩阵、XY 零位移）
  function buildChain(numComp, emptyLast) {
    const recLen = 18; // 10 字节复合头 + flags/gid(4) + 两个 s16 参数(4)
    const glyf = new Uint8Array(numComp * recLen);
    const dv = new DataView(glyf.buffer);
    for (let g = 0; g < numComp; g++) {
      const o = g * recLen;
      dv.setInt16(o, -1, false);          // numberOfContours = -1
      // bbox 8 字节保持 0
      dv.setUint16(o + 10, 0x0003, false); // ARG_1_AND_2_ARE_WORDS | ARGS_ARE_XY_VALUES
      dv.setUint16(o + 12, g + 1, false);   // 组件指向下一个 gid
      dv.setInt16(o + 14, 0, false);
      dv.setInt16(o + 16, 0, false);
    }
    const numGlyphs = numComp + (emptyLast ? 1 : 0);
    const loca = new Uint8Array((numGlyphs + 1) * 4);
    const ld = new DataView(loca.buffer);
    for (let g = 0; g <= numComp; g++) ld.setUint32(4 * g, g * recLen, false);
    ld.setUint32(4 * numGlyphs, numComp * recLen, false); // 末空字形与结尾同偏移
    return { numGlyphs, indexToLocFormat: 1, tables: new Map([['loca', { raw: loca }], ['glyf', { raw: glyf }]]) };
  }
  // 8 层复合（g0..g7）→ g8 空：根在 level0，最深空字形在 level8，允许
  const doc8 = buildChain(8, true);
  const r8 = expandGlyph(doc8, 0);
  assert.equal(r8.kind, 'composite');
  assert.equal(r8.placed.length, 1);
  // 9 层复合（g0..g8）→ g9 空：进入 g9 时 level=9，必须报错且带 gid=9
  const doc9 = buildChain(9, true);
  assert.throws(() => expandGlyph(doc9, 0), err => {
    assert.equal(err.table, 'glyf');
    assert.equal(err.gid, 9);
    assert.match(err.message, /8 层/);
    return true;
  });
});

test('字距优先级：GPOS F1/F2 首命中（含 0 值类别命中）→ kern 回退', () => {
  const { km } = loadSample('compact_short');
  assert.equal(km.resolve(2, 3, 'gpos-first').value, -110);
  assert.equal(km.resolve(2, 3, 'gpos-first').source, 'gpos-f1');
  assert.equal(km.resolve(3, 5, 'gpos-first').value, -60, 'F1 第二个 PairSet');
  assert.equal(km.resolve(3, 2, 'gpos-first').value, 0, 'F2 类别矩阵结构性 0 命中，不回退 kern');
  assert.equal(km.resolve(3, 2, 'gpos-first').source, 'gpos-f2');
  assert.equal(km.resolve(3, 4, 'gpos-first').value, -50, 'F2 class(2,1)');
  assert.equal(km.resolve(2, 3, 'kern-only').value, -80);
  assert.equal(km.resolve(3, 2, 'kern-only').value, -75);
  assert.equal(km.resolve(3, 4, 'kern-only').value, -40);
  assert.equal(km.resolve(2, 3, 'none').value, 0);
  assert.equal(km.resolve(99, 99, 'gpos-first').hit, false);
});

// 独立的轴对齐矩形单元覆盖参考（测试内自有，不看 raster 实现）
function rectCellCoverage(rects, W, H, K) {
  const cov = new Float64Array(W * K * H);
  for (let j = 0; j < H; j++) for (let k = 0; k < W * K; k++) {
    const xl = k / K, xr = (k + 1) / K, yt = j, yb = j + 1;
    // 单元内矩形并集面积（x 区间扫描）
    let area = 0;
    const ys = [...new Set([yt, yb, ...rects.flatMap(r => [Math.max(yt, r[1]), Math.min(yb, r[3])]).filter(y => y > yt && y < yb)])].sort((a, b) => a - b);
    for (let i = 0; i < ys.length - 1; i++) {
      const ya = ys[i], ybb = ys[i + 1], ym = (ya + ybb) / 2;
      const xs = rects.filter(r => r[1] <= ym && r[3] >= ym).map(r => [Math.max(xl, r[0]), Math.min(xr, r[2])]).filter(p => p[1] > p[0]);
      if (!xs.length) continue;
      xs.sort((a, b) => a[0] - b[0]);
      let ux0 = xs[0][0], ux1 = xs[0][1], len = 0;
      for (const [a, b] of xs.slice(1)) {
        if (a <= ux1 + 1e-12) ux1 = Math.max(ux1, b);
        else { len += ux1 - ux0; ux0 = a; ux1 = b; }
      }
      len += ux1 - ux0;
      area += len * (ybb - ya);
    }
    cov[j * W * K + k] = Math.min(1, area * K);
  }
  return cov;
}
function rectSegs(rects, dir = 1) {
  // 每个矩形作为一条闭合有向轮廓（dir=1: 右下左上顺序，d 约定与 raster 一致）
  const segs = [];
  for (const [x0, y0, x1, y1] of rects) {
    const pts = dir === 1 ? [[x0, y0], [x0, y1], [x1, y1], [x1, y0]] : [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      segs.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1] });
    }
  }
  return segs;
}
function assertCoverageClose(actual, expected, tol = 1e-9) {
  assert.equal(actual.length, expected.length);
  let max = 0;
  for (let i = 0; i < actual.length; i++) max = Math.max(max, Math.abs(actual[i] - expected[i]));
  assert.ok(max <= tol, `coverage max diff ${max} > ${tol}`);
}

test('解析覆盖：整数对齐矩形逐单元精确', () => {
  const segs = rectSegs([[10, 20, 30, 40]]);
  const cov = coverageRegion(segs, { x0: 0, y0: 0, cols: 64, rows: 64, K: 1 });
  const ref = rectCellCoverage([[10, 20, 30, 40]], 64, 64, 1);
  assertCoverageClose(cov, ref, 1e-9);
  assert.equal(cov[20 * 64 + 10], 1);
  assert.equal(cov[39 * 64 + 29], 1);
  assert.equal(cov[19 * 64 + 10], 0);
});

test('解析覆盖：分数坐标矩形与独立矩形并集参考一致（远严于 1/512）', () => {
  const rects = [[10.5, 20.5, 30.25, 40.75], [12.25, 22.0, 25.5, 35.5]];
  const cov = coverageRegion(rectSegs(rects), { x0: 0, y0: 0, cols: 64, rows: 64, K: 1 });
  const ref = rectCellCoverage(rects, 64, 64, 1);
  assertCoverageClose(cov, ref, 2e-9);
});

test('非零绕数：外框 + 反向孔 → 孔单元为 0；同号重叠 → 并集不重复计数', () => {
  // 外矩形（d 约定方向）与反向内孔
  const outer = [[0, 0, 10, 10]];
  const hole = [[2, 2, 8, 8]];
  const segs = [...rectSegs(outer, 1), ...rectSegs(hole, -1)];
  const cov = coverageRegion(segs, { x0: 0, y0: 0, cols: 12, rows: 12, K: 1 });
  assert.equal(cov[5 * 12 + 5], 0, '孔中心无覆盖');
  assert.equal(cov[1 * 12 + 5], 1, '外框边带覆盖');
  assert.equal(cov[9 * 12 + 5], 1);

  // 两个同向重叠矩形：重叠区 winding=2 仍为覆盖 1（union 语义）
  const overlap = [[0.5, 0.5, 2.5, 2.5], [1.5, 0.5, 3.5, 2.5]];
  const cov2 = coverageRegion(rectSegs(overlap), { x0: 0, y0: 0, cols: 4, rows: 3, K: 1 });
  const ref2 = rectCellCoverage(overlap, 4, 3, 1);
  assertCoverageClose(cov2, ref2, 2e-9);
  for (let j = 0; j < 3; j++) for (let i = 0; i < 4; i++) assert.ok(cov2[j * 4 + i] <= 1 + 1e-12);
});

test('回归：g2 孔顶点落在条带断点的单元不再被吞（与 GEOS 参考 0.917695 一致，容差 1/512）', () => {
  const { doc } = loadSample('compact_short');
  const r = renderGlyphInspector(doc, 2, {}, { width: 220, height: 220, K: 1, mode: 'gray', padding: 26, flatTol: 0.0008 });
  const c = r.cov[63 * 220 + 109];
  assert.ok(Math.abs(c - 0.917695) < 1 / 512, `g2 apex cell cov=${c}`);
  assert.ok(c < 0.99, '孔楔形必须贡献覆盖缺口');
});

test('512 字 1024×512 RGB 全管线在 1.5s 内完成', () => {
  const { doc, cmap, km } = loadSample('bench_sans');
  const text = benchmarkText(512);
  const t0 = performance.now();
  const r = renderDocument(doc, cmap, km, {
    text, pxSize: 36, width: 1024, height: 512, kernMode: 'gpos-first',
    mode: 'rgb', lineHeightFactor: 1.2,
  });
  const ms = performance.now() - t0;
  assert.equal(Array.from(text).length, 512);
  assert.equal(r.image.data.length, 1024 * 512 * 4);
  assert.ok(ms < 1500, `渲染耗时 ${ms.toFixed(0)}ms 超过 1500ms`);
  console.log(`  [bench] 512 chars RGB pipeline ${ms.toFixed(1)}ms (raster ${r.timings.raster.toFixed(0)}ms, segs ${r.timings.segments})`);
});

test('导出 .ttf 校验和合规，编辑回导后布局覆盖哈希一致（重导一致）', async () => {
  const { doc, cmap, km } = loadSample('compact_short');
  const text = benchmarkText(512);
  const opts = { text, pxSize: 36, width: 1024, height: 512, kernMode: 'gpos-first', mode: 'rgb', lineHeightFactor: 1.2 };
  // 可精确 F2Dot14 表示的矩阵编辑 + 整数字距补丁
  const gposF1 = km.gposEntries.find(e => e.kind === 'gpos-f1' && e.firstGid === 2 && e.secondGid === 3);
  const kernPair = km.kernEntries.find(e => e.left === 2 && e.right === 3);
  const edits = {
    composite: { '9:0': { m: [-0.5, 0, 0, 1] } },
    kern: new Map([[kernPair.valueOffset, -100]]),
    GPOS: new Map([[gposF1.valueOffset, -120]]),
  };
  // 编辑后的字距模型（补丁先落到表字节再重建模型，与 App 编辑流程一致）
  const kernPatched = applyValuePatches(doc.tables.get('kern').raw, edits.kern);
  const gposPatched = applyValuePatches(doc.tables.get('GPOS').raw, edits.GPOS);
  const kmEdited = createKerningModel(doc, { kern: kernPatched, GPOS: gposPatched });
  const before = renderDocument(doc, cmap, kmEdited, { ...opts, compositeEdits: edits.composite });
  const hashBefore = await sha256Hex(new Uint8Array(before.cov.buffer, before.cov.byteOffset, before.cov.byteLength));

  const ex = exportTTF(doc, edits);
  assert.ok(ex.bytes.length <= 16 * 1024 * 1024);
  const doc2 = parseSFNT(ex.bytes, { fileName: 'exported.ttf' });
  assert.equal(doc2.validation.checksumValid, true);
  assert.equal(doc2.validation.fileOk, true);
  const km2 = createKerningModel(doc2);
  assert.equal(km2.resolve(2, 3, 'gpos-first').value, -120);
  assert.equal(km2.resolve(2, 3, 'kern-only').value, -100);
  const g9b = expandGlyph(doc2, 9);
  assert.ok(Math.abs(g9b.placed[0].M[0] - (-0.5)) < 1e-9);

  const cmap2 = createCmap(doc2);
  const after = renderDocument(doc2, cmap2, km2, opts); // 编辑已烘焙，不再叠加
  const hashAfter = await sha256Hex(new Uint8Array(after.cov.buffer, after.cov.byteOffset, after.cov.byteLength));
  assert.equal(hashAfter, hashBefore, '导出回导覆盖网格 SHA-256 必须一致');
  // 原始字体字节未被修改
  const origAgain = parseSFNT(base64ToBytes(SAMPLE_FONTS[0].base64));
  assert.equal(origAgain.validation.checksumValid, true);
});

test('坏表/循环复合/超限给出具体表名与字形号且保留原字体', () => {
  const original = base64ToBytes(SAMPLE_FONTS[0].base64);
  // 1) 循环复合：把 gid=7 第一个组件 gid 字段（glyf 内 288+12，文件 glyf off=604）改为 7
  const cyc = new Uint8Array(original);
  const dv = new DataView(cyc.buffer);
  dv.setUint16(604 + 288 + 12, 7, false);
  const docCyc = parseSFNT(cyc); // 目录/校验和不重算也能结构解析
  assert.throws(() => expandGlyph(docCyc, 7), err => {
    assert.equal(err.table, 'glyf');
    assert.equal(err.gid, 7);
    assert.match(err.message, /循环复合/);
    return true;
  });
  // 原始字体字节保持原样（补丁只作用于副本；原 gid=5 的高字节仍为 0x05）
  assert.equal(original[604 + 288 + 12 + 1], 5);
  assert.equal(cyc[604 + 288 + 12 + 1], 7);

  // 2) 表校验和损坏 → validation 报告具体表名
  const bad = new Uint8Array(original);
  bad[1064 + 4] ^= 0xFF; // hhea 表首字节（off=1064）
  const docBad = parseSFNT(bad);
  const hheaReport = docBad.validation.tables.find(t => t.tag === 'hhea');
  assert.equal(hheaReport.ok, false);
  assert.equal(docBad.validation.checksumValid, false);

  // 3) 表数据越界 → 报具体表名（首个表 GPOS 位于 188，长度 162，截断到 200 必越界）
  const trunc = original.slice(0, 200);
  assert.throws(() => parseSFNT(trunc), err => err.table === 'GPOS' && /越界/.test(err.message));

  // 4) 字形数超 4096 → 报 maxp
  const big = new Uint8Array(original);
  new DataView(big.buffer).setUint16(1200 + 4, 4097, false); // maxp off=1200, numGlyphs@+4
  assert.throws(() => parseSFNT(big), err => err.table === 'maxp');

  // 5) 非 TrueType sfnt 版本
  const otf = new Uint8Array(original);
  new DataView(otf.buffer).setUint32(0, 0x4f54544f /* OTTO */, false);
  assert.throws(() => parseSFNT(otf), /TrueType/);
});
