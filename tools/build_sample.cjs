#!/usr/bin/env node
/* build_sample.cjs — 把题给样例打包成浏览器可直接 <script> 加载的 js/sample.js。
 * 默认从 samples/descriptor-perturb-cases.zip 内读取 graphics_compute_basic.json
 * （用 js/zipread.js 的零依赖 ZIP+deflate 解析；zip 内容仅作数据）。
 * 也可传一个解压后的 JSON 路径作为参数。 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');

async function main() {
  let data;
  const arg = process.argv[2];
  if (arg) {
    data = JSON.parse(fs.readFileSync(arg, 'utf8'));
  } else {
    require(path.join(ROOT, 'js', 'zipread.js')); // 在 Node 上挂到 globalThis.ZipRead
    const ZipRead = globalThis.ZipRead;
    const zipPath = path.join(ROOT, 'samples', 'descriptor-perturb-cases.zip');
    const buf = fs.readFileSync(zipPath);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const entries = await ZipRead.readZip(ab);
    const key = Object.keys(entries).find((n) => n.endsWith('graphics_compute_basic.json'));
    if (!key) throw new Error('zip 内未找到 graphics_compute_basic.json');
    data = JSON.parse(entries[key].text);
  }
  const dst = path.join(ROOT, 'js', 'sample.js');
  const banner = '/* 自动生成：题给样例 graphics_compute_basic.json（descriptor-perturb-cases.zip）。请勿手改。 */\n';
  fs.writeFileSync(dst, banner + 'window.DP_SAMPLE = ' + JSON.stringify(data, null, 2) + ';\n', 'utf8');
  console.log(`wrote ${dst} (${(fs.statSync(dst).size / 1024).toFixed(1)} KiB, ${data.commands.length} commands)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
