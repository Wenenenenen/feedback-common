#!/usr/bin/env node
'use strict';
/*
 * test/e2e.js — Playwright + Chromium 全流程端到端验证。
 * 自动起随机端口静态服务；覆盖：自动载入样片、点像素读轨迹、
 * 画布像素灰阶契约、UI 改 axis/z 后与 Python 预言机对拍、
 * 导出 JSON、256×192 演示与换序、文件导入（含非法校验）、
 * 主题切换、390px 无横向溢出、控制台无错误。
 *
 * 运行: NODE_PATH=$(npm root -g) node test/e2e.js
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(__dirname, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

let failures = 0;
function check(cond, msg, extra) {
  if (cond) { console.log('  ✓ ' + msg); }
  else { failures++; console.log('  ✗ FAIL: ' + msg + (extra ? '  -> ' + extra : '')); }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found: ' + rel); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

function oraclePixel(modelObj, x, y) {
  const f = path.join(TMP, `e2e-oracle-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`);
  fs.writeFileSync(f, JSON.stringify(modelObj));
  const r = spawnSync('python3', ['-I', path.join(ROOT, 'tools', 'oracle.py'), f, '--pixel', `${x},${y}`], {
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error('oracle 失败: ' + r.stderr);
  return JSON.parse(r.stdout);
}

async function clickPixel(page, col, row, W, H) {
  const b = await page.locator('#cv-main').boundingBox();
  await page.mouse.click(b.x + ((col + 0.5) / W) * b.width, b.y + ((row + 0.5) / H) * b.height);
  await page.waitForTimeout(120);
}

server.listen(0, '127.0.0.1', async () => {
  const PORT = server.address().port;
  const URL = `http://127.0.0.1:${PORT}/index.html`;
  const consoleErrors = [];
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const t = msg.text();
        if (!/favicon|Failed to load resource.*404/.test(t)) consoleErrors.push(t);
      }
    });
    page.on('pageerror', (err) => consoleErrors.push('PAGEERROR: ' + err.message));

    console.log('== 启动与自动载入样片 ==');
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__POLARIZED_FILM__ &&
      window.__POLARIZED_FILM__.getState().model &&
      document.getElementById('dataset-name').textContent.includes('polarized-film.json'), null, { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('stage-loading').hidden);

    check(await page.textContent('#canvas-size') === '12×8', '画布徽章 12×8（实际 ' + await page.textContent('#canvas-size') + '）');
    check((await page.textContent('#film-count')).includes('2 片'), '片数徽章 2 片');
    check((await page.textContent('#source-count')).includes('1 光源'), '光源徽章 1 光源');

    const sampleTrace = await page.evaluate(() => window.__POLARIZED_FILM__.tracePixel(5, 3));
    check(Math.abs(sampleTrace.finalIntensity - 0.7165063509461097) < 1e-12,
      '浏览器内 (5,3) 最终 I=0.7165063509…', String(sampleTrace.finalIntensity));
    check(JSON.stringify(sampleTrace.hitIds) === '[5,2]', '命中顺序 [5,2]');

    await page.screenshot({ path: path.join(TMP, 'shot-01-sample.png') });

    console.log('== 点像素核查与画布灰阶契约 ==');
    await clickPixel(page, 5, 3, 12, 8);
    const label = await page.textContent('#pixel-label');
    check(/\(5,\s*3\)/.test(label), '像素标签显示 (5,3)：' + label.trim());

    const domFinal = await page.getAttribute('#inspector-body .pi-final-value', 'data-v');
    check(Math.abs(Number(domFinal) - 0.7165063509461097) < 1e-9, '核查面板最终值 data-v 精确', domFinal);
    const chainText = await page.textContent('#inspector-body .pi-chain');
    check(chainText.includes('#5') && chainText.indexOf('#5') < chainText.indexOf('#2'), '传播链顺序 #5 → #2');
    const lastRowI = await page.getAttribute('#inspector-body .trace-table tbody tr.final-row td.I-cell', 'data-v');
    check(Math.abs(Number(lastRowI) - sampleTrace.beams[0].stages[2].I) < 1e-15, '轨迹末行 I 与 API 一致', lastRowI);
    check(await page.locator('.film-card[data-film-id="5"].pixel-hit').count() === 1, '片 #5 卡片高亮（命中该像素）');
    check(await page.locator('.film-card[data-film-id="2"].pixel-hit').count() === 1, '片 #2 卡片高亮');

    const px = await page.evaluate(() => {
      const cv = document.getElementById('cv-main');
      const d = (x, y) => [...cv.getContext('2d').getImageData(x, y, 1, 1).data];
      return { center: d(5, 3), outside: d(0, 0) };
    });
    check(JSON.stringify(px.center) === '[255,255,255,255]', '画布 (5,3) 映射为白 [255,255,255,255]（auto 标尺 max=0.7165）', JSON.stringify(px.center));
    check(JSON.stringify(px.outside) === '[178,178,178,255]', '画布 (0,0) 灰阶 178（0.5/0.7165×255）', JSON.stringify(px.outside));

    console.log('== 标尺模式切换 ==');
    check(await page.locator('#scale-fixed-wrap').isHidden(), '自动标尺下「固定上限」控件隐藏');
    await page.selectOption('#scale-mode', 'fixed');
    await page.waitForTimeout(120);
    check(await page.locator('#scale-fixed-wrap').isVisible(), '切到固定上限后控件显示');
    await page.fill('#scale-max', '0.5');
    await page.waitForTimeout(200);
    const pxFixed = await page.evaluate(() => {
      const cv = document.getElementById('cv-main');
      return [...cv.getContext('2d').getImageData(5, 3, 1, 1).data];
    });
    check(JSON.stringify(pxFixed) === '[255,255,255,255]', '固定上限 0.5 时 I=0.7165 超界 clamp 为白', JSON.stringify(pxFixed));
    await page.selectOption('#scale-mode', 'auto');
    await page.waitForTimeout(200);

    console.log('== UI 改 axis=60（片#5）并与 Python 预言机对拍 ==');
    await page.fill('#axis-num-5', '60');
    await page.waitForFunction(() => {
      const f = window.__POLARIZED_FILM__.getState().model.films.find((x) => x.id === 5);
      return f && f.axis === 60;
    }, null, { timeout: 5000 });
    await page.waitForTimeout(250);
    const edited1 = await page.evaluate(() => window.__POLARIZED_FILM__.getState().model);
    const pageTrace1 = await page.evaluate(() => window.__POLARIZED_FILM__.tracePixel(5, 3));
    const ora1 = oraclePixel(edited1, 5, 3);
    let numOk = Math.abs(pageTrace1.finalIntensity - ora1.finalIntensity) < 1e-9;
    for (let b = 0; b < pageTrace1.beams.length; b++) {
      for (let k = 0; k < pageTrace1.beams[b].stages.length; k++) {
        const a = pageTrace1.beams[b].stages[k];
        const o = ora1.beams[b].stages[k];
        numOk = numOk && Math.abs(a.ex[0] - o.ex[0]) < 1e-9 && Math.abs(a.ex[1] - o.ex[1]) < 1e-9 &&
          Math.abs(a.ey[0] - o.ey[0]) < 1e-9 && Math.abs(a.ey[1] - o.ey[1]) < 1e-9 &&
          Math.abs(a.I - o.I) < 1e-9;
      }
    }
    check(numOk, '浏览器编辑后轨迹与 Python oracle 逐分量一致 (<1e-9)',
      `page I=${pageTrace1.finalIntensity} py I=${ora1.finalIntensity}`);
    const domAfterAxis = await page.getAttribute('#inspector-body .pi-final-value', 'data-v');
    check(Math.abs(Number(domAfterAxis) - pageTrace1.finalIntensity) < 1e-15, '面板随 axis 编辑刷新', domAfterAxis);
    const sliderVal = await page.inputValue('.film-card[data-film-id="5"] [data-axis-range]');
    check(sliderVal === '60', '滑块同步到 60（实际 ' + sliderVal + '）');

    console.log('== UI 改 z：片#2 z=0，顺序变为 #2 → #5 ==');
    await page.fill('#z-num-2', '0');
    await page.waitForFunction(() => {
      const f = window.__POLARIZED_FILM__.getState().model.films.find((x) => x.id === 2);
      return f && f.z === 0;
    }, null, { timeout: 5000 });
    await page.waitForTimeout(250);
    const orderAfterZ = await page.evaluate(() => window.__POLARIZED_FILM__.tracePixel(5, 3).hitIds);
    check(JSON.stringify(orderAfterZ) === '[2,5]', 'z 重排后命中顺序 [2,5]', JSON.stringify(orderAfterZ));
    const chain2 = await page.textContent('#inspector-body .pi-chain');
    check(chain2.indexOf('#2') < chain2.indexOf('#5'), '面板传播链同步为 #2 → #5');
    const edited2 = await page.evaluate(() => window.__POLARIZED_FILM__.getState().model);
    const pageTrace2 = await page.evaluate(() => window.__POLARIZED_FILM__.tracePixel(5, 3));
    const ora2 = oraclePixel(edited2, 5, 3);
    check(Math.abs(pageTrace2.finalIntensity - ora2.finalIntensity) < 1e-9,
      'z 编辑后与 Python oracle 一致（I≈0.5：偏振片在前，波片不耗损）',
      `page=${pageTrace2.finalIntensity} py=${ora2.finalIntensity}`);
    check(Math.abs(pageTrace2.finalIntensity - 0.5) < 1e-9, '该顺序下最终 I=0.5', String(pageTrace2.finalIntensity));

    console.log('== 导出 JSON ==');
    const gridDl = page.waitForEvent('download');
    await page.click('#btn-export-grid');
    const gridDownload = await gridDl;
    const gridPath = await gridDownload.path();
    const gridJson = JSON.parse(fs.readFileSync(gridPath, 'utf8'));
    check(Array.isArray(gridJson.finalIntensity) && gridJson.finalIntensity.length === 96, '网格导出含 96 个强度');
    const apiGrid = await page.evaluate(() => window.__POLARIZED_FILM__.getState().grid);
    check(JSON.stringify(gridJson.finalIntensity) === JSON.stringify(apiGrid), '导出网格与当前状态一致');

    const cfgDl = page.waitForEvent('download');
    await page.click('#btn-export-config');
    const cfgDownload = await cfgDl;
    const cfgPath = await cfgDownload.path();
    const cfgJson = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    check(cfgJson.films.find((f) => f.id === 5).axis === 60, '配置导出保留 axis=60');
    check(cfgJson.films.find((f) => f.id === 2).z === 0, '配置导出保留 z=0');

    console.log('== 重新载入样片 + 256×192 演示换序 ==');
    await page.click('#btn-load-sample');
    await page.waitForFunction(() => {
      const m = window.__POLARIZED_FILM__.getState().model;
      const f5 = m && m.films.find((x) => x.id === 5);
      return document.getElementById('dataset-name').textContent.includes('polarized-film.json') && f5 && f5.axis === 30 &&
        m.films.find((x) => x.id === 2).z === 2;
    }, null, { timeout: 8000 });

    await page.click('#btn-demo');
    await page.waitForFunction(() => document.getElementById('dataset-name').textContent.includes('demo-256x192'), null, { timeout: 8000 });
    check(await page.textContent('#canvas-size') === '256×192', '演示画布 256×192');
    check((await page.textContent('#film-count')).includes('12 片'), '演示 12 片（上限）');
    check(await page.locator('#btn-swap').isVisible(), '换序按钮可见');

    const beforeSwap = await page.evaluate(() => window.__POLARIZED_FILM__.tracePixel(128, 96).finalIntensity);
    check(Math.abs(beforeSwap - 0.339303) < 1e-5, '演示中心换序前暗 I≈0.3393', String(beforeSwap));
    await page.click('#btn-swap');
    await page.waitForFunction(() => {
      const m = window.__POLARIZED_FILM__.getState().model;
      const a = m.films.find((f) => f.role === 'swap-a');
      return a && a.z === 5;
    }, null, { timeout: 5000 });
    await page.waitForTimeout(300);
    const afterSwap = await page.evaluate(() => window.__POLARIZED_FILM__.tracePixel(128, 96).finalIntensity);
    check(Math.abs(afterSwap - 0.831707) < 1e-5, '点击换序后中心变亮 I≈0.8317', String(afterSwap));

    await clickPixel(page, 128, 96, 256, 192);
    const demoLabel = await page.textContent('#pixel-label');
    check(/\(128,\s*96\)/.test(demoLabel), '演示像素标签 (128,96)：' + demoLabel.trim());
    const demoDom = await page.getAttribute('#inspector-body .pi-final-value', 'data-v');
    check(Math.abs(Number(demoDom) - afterSwap) < 1e-12, '演示面板数值与 API 一致', demoDom);
    await page.screenshot({ path: path.join(TMP, 'shot-02-demo-swapped.png') });

    await page.locator('#cv-main').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(100);
    const kbLabel = await page.textContent('#pixel-label');
    check(/\(129,\s*96\)/.test(kbLabel), '方向键右移选择到 (129,96)：' + kbLabel.trim());

    console.log('== 文件导入（多光源小模型）==');
    const importCase = {
      format: '框为左上原点的[x0,y0,x1,y1]，像素取中心。复数用[实部,虚部]。',
      canvas: [6, 4],
      sources: [
        { id: 1, box: [0, 0, 6, 4], ex: [1, 0], ey: [0, 0] },
        { id: 2, box: [0, 0, 3, 4], ex: [0, 0], ey: [0.7, 0.7] },
      ],
      films: [
        { id: 1, z: 1, box: [0, 0, 6, 4], axis: 45, a: [1, 0], b: [0, 0] },
        { id: 2, z: 2, box: [1, 1, 5, 3], axis: 30, a: [1, 0], b: [0, 1] },
      ],
    };
    function C_DEFAULT() {
      return '框为左上原点的[x0,y0,x1,y1]，像素取中心。复数用[实部,虚部]。';
    }
    const importFile = path.join(TMP, 'e2e-import-case.json');
    fs.writeFileSync(importFile, JSON.stringify(importCase));
    const chooserPromise = page.waitForEvent('filechooser');
    await page.click('#btn-import');
    const chooser = await chooserPromise;
    await chooser.setFiles(importFile);
    await page.waitForFunction(() => document.getElementById('dataset-name').textContent.includes('e2e-import-case.json'), null, { timeout: 8000 });
    check((await page.textContent('#canvas-size')) === '6×4', '导入后画布 6×4');
    const beamCount = await page.locator('#inspector-body .beam-block[data-source]').count();
    check(beamCount >= 1, '导入后核查面板有光束块（点击默认中心后），实际 ' + beamCount);
    // 点 (1,1)：两个光源都覆盖（光源2框 [0,3)x[0,4)，x=1 中心1.5）
    await clickPixel(page, 1, 1, 6, 4);
    const beamsAt = await page.evaluate(() => {
      const t = window.__POLARIZED_FILM__.getSelectedTrace();
      return t.beams.map((b) => b.sourceId);
    });
    check(JSON.stringify(beamsAt) === '[1,2]', '(1,1) 同时命中两个光源：' + JSON.stringify(beamsAt));
    const impModel = await page.evaluate(() => window.__POLARIZED_FILM__.getState().model);
    const impTrace = await page.evaluate(() => window.__POLARIZED_FILM__.getSelectedTrace());
    const oraImp = oraclePixel(impModel, 1, 1);
    check(Math.abs(impTrace.finalIntensity - oraImp.finalIntensity) < 1e-9,
      '导入多光源模型与 oracle 一致', `page=${impTrace.finalIntensity} py=${oraImp.finalIntensity}`);
    const bannerVisible = await page.locator('#banner').isVisible();
    const bannerKind = await page.getAttribute('#banner', 'class');
    check(!bannerVisible || !/error/.test(bannerKind), '合法导入无错误横幅', bannerKind);
    await page.screenshot({ path: path.join(TMP, 'shot-03-import.png') });

    console.log('== 非法导入（13 片）保留当前数据 ==');
    const badCase = JSON.parse(JSON.stringify(importCase));
    badCase.films = Array.from({ length: 13 }, (_, i) => ({
      id: i + 1, z: i, box: [0, 0, 6, 4], axis: 0, a: [1, 0], b: [0, 0],
    }));
    const badFile = path.join(TMP, 'e2e-bad-13films.json');
    fs.writeFileSync(badFile, JSON.stringify(badCase));
    const chooser2 = page.waitForEvent('filechooser');
    await page.click('#btn-import');
    (await chooser2).setFiles(badFile);
    await page.waitForFunction(() => {
      const b = document.getElementById('banner');
      return !b.hidden && /error/.test(b.className) && b.textContent.includes('13');
    }, null, { timeout: 8000 });
    check(true, '校验失败显示错误横幅并指出上限');
    check((await page.textContent('#dataset-name')).includes('e2e-import-case.json'), '失败后保留上一份合法数据');

    console.log('== 主题切换 ==');
    const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme || 'system');
    await page.click('#btn-theme');
    await page.waitForTimeout(150);
    const themeAfter = await page.evaluate(() => document.documentElement.dataset.theme);
    check(themeAfter !== themeBefore && (themeAfter === 'dark' || themeAfter === 'light'),
      `主题切换 ${themeBefore} -> ${themeAfter}`);

    console.log('== 390px 窄屏无横向溢出 ==');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(350);
    const overflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    check(overflow.scrollW <= overflow.innerW + 1, '390px 无横向滚动（scrollWidth=' + overflow.scrollW + '）', JSON.stringify(overflow));
    await page.screenshot({ path: path.join(TMP, 'shot-04-mobile.png') });

    console.log('== 控制台错误 ==');
    check(consoleErrors.length === 0, '浏览器控制台无未捕获错误', consoleErrors.slice(0, 5).join(' | '));

    await context.close();
  } catch (e) {
    failures++;
    console.log('  ✗ E2E 异常: ' + (e && e.stack ? e.stack : e));
  } finally {
    if (browser) await browser.close();
    server.close();
  }

  console.log(`\nE2E 结果: ${failures === 0 ? '全部通过 ✅' : failures + ' 项失败 ❌'}`);
  process.exitCode = failures === 0 ? 0 : 1;
});
