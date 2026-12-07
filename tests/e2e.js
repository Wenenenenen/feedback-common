#!/usr/bin/env node
/* End-to-end smoke test of index.html with headless chromium (playwright).
 * Serves the repo root over http, imports the built-in sample, recomputes,
 * picks a pixel, then imports a 4M-pixel package and times the recompute.
 * Usage: NODE_PATH=$(npm root -g) node tests/e2e.js
 */
'use strict';
const path = require('path');
const http = require('http');
const fs = require('fs');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };

function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
      fs.readFile(p === ROOT + '/' ? path.join(ROOT, 'index.html') : p, (err, data) => {
        if (err) { res.writeHead(404); res.end('nope'); return; }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
        res.end(data);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

(async () => {
  const srv = await serve();
  const port = srv.address().port;
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto(`http://127.0.0.1:${port}/index.html`);

  // 1. built-in sample
  await page.click('#loadSample');
  await page.waitForFunction(() => document.getElementById('importStatus').textContent.includes('已导入'));
  console.log('import:', await page.textContent('#importStatus'));
  console.log('compute:', await page.textContent('#computeStatus'));

  // 2. pick a pixel on the source canvas, check the info table appears
  await page.click('#cvSrc', { position: { x: 30, y: 20 } });
  await page.waitForFunction(() => document.getElementById('pixelInfo').innerHTML.includes('输出码'));
  const info = await page.textContent('#pixelInfo');
  console.log('pixel info ok:', /增量/.test(info) && /短窗/.test(info) && /长窗/.test(info));

  // 3. frame navigation
  await page.click('#next');
  const frameNo = await page.textContent('#frameNo');
  console.log('frame nav:', frameNo === '2' ? 'ok' : 'FAIL got ' + frameNo);

  // 4. invalid params rejected
  await page.fill('#pShort', '5');
  await page.fill('#pLong', '2');
  await page.click('#recompute');
  const perr = await page.textContent('#paramError');
  console.log('param validation:', perr.includes('短半径不能大于长半径') ? 'ok' : 'FAIL: ' + perr);
  await page.fill('#pShort', '0');
  await page.fill('#pLong', '4');

  // 5. 4M-pixel package: import + recompute timing
  await page.setInputFiles('#file', '/tmp/mb-test/big.json');
  await page.waitForFunction(() => document.getElementById('importStatus').textContent.includes('4,000,000'), { timeout: 30000 });
  const t0 = Date.now();
  await page.click('#recompute');
  await page.waitForFunction(() => /本次重算耗时/.test(document.getElementById('computeStatus').textContent));
  const wall = Date.now() - t0;
  const status = await page.textContent('#computeStatus');
  console.log(`4M recompute: wall=${wall}ms, page reports: ${status}`, wall < 6000 ? 'OK (<6s)' : 'FAIL (>=6s)');

  // 6. download produces JSON
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#download')
  ]);
  const dlPath = await download.path();
  const obj = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  console.log('download:', obj.frames.length === 100 && obj.frames[0].pixels.length === 40000 ? 'ok' : 'FAIL');

  if (errors.length) { console.log('PAGE ERRORS:\n' + errors.join('\n')); process.exit(1); }
  await browser.close();
  srv.close();
  console.log('E2E done.');
})().catch((e) => { console.error(e); process.exit(1); });
