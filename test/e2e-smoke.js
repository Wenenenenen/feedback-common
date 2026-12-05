/*
 * 端到端冒烟 / 视觉验证：node test/e2e-smoke.js
 * 自带零依赖静态服务器 + 本机缓存 Chromium；
 * 断言样例规划结果、DOM 联动、档检查、文件导入、CSV 下载、键盘跳帧、窄屏无横向溢出，
 * 并把截图写入 test/shots/ 供人工目检。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

let playwright;
try { playwright = require('playwright'); }
catch (e) { playwright = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'); }

const CHROME_CANDIDATES = [
  '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  '/home/wendy/.cache/ms-playwright/chromium-1200/chrome-linux/chrome',
  '/home/wendy/.cache/ms-playwright/chromium-1187/chrome-linux/chrome'
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function startServer() {
  return new Promise(function (resolve) {
    const server = http.createServer(function (req, res) {
      try {
        var urlPath = decodeURIComponent(req.url.split('?')[0]);
        if (urlPath === '/favicon.ico') { res.writeHead(204); res.end(); return; }
        var rel = urlPath === '/' ? '/index.html' : urlPath;
        var filePath = path.normalize(path.join(ROOT, rel));
        if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
        fs.readFile(filePath, function (err, data) {
          if (err) { res.writeHead(404); res.end('not found: ' + rel); return; }
          res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
          res.end(data);
        });
      } catch (e) { res.writeHead(500); res.end(String(e)); }
    });
    server.listen(0, '127.0.0.1', function () { resolve(server); });
  });
}

let failures = 0;
function check(cond, msg) {
  if (cond) { console.log('  ✓ ' + msg); }
  else { failures++; console.error('  ✗ ' + msg); }
}

(async function main() {
  const server = await startServer();
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port + '/index.html';
  console.log('静态服务器: ' + base);

  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  } catch (e) {
    console.log('默认 launch 失败，尝试缓存 Chromium 可执行文件: ' + e.message.split('\n')[0]);
    for (const exe of CHROME_CANDIDATES) {
      if (fs.existsSync(exe)) {
        try { browser = await playwright.chromium.launch({ headless: true, executablePath: exe, args: ['--no-sandbox', '--disable-dev-shm-usage'] }); break; }
        catch (e2) { console.log('  启动失败 ' + exe + ': ' + e2.message.split('\n')[0]); }
      }
    }
  }
  if (!browser) { console.error('无法启动浏览器'); process.exit(2); }

  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', function (err) { pageErrors.push(String(err && err.stack || err)); });
  page.on('console', function (msg) {
    if (msg.type() === 'error') {
      var text = msg.text();
      if (!/favicon|Failed to load resource/i.test(text)) consoleErrors.push(text);
    }
  });

  // ---- 1. 首屏样例自动加载 ----
  await page.goto(base, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(function () { return window.BoomApp && window.BoomApp.getState().records.length === 3; }, { timeout: 15000 });
  // 等 HTTP 回源加载完成（source 变为仓库文件名）
  await page.waitForFunction(function () { return /samples\/camera-boom\.json$/.test(window.BoomApp.getState().source || ''); }, { timeout: 10000 }).catch(function () {});
  await page.waitForTimeout(400);

  const st0 = await page.evaluate(function () { return window.BoomApp.getState(); });
  check(st0.stats.frameCount === 3 && st0.stats.boxCount === 1, '样例载入：3 帧 1 盒（source=' + st0.source + '）');
  check(JSON.stringify(st0.records.map(function (r) { return r.tier; })) === '[511,639,1024]', '规划档位锚点 [511,639,1024]，实际 ' + JSON.stringify(st0.records.map(function (r) { return r.tier; })));
  check(st0.records[0].blocked === false && st0.records[1].ceiling === 639 && st0.records[2].cut === true, '帧1 上限 639；帧2 切镜');

  const rowCount = await page.locator('#frameTbody tr').count();
  check(rowCount === 3, '表格渲染 3 行，实际 ' + rowCount);
  const chip0 = await page.locator('#stageChip').textContent();
  check(/帧 0/.test(chip0) && /档 511/.test(chip0), '舞台状态芯片显示帧0/档511：' + chip0.trim());
  const chipBox = await page.locator('#stageChip').boundingBox();
  const stageBox0 = await page.locator('#stage').boundingBox();
  check(!!chipBox && !!stageBox0 &&
    Math.abs((chipBox.x + chipBox.width / 2) - (stageBox0.x + stageBox0.width / 2)) < 40 &&
    chipBox.y < stageBox0.y + 60,
    '状态芯片居中定位在舞台顶部（芯片中心 x=' + (chipBox && Math.round(chipBox.x + chipBox.width / 2)) +
      '，舞台中心 x=' + (stageBox0 && Math.round(stageBox0.x + stageBox0.width / 2)) + '）');
  const drawnPixels = await page.evaluate(function () {
    var c = document.getElementById('view3d');
    var ctx = c.getContext('2d');
    var d = ctx.getImageData(0, 0, c.width, c.height).data;
    var n = 0;
    for (var i = 3; i < d.length; i += 4) { if (d[i] > 20) n++; }
    return n;
  });
  check(drawnPixels > 8000, '3D 画布有实质绘制内容（非透明像素 ' + drawnPixels + '）');
  const tierHero = await page.locator('.tier-hero .th-tier').textContent();
  check(tierHero.trim() === '511', '当前帧决策大数字 511');
  const canvasOk = await page.evaluate(function () {
    var c = document.getElementById('view3d');
    return c.width > 100 && c.height > 100;
  });
  check(canvasOk, '3D canvas 已分配像素尺寸');

  await page.screenshot({ path: path.join(SHOTS, '01-desktop-frame0.png') });

  // ---- 2. 跳帧到帧2（切镜 1024） ----
  await page.evaluate(function () { window.BoomApp.seekFrame(2); });
  await page.waitForTimeout(120);
  const chip2 = await page.locator('#stageChip').textContent();
  check(/帧 2/.test(chip2) && /档 1024/.test(chip2), '跳帧到 2 显示档 1024：' + chip2.trim());
  const frameInput = await page.inputValue('#frameInput');
  check(frameInput === '2', '帧号输入框同步为 2');
  const curRow = await page.locator('#frameTbody tr.cur').getAttribute('data-frame');
  check(curRow === '2', '表格当前行高亮帧 2');
  await page.screenshot({ path: path.join(SHOTS, '02-frame2-cut1024.png') });

  // ---- 3. 回帧0，指定档 512（擦边碰撞）与 511（通过） ----
  await page.evaluate(function () { window.BoomApp.seekFrame(0); });
  await page.evaluate(function () { window.BoomApp.setInspectTier(512); });
  await page.waitForTimeout(150);
  const pillHit = await page.locator('#boxHitPill').textContent();
  check(/1 \/ 1 盒碰撞/.test(pillHit), '指定档 512：擦边命中 1/1，pill=' + pillHit.trim());
  const hitRowClass = await page.locator('.box-row[data-id="1"]').getAttribute('class');
  check(/hit/.test(hitRowClass), '挡盒列表行标记 hit');
  const resultText = await page.locator('.box-row[data-id="1"] .box-result').textContent();
  check(resultText.trim() === '碰撞', '盒结果文案=碰撞，实际「' + resultText.trim() + '」');
  await page.screenshot({ path: path.join(SHOTS, '03-tier512-grazing-hit.png') });

  await page.evaluate(function () { window.BoomApp.setInspectTier(511); });
  await page.waitForTimeout(120);
  const pillMiss = await page.locator('#boxHitPill').textContent();
  check(/0 \/ 1 盒碰撞/.test(pillMiss), '指定档 511：无碰撞 0/1，pill=' + pillMiss.trim());
  await page.evaluate(function () { window.BoomApp.setFollow(true); });
  await page.waitForTimeout(120);
  const followTier = await page.inputValue('#tierInput');
  check(followTier === '511', '回到跟随实际档 -> 检查档恢复 511');

  // ---- 4. 键盘跳帧 ----
  await page.click('body', { position: { x: 10, y: 400 } });
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(100);
  const kbFrame = await page.inputValue('#frameInput');
  check(kbFrame === '1', '右方向键跳一帧到 1，实际 ' + kbFrame);
  await page.keyboard.press('Shift+ArrowRight');
  await page.waitForTimeout(100);
  const kbFrame2 = await page.inputValue('#frameInput');
  check(kbFrame2 === '3' ? false : kbFrame2 === '2', 'Shift+右跳 10 帧被夹到末帧 2，实际 ' + kbFrame2);

  // ---- 5. 文件导入（真实 file input） ----
  await page.setInputFiles('#fileInput', path.join(ROOT, 'samples', 'camera-boom.json'));
  await page.waitForFunction(function () { return /(^|\/)camera-boom\.json$/.test(window.BoomApp.getState().source || '') && window.BoomApp.getState().records.length === 3; }, { timeout: 10000 });
  await page.waitForSelector('.toast.ok', { timeout: 6000 });
  await page.waitForTimeout(200);
  const toastText = await page.locator('.toast.ok').last().textContent().catch(function () { return ''; });
  check(/已载入/.test(toastText), '导入文件出现成功 toast：' + toastText.trim());

  // ---- 6. CSV 下载 ----
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10000 }),
    page.click('#btnExportCSV')
  ]);
  const dlPath = await download.path();
  const csv = fs.readFileSync(dlPath, 'utf8');
  check(/^﻿frame,cut,first_frame,blocked,tier/.test(csv), 'CSV 表头与 BOM 正确');
  check(/\n0,1,1,0,511,1024/.test(csv) && /\n1,0,0,0,639,639/.test(csv) && /\n2,1,0,0,1024,1024/.test(csv), 'CSV 含三帧锚点记录');

  // JSON 导出 API 内容
  const jsonText = await page.evaluate(function () { return window.BoomApp.getJSON(); });
  const jsonObj = JSON.parse(jsonText);
  check(jsonObj.format === 'camera-boom-replay/frame-records' && jsonObj.records.length === 3, 'JSON 导出结构正确');

  // ---- 7. 时间轴交互：点击曲线区域跳帧 ----
  const tlBox = await page.locator('#timeline').boundingBox();
  await page.mouse.click(tlBox.x + tlBox.width * 0.9, tlBox.y + tlBox.height * 0.5);
  await page.waitForTimeout(150);
  const tlFrame = await page.inputValue('#frameInput');
  check(Number(tlFrame) >= 2, '点击时间轴右端跳到帧 ' + tlFrame);

  // ---- 8. 较大合成数据：500 帧 / 40 盒 + 阻塞场景，验证性能与渲染 ----
  const stress = await page.evaluate(function () {
    var frames = [], boxes = [];
    for (var f = 0; f < 500; f++) {
      frames.push({ look: [Math.round(Math.sin(f / 23) * 60), 0, 0], ideal: [Math.round(Math.cos(f / 17) * 120) + 200, 40, -20], cut: f % 40 === 0 });
    }
    for (var i = 0; i < 40; i++) {
      var c = [(i * 53) % 260 - 40, (i * 17) % 60 - 30, (i * 31) % 60 - 30];
      boxes.push({ id: i + 1, min: [c[0] - 3, c[1] - 3, c[2] - 3], max: [c[0] + 3, c[1] + 3, c[2] + 3], from: i % 5, to: 500 - (i % 9), kind: i % 2 ? 'arm' : 'point' });
    }
    return { radius: 2, extend: 96, frames: frames, boxes: boxes };
  });
  const t0 = Date.now();
  const okLoad = await page.evaluate(async function (doc) { return await window.BoomApp.loadObject(doc, 'stress-500x40.json'); }, stress);
  await page.waitForTimeout(400);
  const stressMs = Date.now() - t0;
  check(okLoad === true, '500 帧 / 40 盒合成数据载入成功（含异步规划）');
  const stressRows = await page.locator('#frameTbody tr').count();
  check(stressRows === 500, '大表渲染 500 行，实际 ' + stressRows);
  const boxRows = await page.locator('.box-row').count();
  check(boxRows === 40, '挡盒列表 40 行，实际 ' + boxRows);
  await page.screenshot({ path: path.join(SHOTS, '04-stress-500x40.png') });
  console.log('  · 合成数据端到端载入+渲染耗时 ' + stressMs + ' ms');

  // ---- 9. 回到样例，移动端窄屏 ----
  await page.evaluate(function () { window.BoomApp.loadObject(window.SAMPLE_CAMERA_BOOM, 'samples/camera-boom.json（内置）'); });
  await page.waitForFunction(function () { return window.BoomApp.getState().records.length === 3; });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  const overflow = await page.evaluate(function () {
    return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, sh: document.body.scrollHeight };
  });
  check(overflow.sw <= overflow.iw + 2, '390px 窄屏无横向溢出（scrollWidth=' + overflow.sw + ', innerWidth=' + overflow.iw + '）');
  await page.screenshot({ path: path.join(SHOTS, '05-mobile-390.png'), fullPage: true });

  // ---- 10. 控制台 / 页面异常 ----
  check(pageErrors.length === 0, '无未捕获页面异常' + (pageErrors.length ? '：' + pageErrors[0].slice(0, 300) : ''));
  check(consoleErrors.length === 0, '无意外 console error' + (consoleErrors.length ? '：' + consoleErrors.slice(0, 3).join(' | ') : ''));

  await context.close();
  await browser.close();
  server.close();

  console.log('\n========================================');
  console.log('E2E：' + (failures === 0 ? '全部通过' : failures + ' 项失败') + '；截图在 test/shots/');
  console.log('========================================');
  process.exit(failures ? 1 : 0);
})().catch(function (e) { console.error('E2E 脚本异常:', e); process.exit(2); });
