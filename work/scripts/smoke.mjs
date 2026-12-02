// 端到端冒烟：样例字体全管线（Node 直接运行）
import { readFileSync, writeFileSync } from 'node:fs';
import { parseSFNT } from '../../src/core/sfnt.js';
import { createCmap } from '../../src/core/cmap.js';
import { expandGlyph, inspectGlyph } from '../../src/core/glyf.js';
import { createKerningModel } from '../../src/core/kerning.js';
import { layoutText, benchmarkText } from '../../src/core/layout.js';
import { renderDocument, coverageBytes } from '../../src/core/pipeline.js';
import { sha256Hex } from '../../src/core/binary.js';
import { exportTTF } from '../../src/core/export-ttf.js';

const dir = '/home/wendy/jianzhi/feedback-tasks/truetype-outline-raster/work/samples-extracted/';
for (const fn of ['compact_short.ttf', 'bench_sans.ttf']) {
  console.log('\n########', fn);
  const bytes = new Uint8Array(readFileSync(dir + fn));
  const doc = parseSFNT(bytes, { fileName: fn });
  console.log('font name tables; numGlyphs', doc.numGlyphs, 'upem', doc.unitsPerEm, 'locaFmt', doc.indexToLocFormat);
  console.log('checksum valid:', doc.validation.checksumValid, 'fileOk', doc.validation.fileOk,
    'bad tables:', doc.validation.tables.filter(t => !t.ok).map(t => t.tag));
  const cmap = createCmap(doc);
  console.log('cmap selected:', cmap.subtableInfo.filter(s => s.selected).map(s => `${s.format} p${s.platformID}e${s.encodingID}`));
  for (const cp of [0x20, 0x41, 0x56, 0x4f, 0x65, 0xe9, 0xb4, 0x5b, 0x5c, 0x5d, 0x1f700, 0x78]) {
    console.log(`  U+${cp.toString(16).toUpperCase().padStart(4, '0')} -> g${cmap.map(cp)}`);
  }
  const km = createKerningModel(doc);
  console.log('kern entries:', km.kernEntries.map(e => `(${e.left},${e.right})=${e.value}@${e.valueOffset}`));
  console.log('gpos entries:', km.gposEntries.map(e => e.kind === 'gpos-f1'
    ? `F1(${e.firstGid},${e.secondGid})=${e.value}@${e.valueOffset}`
    : `F2[c${e.class1},c${e.class2}]=${e.value}@${e.valueOffset}`));
  for (const [l, r] of [[2, 3], [3, 2], [3, 4], [3, 5]]) {
    for (const mode of ['gpos-first', 'kern-only', 'none']) {
      const res = km.resolve(l, r, mode);
      console.log(`  pair(${l},${r}) ${mode}: ${res.value} via ${res.source} hit=${res.hit}`);
    }
  }
  // 关键复合字形
  const g7 = expandGlyph(doc, 7);
  console.log('g7 composite placed:', g7.placed.map(p => `ci${p.ci}->g${p.gid} M[${p.M.map(v=>v.toFixed(3))}] t=(${p.tx.toFixed(1)},${p.ty.toFixed(1)}) det=${p.det.toFixed(3)} align=${p.align ? JSON.stringify(p.align) : '-'}`));
  const g9 = expandGlyph(doc, 9);
  console.log('g9 mirror placed:', g9.placed.map(p => `g${p.gid} M[${p.M.map(v=>v.toFixed(2))}] t=(${p.tx},${p.ty}) reversed=${p.reversed} det=${p.det}`));
  const g10 = expandGlyph(doc, 10);
  console.log('g10 placed:', g10.placed.map(p => `ci${p.ci}->g${p.gid} M[${p.M.map(v=>v.toFixed(3))}] t=(${p.tx.toFixed(1)},${p.ty.toFixed(1)}) scaled=${p.scaledOffset} det=${p.det.toFixed(3)}`));
  console.log('g10 bbox', JSON.stringify(g10.bbox));
  const g4 = expandGlyph(doc, 4);
  console.log('g4 contours', g4.contours.length, 'segments', g4.contours.reduce((a, c) => a + c.length, 0), 'alignPts', g4.alignPoints.length);

  // 排版 + 光栅基准（512 字 / 1024×512 / RGB 3x 子像素）
  const text = benchmarkText(512);
  console.log('bench text codepoints:', Array.from(text).length);
  const t0 = performance.now();
  const layout = layoutText(doc, text, cmap, km, { pxSize: 36, width: 1024, height: 512, kernMode: 'gpos-first', lineHeightFactor: 1.2 });
  const tLayout = performance.now() - t0;
  console.log('lines', layout.lines.length, 'placements', layout.placements.length, 'layout ms', tLayout.toFixed(2),
    'last baseline', layout.placements[layout.placements.length - 1].y_px.toFixed(1),
    'first items', layout.placements.slice(0, 6).map(p => `${p.char}:g${p.gid}@${p.x_px.toFixed(1)},${p.y_px.toFixed(0)} k${p.kern_fu}`).join(' '));
  const r0 = performance.now();
  const rendered = renderDocument(doc, cmap, km, {
    text, pxSize: 36, width: 1024, height: 512, kernMode: 'gpos-first',
    mode: 'rgb', fg: [20, 24, 32], bg: [255, 255, 255], lineHeightFactor: 1.2,
  });
  const tRender = performance.now() - r0;
  console.log('pipeline timings', JSON.stringify({ ...rendered.timings, totalAll: tRender.toFixed(1) }));
  const sha = await sha256Hex(coverageBytes(rendered.cov));
  console.log('coverage sha256', sha.slice(0, 32), 'cov len', rendered.cov.length);
  let ink = 0; for (let i = 0; i < rendered.cov.length; i++) ink += rendered.cov[i];
  console.log('cov sum', ink.toFixed(0), 'mean', (ink / rendered.cov.length).toFixed(5));
  let nonZeroPix = 0;
  for (let p = 0; p < 1024 * 512; p++) if (rendered.chan.r[p] > 0.01 || rendered.chan.g[p] > 0.01 || rendered.chan.b[p] > 0.01) nonZeroPix++;
  console.log('nonzero channel pixels', nonZeroPix, 'sample pixel(100,256)', Array.from(rendered.image.data.slice((256 * 1024 + 100) * 4, (256 * 1024 + 100) * 4 + 3)));
  // 灰度模式计时
  const g0 = performance.now();
  renderDocument(doc, cmap, km, { text, pxSize: 36, width: 1024, height: 512, kernMode: 'gpos-first', mode: 'gray', lineHeightFactor: 1.2 });
  console.log('gray pipeline ms', (performance.now() - g0).toFixed(1));

  // 导出：改 g7 第二组件(g6) 点对齐 arg1 1→2？改为改 g9 矩阵 xScale -1→-0.9 + kern(2,3) -80→-100 + GPOS F1 (2,3) -110→-120
  const gposF1 = km.gposEntries.find(e => e.kind === 'gpos-f1' && e.firstGid === 2 && e.secondGid === 3);
  const kern03 = km.kernEntries.find(e => e.left === 2 && e.right === 3);
  const edits = {
    composite: { '9:0': { m: [-0.9, 0, 0, 1] } },
    kern: new Map([[kern03.valueOffset, -100]]),
    GPOS: new Map([[gposF1.valueOffset, -120]]),
  };
  const t4 = performance.now();
  const ex = exportTTF(doc, edits);
  console.log('export ms', (performance.now() - t4).toFixed(2), 'bytes', ex.bytes.length, 'changed', ex.changedTables, 'longLoca', ex.switchedToLongLoca, 'editedGids', ex.editedGids);
  const doc2 = parseSFNT(ex.bytes, { fileName: 'exported.ttf' });
  console.log('reparse checksumValid', doc2.validation.checksumValid, 'fileOk', doc2.validation.fileOk,
    'bad', doc2.validation.tables.filter(t => !t.ok).map(t => `${t.tag}:${t.computed.toString(16)}!=${t.expected.toString(16)}`));
  const km2 = createKerningModel(doc2);
  console.log('reimport pair(2,3) gpos-first', km2.resolve(2, 3, 'gpos-first'));
  console.log('reimport pair(2,3) kern-only', km2.resolve(2, 3, 'kern-only'));
  const g9b = expandGlyph(doc2, 9);
  console.log('reimport g9 M', g9b.placed[0].M.map(v => v.toFixed(4)), 't', g9b.placed[0].tx, 'reversed', g9b.placed[0].reversed);
  // 导出文件写到 work 供 Python 参考/检查
  const outPath = `/home/wendy/jianzhi/feedback-tasks/truetype-outline-raster/work/export-${fn}`;
  writeFileSync(outPath, ex.bytes);
  console.log('wrote', outPath);
}
