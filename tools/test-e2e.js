#!/usr/bin/env node
/*
 * test-e2e.js — 从 samples/clean-window-cases.zip 走完整交付链路：
 * ZIP 解包 → delivery.json + master.ppm 解码 → Geometry 管线 → 导出 JSON，
 * 校验导出 schema（按编号保存、非空为源半开偶整数矩形、空框 null）并落盘样例导出。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const Geometry = require(path.join(ROOT, 'js', 'geometry.js'));
const PPM = require(path.join(ROOT, 'js', 'ppm.js'));
const ZipIO = require(path.join(ROOT, 'js', 'zipio.js'));

function validateExport(map, marks, label) {
  const ids = marks.map((m) => String(m.id));
  assert.deepStrictEqual(Object.keys(map).sort(), ids.slice().sort(), `${label}: 导出键必须等于角标编号`);
  for (const id of ids) {
    const v = map[id];
    if (v === null) continue;
    assert.ok(Array.isArray(v) && v.length === 4, `${label}#${id} 必须是 4 元组或 null`);
    const [l, t, r, b] = v;
    assert.ok(v.every((x) => Number.isInteger(x)), `${label}#${id} 坐标必须是整数`);
    assert.ok(v.every((x) => x % 2 === 0), `${label}#${id} 必须四边收至偶数`);
    assert.ok(l < r && t < b, `${label}#${id} 左闭右开且有正面积`);
  }
}

(async () => {
  const zipBytes = fs.readFileSync(path.join(ROOT, 'samples', 'clean-window-cases.zip'));
  const zip = await ZipIO.readZip(new Uint8Array(zipBytes));
  const picked = ZipIO.pickCaseFiles(zip);
  assert.ok(picked, 'zip 内应含 delivery.json 与 master.ppm');
  const ppm = PPM.decode(picked.ppmBytes);
  assert.strictEqual(ppm.width, 96);
  assert.strictEqual(ppm.height, 64);
  assert.strictEqual(picked.config.fit, 'contain');

  const pipe = Geometry.buildPipeline(picked.config);
  const results = Geometry.computeAll(pipe, picked.config.marks);
  const map = Geometry.exportMap(results);
  validateExport(map, picked.config.marks, 'sample-contain');
  assert.deepStrictEqual(map, { '1': [14, 24, 28, 58], '2': [60, 4, 86, 34] });

  // 切 cover 再走一遍（页面的核心交互之一）
  const coverCfg = Object.assign({}, picked.config, { fit: 'cover' });
  const pipeCover = Geometry.buildPipeline(coverCfg);
  const mapCover = Geometry.exportMap(Geometry.computeAll(pipeCover, coverCfg.marks));
  validateExport(mapCover, coverCfg.marks, 'sample-cover');
  assert.deepStrictEqual(mapCover, { '1': [34, 30, 38, 42], '2': [54, 20, 64, 32] });

  // 落盘一份 contain 导出，供人工/浏览器对照
  const outDir = path.join(ROOT, 'work', 'out');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'export-sample-contain.json'), JSON.stringify(map, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'export-sample-cover.json'), JSON.stringify(mapCover, null, 2) + '\n');

  console.log('OK e2e：zip → PPM(' + ppm.width + '×' + ppm.height + ') → 管线 → 导出');
  console.log('  contain =', JSON.stringify(map));
  console.log('  cover   =', JSON.stringify(mapCover));
  console.log('  已写 work/out/export-sample-{contain,cover}.json');
})().catch((e) => { console.error('E2E FAIL\n' + (e.stack || e)); process.exit(1); });
