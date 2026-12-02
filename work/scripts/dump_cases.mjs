// 导出渲染中间产物供 Python 独立参考比对与目视检查
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parseSFNT } from '../../src/core/sfnt.js';
import { createCmap } from '../../src/core/cmap.js';
import { createKerningModel } from '../../src/core/kerning.js';
import { expandGlyph } from '../../src/core/glyf.js';
import { renderDocument, renderGlyphInspector } from '../../src/core/pipeline.js';
import { segmentsFromExpanded } from '../../src/core/raster.js';
import { benchmarkText } from '../../src/core/layout.js';

const root = '/home/wendy/jianzhi/feedback-tasks/truetype-outline-raster';
const outDir = root + '/work/refdata';
mkdirSync(outDir, { recursive: true });

function load(fn) {
  const bytes = new Uint8Array(readFileSync(`${root}/work/samples-extracted/${fn}`));
  const doc = parseSFNT(bytes, { fileName: fn });
  const cmap = createCmap(doc);
  const km = createKerningModel(doc);
  return { doc, cmap, km };
}

function writeF64(path, arr) {
  const buf = Buffer.alloc(arr.length * 8);
  for (let i = 0; i < arr.length; i++) buf.writeDoubleLE(arr[i], i * 8);
  writeFileSync(path, buf);
}
function writeRGBA(path, img) { writeFileSync(path, Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength)); }

// 1) 全文字基准渲染（compact_short, RGB, 36px）
{
  const { doc, cmap, km } = load('compact_short.ttf');
  const text = benchmarkText(512);
  const r = renderDocument(doc, cmap, km, {
    text, pxSize: 36, width: 1024, height: 512, kernMode: 'gpos-first',
    mode: 'rgb', fg: [18, 22, 34], bg: [255, 255, 255], lineHeightFactor: 1.2,
  });
  writeF64(`${outDir}/full_cov_rgb.f64`, r.cov);
  writeRGBA(`${outDir}/full_render_rgb.rgba`, r.image);
  writeFileSync(`${outDir}/full_meta.json`, JSON.stringify({ width: 1024, height: 512, K: 3, mode: 'rgb', textLen: text.length, timings: r.timings }, null, 2));
  // 同时导出灰度全图
  const rg = renderDocument(doc, cmap, km, { text, pxSize: 36, width: 1024, height: 512, kernMode: 'gpos-first', mode: 'gray', fg: [18, 22, 34], bg: [255, 255, 255], lineHeightFactor: 1.2 });
  writeF64(`${outDir}/full_cov_gray.f64`, rg.cov);
  writeRGBA(`${outDir}/full_render_gray.rgba`, rg.image);
  console.log('full dumped', r.timings);
}

// 2) 单字形检查器渲染（每 gid，220×220 灰度 K=1），并导出展平后的设备轮廓点链
for (const fn of ['compact_short.ttf', 'bench_sans.ttf']) {
  const { doc } = load(fn);
  const tag = fn.replace('.ttf', '');
  for (let gid = 0; gid < doc.numGlyphs; gid++) {
    const r = renderGlyphInspector(doc, gid, {}, { width: 220, height: 220, K: 1, mode: 'gray', padding: 26, flatTol: 0.0008 });
    writeF64(`${outDir}/glyph_${tag}_g${gid}_cov.f64`, r.cov);
    writeRGBA(`${outDir}/glyph_${tag}_g${gid}.rgba`, r.image);
    // 导出设备坐标轮廓链（用同一变换重算段并组织成点链）
    const exp = r.exp;
    const chains = [];
    if (r.transform && exp.contours.length) {
      const { q, ox, oy } = r.transform;
      for (const contour of exp.contours) {
        const chain = [];
        for (const s of contour) {
          // 用与 raster 相同的展平？这里导出原始二次段，Python 自行高精度展平
          chain.push({ a: [ox + s.a[0] * q, oy - s.a[1] * q], c: s.c ? [ox + s.c[0] * q, oy - s.c[1] * q] : null, b: [ox + s.b[0] * q, oy - s.b[1] * q] });
        }
        chains.push(chain);
      }
    }
    writeFileSync(`${outDir}/glyph_${tag}_g${gid}_seg.json`, JSON.stringify({ W: 220, H: 220, K: 1, transform: r.transform, chains }));
  }
  console.log('glyphs dumped for', tag);
}

// 3) 关键小网格用例：g9 镜像在 120×120、K=3（LCD 子列覆盖）
{
  const { doc } = load('compact_short.ttf');
  const r = renderGlyphInspector(doc, 9, {}, { width: 120, height: 120, K: 3, mode: 'rgb', padding: 20, flatTol: 0.0008 });
  writeF64(`${outDir}/g9_lcd_cov.f64`, r.cov);
  writeRGBA(`${outDir}/g9_lcd.rgba`, r.image);
  writeFileSync(`${outDir}/g9_lcd_meta.json`, JSON.stringify({ W: 120, H: 120, K: 3, transform: r.transform }));
  const lcdChains = [];
  if (r.transform && r.exp.contours.length) {
    const { q, ox, oy } = r.transform;
    for (const contour of r.exp.contours) {
      const chain = [];
      for (const s of contour) chain.push({ a: [ox + s.a[0] * q, oy - s.a[1] * q], c: s.c ? [ox + s.c[0] * q, oy - s.c[1] * q] : null, b: [ox + s.b[0] * q, oy - s.b[1] * q] });
      lcdChains.push(chain);
    }
  }
  writeFileSync(`${outDir}/g9_lcd_seg.json`, JSON.stringify({ W: 120, H: 120, K: 3, transform: r.transform, chains: lcdChains }));
  console.log('g9 lcd dumped');
}
console.log('done ->', outDir);
