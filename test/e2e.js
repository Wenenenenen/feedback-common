/*
 * 浏览器端到端验证：静态服务器 + Playwright/Chromium 跑验收主流程。
 * 运行: node test/e2e.js
 * （若仓库内没有 playwright，会尝试复用 feedback-verify 工作区里的安装）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(__dirname, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

let playwright;
try { playwright = require('playwright'); }
catch {
  const candidate = '/home/wendy/jianzhi/feedback-verify/bend-channel-score/node_modules/playwright';
  playwright = require(candidate);
}

let failures = 0;
function check(cond, msg) {
  console.log((cond ? '  ✓ ' : '  ✗ FAIL: ') + msg);
  if (!cond) failures++;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.rgb': 'application/octet-stream', '.png': 'image/png',
};
const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.normalize(path.join(ROOT, urlPath));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found: ' + urlPath); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

function startServer() {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function main() {
  const PORT = await startServer();
  const URL = `http://127.0.0.1:${PORT}/index.html`;
  console.log('server:', URL);

  const browser = await playwright.chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const t = msg.text();
      if (!/favicon|Failed to load resource.*404/.test(t)) consoleErrors.push(t);
    }
  });
  page.on('pageerror', (err) => consoleErrors.push('PAGEERROR: ' + err.message));

  try {
    console.log('== 启动并自动载入 samples/block-light.json ==');
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.VL && window.VL.summary().chunks === 2, null, { timeout: 10000 });
    await page.waitForTimeout(400);
    const stats = await page.textContent('#dataset-stats');
    check(/2 区块/.test(stats) && /2 操作/.test(stats), '状态栏显示 2 区块 / 2 操作：' + stats.trim());
    const initCell = await page.evaluate(() => window.VL.getCell([1, 0, 0], [0, 3, 3]).light);
    check(JSON.stringify(initCell) === JSON.stringify([6, 1, 0]), '初始右区接缝格 RGB(6,1,0)：' + JSON.stringify(initCell));

    // 画布确实画出了灯光像素
    const litPixels = await page.evaluate(() => {
      const cv = document.getElementById('slice-canvas');
      const ctx = cv.getContext('2d');
      const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
      let red = 0, bright = 0;
      for (let i = 0; i < img.length; i += 4) {
        if (img[i] > 60 && img[i + 1] < 60 && img[i + 2] < 60) red++;
        if (img[i] + img[i + 1] + img[i + 2] > 120) bright++;
      }
      return { red, bright, w: cv.width, h: cv.height };
    });
    check(litPixels.red > 20 || litPixels.bright > 20, '切片画布含灯光像素：' + JSON.stringify(litPixels));
    await page.screenshot({ path: path.join(TMP, 'shot-sample.png') });

    console.log('== 切片点选探针（跨瓦片命中） ==');
    const clickPos = await page.evaluate(() => {
      const g = window.__VL_APP__.geom;
      const cv = document.getElementById('slice-canvas');
      const rect = cv.getBoundingClientRect();
      // 默认 Y 轴层 3：平面 u=X、v=Z；点右区 [1,0,0] 局部 [0,3,3]（接缝传入格）
      const t = g.tiles.find((t) => t.ch.key === '1,0,0');
      return { x: rect.left + t.ox + (0 + 0.5) * g.s, y: rect.top + t.oy + (3 + 0.5) * g.s };
    });
    await page.mouse.click(clickPos.x, clickPos.y);
    await page.waitForTimeout(120);
    await page.mouse.move(12, 940); // 移到画布外，触发 pointerleave → 显示锁定探针
    await page.waitForTimeout(120);
    const insp = await page.textContent('#inspector');
    const pin = await page.evaluate(() => window.__VL_APP__.pin);
    check(pin && pin.key === '1,0,0' && pin.at.join(',') === '0,3,3' && /\(6,1,0\)/.test(insp) && /已锁定/.test(await page.textContent('#inspector-mode')),
      '点击右区接缝格命中探针并锁定显示 (6,1,0)：' + JSON.stringify(pin));

    console.log('== UI 逐条回放：卸载 / 重载 ==');
    await page.click('#btn-next');
    await page.waitForFunction(() => window.VL.pos === 1, null, { timeout: 5000 });
    let c1 = await page.evaluate(() => window.VL.getCell([1, 0, 0], [0, 3, 3]).light);
    check(JSON.stringify(c1) === JSON.stringify([0, 0, 0]), '第 1 步（卸载）后接缝格归零：' + JSON.stringify(c1));
    const readout1 = (await page.textContent('#step-readout')).trim();
    check(readout1 === '第 1 / 2 步', '回放读数 ' + readout1);
    const banner1 = await page.textContent('#step-changes');
    check(/\[1,0,0\]/.test(banner1) && !/\[0,0,0\]/.test(banner1.replace(/区块 \[1,0,0\][\s\S]*$/, '')), '本步横幅只列右区：' + banner1.replace(/\s+/g, ' ').trim().slice(0, 120));
    const rowText1 = await page.textContent('#ledger-rows');
    check(/#1/.test(rowText1) && /\[1,0,0\]/.test(rowText1), '清单第 1 行列出 [1,0,0]');

    await page.click('#btn-next');
    await page.waitForFunction(() => window.VL.pos === 2, null, { timeout: 5000 });
    let c2 = await page.evaluate(() => window.VL.getCell([1, 0, 0], [0, 3, 3]).light);
    check(JSON.stringify(c2) === JSON.stringify([6, 1, 0]), '第 2 步（重载）后恢复 (6,1,0)：' + JSON.stringify(c2));
    const banner2 = await page.textContent('#step-changes');
    check(/\[1,0,0\]/.test(banner2), '重载步横幅仍只列右区');

    console.log('== 导出下载：chunk[0,0,0] 与 chunk[1,0,0] ==');
    const [dlA] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-export'),
    ]);
    const pathA = path.join(TMP, 'export-chunk0.rgb');
    await dlA.saveAs(pathA);
    const bufA = fs.readFileSync(pathA);
    check(bufA.length === 12288, '导出 chunk[0,0,0] 长度 12288（实际 ' + bufA.length + '）');
    const offA = 3 * (15 + 16 * 3 + 256 * 3);
    check([bufA[offA], bufA[offA + 1], bufA[offA + 2]].join(',') === '7,2,0',
      'chunk[0,0,0] [15,3,3] 偏移 ' + offA + ' 字节 = 7,2,0（实际 ' + [bufA[offA], bufA[offA+1], bufA[offA+2]].join(',') + '）');

    await page.selectOption('#export-chunk', '1,0,0');
    await page.waitForTimeout(150);
    const [dlB] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-export-2'),
    ]);
    const pathB = path.join(TMP, 'export-chunk1.rgb');
    await dlB.saveAs(pathB);
    const bufB = fs.readFileSync(pathB);
    const offB = 3 * (0 + 16 * 3 + 256 * 3);
    check(bufB.length === 12288 && [bufB[offB], bufB[offB + 1], bufB[offB + 2]].join(',') === '6,1,0',
      'chunk[1,0,0] [0,3,3] 偏移 ' + offB + ' 字节 = 6,1,0（实际 ' + [bufB[offB], bufB[offB+1], bufB[offB+2]].join(',') + '）');

    console.log('== 验收2 场景（衰减对拍数值）经页面 API 载入 ==');
    const case2 = {
      chunks: [
        { at: [0, 0, 0], cells: [{ at: [14, 3, 3], emit: [8, 0, 0] }, { at: [15, 3, 3], atten: [2, 1, 1] }] },
        { at: [1, 0, 0], cells: [{ at: [1, 3, 3], emit: [0, 7, 4] }] },
      ], events: [],
    };
    const v2 = await page.evaluate((d) => {
      window.VL.loadData(d); window.__VL_APP__.sync();
      return {
        x15: window.VL.getCell([0, 0, 0], [15, 3, 3]).light,
        x16: window.VL.getCell([1, 0, 0], [0, 3, 3]).light,
      };
    }, case2);
    check(JSON.stringify(v2.x15) === JSON.stringify([6, 5, 2]), '页面引擎 x=15 = (6,5,2)：' + JSON.stringify(v2.x15));
    check(JSON.stringify(v2.x16) === JSON.stringify([5, 6, 3]), '页面引擎 x=16 = (5,6,3)：' + JSON.stringify(v2.x16));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(TMP, 'shot-case2.png') });

    console.log('== 验收5：UI 一键压测按钮 ==');
    await page.click('#btn-bench');
    await page.waitForSelector('#bench-card:not([hidden]) #bench-verdict.pass', { timeout: 20000 });
    const report = await page.evaluate(() => window.__VL_BENCH_REPORT__);
    check(report.pass === true, '压测报告判定通过');
    check(report.ledger === 20000, '清单 20000 条（实际 ' + report.ledger + '）');
    check(report.onlyLamp === true, '每步只列灯区块');
    check(report.allBlack === true, '末帧全黑');
    check(report.ms < 8000, '浏览器内压测耗时 ' + report.ms.toFixed(0) + 'ms < 8000');
    const badge = (await page.textContent('#perf-badge')).trim();
    check(/8000/.test(badge) && /✓/.test(badge), '性能徽章：' + badge);
    await page.screenshot({ path: path.join(TMP, 'shot-bench.png'), fullPage: false });

    console.log('== 直接 API 计时（模拟评测脚本） ==');
    const apiTiming = await page.evaluate(() => {
      const t0 = performance.now();
      window.VL.loadData(window.VLCore.benchmarkData());
      const r = window.VL.runAll();
      return { ms: r.ms, len: r.entries.length, pos: window.VL.pos };
    });
    check(apiTiming.len === 20000 && apiTiming.pos === 20000, 'API runAll 20000 步清单完整');
    check(apiTiming.ms < 8000, 'API 回放计时 ' + apiTiming.ms.toFixed(0) + 'ms < 8000');

    console.log('== 导入 samples/benchmark-20k.json 文件并全部回放 ==');
    await page.setInputFiles('#file-input', path.join(ROOT, 'samples', 'benchmark-20k.json'));
    await page.waitForFunction(() => /20000 操作/.test(document.getElementById('dataset-stats').textContent), null, { timeout: 15000 });
    await page.click('#btn-run-all');
    await page.waitForFunction(() => window.VL.entries.length === 20000 && /全量回放/.test(document.getElementById('ledger-timing').textContent), null, { timeout: 20000 });
    const fileBench = await page.evaluate(() => {
      let black = true;
      for (const k of window.VL.chunkKeys()) { const ch = window.VL.getChunk(k); for (let b = 0; b < 12288; b++) if (ch.light[b]) { black = false; break; } if (!black) break; }
      return { ms: window.VL.lastRunMs, black, n: window.VL.entries.length };
    });
    check(fileBench.n === 20000 && fileBench.black, '文件导入回放后清单 20000、末帧全黑');
    check(fileBench.ms < 8000, '文件数据回放耗时 ' + fileBench.ms.toFixed(0) + 'ms');
    // 虚拟列表 DOM 行数远小于 20000
    const rowCount = await page.$$eval('#ledger-rows .ledger-row', (els) => els.length);
    check(rowCount < 60, '虚拟列表只渲染可见行（实际 DOM 行 ' + rowCount + '）');

    console.log('== file:// 直接打开（内置样例兜底） ==');
    const page2 = await context.newPage();
    const errs2 = [];
    page2.on('pageerror', (e) => errs2.push(e.message));
    await page2.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
    await page2.waitForFunction(() => window.VL && window.VL.summary().chunks === 2, null, { timeout: 8000 });
    const fileProto = await page2.evaluate(() => window.VL.getCell([1, 0, 0], [0, 3, 3]).light);
    check(JSON.stringify(fileProto) === JSON.stringify([6, 1, 0]), 'file:// 打开经内置样例得到 (6,1,0)');
    check(errs2.length === 0, 'file:// 无页面脚本错误' + (errs2.length ? '：' + errs2.join(';') : ''));
    await page2.close();

    check(consoleErrors.length === 0, 'HTTP 页面无 console error / pageerror' + (consoleErrors.length ? '：\n    ' + consoleErrors.join('\n    ') : ''));
  } catch (e) {
    failures++;
    console.error('  ✗ E2E 异常:', e && e.stack || e);
    await page.screenshot({ path: path.join(TMP, 'shot-error.png') }).catch(() => {});
  } finally {
    await browser.close();
    server.close();
  }

  console.log('\n========================================');
  console.log('E2E 失败项: ' + failures);
  process.exit(failures ? 1 : 0);
}
main();
