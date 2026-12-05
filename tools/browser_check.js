/*
 * Headless-browser end-to-end check for the validation page.
 *
 *   NODE_PATH=$(npm root -g) node tools/browser_check.js
 *
 * Serves the repo root over 127.0.0.1, drives the real page with Playwright
 * (cached Chromium), and cross-checks downloaded/exported JSON against the
 * Python oracle. Screenshots land in work/browser/.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (e) {
  ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));
}

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'work', 'browser');
fs.mkdirSync(OUT, { recursive: true });
const PORT = 8137;
const URL = `http://127.0.0.1:${PORT}/index.html`;
const CHROME = process.env.CHROME_BIN ||
  '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';

let failures = 0;
function check(cond, msg) {
  if (cond) { console.log('  ✓', msg); }
  else { failures++; console.error('  ✗ FAIL:', msg); }
}

function runPyRef(scenePath, outPath) {
  const { execFileSync } = require('child_process');
  execFileSync('python3', ['-I', path.join(ROOT, 'tools', 'reference.py'), scenePath, outPath], { stdio: 'inherit' });
  return JSON.parse(fs.readFileSync(outPath, 'utf8'));
}

(async function main() {
  // ---- static server ----
  const server = spawn('python3', ['-I', '-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', d => process.stdout.write('[http] ' + d));
  server.stderr.on('data', d => process.stderr.write('[http] ' + d));
  await new Promise(r => setTimeout(r, 900));

  const browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME) ? CHROME : undefined,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb']
  });
  const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => pageErrors.push(String(e && e.stack || e)));

  try {
    console.log('[1] open page with embedded sample');
    await page.goto(URL, { waitUntil: 'load', timeout: 30000 });
    await page.waitForFunction(
      () => window.LightReuseApp && window.LightReuseApp.getState().computeMs > 0,
      null, { timeout: 15000 }
    );
    const st0 = await page.evaluate(() => window.LightReuseApp.getState());
    check(st0.width === 4 && st0.height === 2 && st0.frameCount === 3 && st0.cumulativePixels === 24,
      `embedded sample state: ${JSON.stringify(st0)}`);
    check(st0.computeMs < 8000, `initial compute ${st0.computeMs.toFixed(1)}ms < 8000`);
    await page.screenshot({ path: path.join(OUT, '01-sample-frame0.png') });

    // Oracle for the shipped sample (embedded copy generated from the zip).
    const sampleScene = require(path.join(ROOT, 'app', 'sample-scene.js'));
    const sampleScenePath = path.join(OUT, 'sample-scene.json');
    fs.writeFileSync(sampleScenePath, JSON.stringify(sampleScene));
    const ref = runPyRef(sampleScenePath, path.join(OUT, 'sample-ref.json'));

    console.log('[2] exported frame 0 matches Python oracle');
    const exp0 = await page.evaluate(() => window.LightReuseApp.getFrameExport(0));
    check(exp0.frame === 0 && exp0.width === 4 && exp0.height === 2 && exp0.pixels.length === 8,
      'export envelope shape {frame,width,height,pixels}');
    check(JSON.stringify(exp0.pixels) === JSON.stringify(ref.frames[0].pixels),
      'frame0 export pixel records identical to oracle');

    console.log('[3] real mouse click on canvas cell (0,0)');
    const pt = await page.evaluate(() => {
      const c = document.getElementById('overlayCanvas');
      const r = c.getBoundingClientRect();
      return { x: r.left + r.width / 8, y: r.top + r.height / 4 }; // centre of top-left cell in 4x2
    });
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction(
      () => !document.getElementById('inspBody').hidden &&
            document.getElementById('inspBody').textContent.indexOf('10040') !== -1,
      null, { timeout: 5000 }
    );
    const inspText = await page.textContent('#inspBody');
    const headText = await page.textContent('#inspHead');
    check(headText.indexOf('(0, 0)') !== -1, `inspector head shows coordinate (0,0): ${headText.replace(/\s+/g,' ').slice(0, 80)}`);
    ['1792', '7552', '179', '251', '10040'].forEach(v =>
      check(inspText.indexOf(v) !== -1, `inspector contains expected value ${v}`));
    const rowCount = await page.locator('.slot-row').count();
    check(rowCount === 7, `exactly 7 slot trace rows (got ${rowCount})`);
    const cmpCount = await page.locator('.slot-cmp').count();
    check(cmpCount === 7, `all 7 slots show exact integer comparison blocks (got ${cmpCount})`);
    const candidateText = await page.locator('.slot-cmp').first().textContent();
    check(candidateText.indexOf('r·W′') !== -1 && candidateText.indexOf('w·2³²') !== -1,
      'comparison blocks show both exact integer sides');
    const checkBadges = await page.locator('.insp-check .badge').allTextContents();
    check(checkBadges.every(t => t.indexOf('一致 ✓') !== -1), `replay consistency badges: ${JSON.stringify(checkBadges)}`);
    const selBadge = await page.textContent('#selBadge');
    check(selBadge.indexOf('(0,0)') !== -1, `selection badge: ${selBadge}`);
    await page.screenshot({ path: path.join(OUT, '02-pixel0-inspector.png') });
    // Expand the inspector's internal scroll cap and capture the full trace.
    await page.evaluate(() => {
      const ins = document.querySelector('.inspector');
      ins.style.maxHeight = 'none';
      ins.style.position = 'static';
    });
    await page.locator('.inspector').screenshot({ path: path.join(OUT, '02b-pixel0-full-trace.png') });

    console.log('[4] frame buttons / slider / jump');
    await page.click('#nextFrameBtn');
    check((await page.textContent('#frameLabel')).trim() === '帧 1 / 2', 'next button -> 帧 1 / 2');
    await page.click('#prevFrameBtn');
    check((await page.textContent('#frameLabel')).trim() === '帧 0 / 2', 'prev button -> 帧 0 / 2');
    await page.evaluate(() => window.LightReuseApp.gotoFrame(2));
    check((await page.textContent('#frameLabel')).trim() === '帧 2 / 2', 'gotoFrame(2) -> last frame label');
    const exp2 = await page.evaluate(() => window.LightReuseApp.getFrameExport(2));
    check(JSON.stringify(exp2.pixels) === JSON.stringify(ref.frames[2].pixels),
      'frame2 export pixel records identical to oracle');
    await page.evaluate(() => window.LightReuseApp.gotoFrame(0));

    console.log('[5] export button triggers download with correct JSON');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 8000 }),
      page.click('#exportBtn')
    ]);
    const dlPath = path.join(OUT, 'download-frame0.json');
    await download.saveAs(dlPath);
    const dlJson = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
    check(JSON.stringify(dlJson) === JSON.stringify(exp0), 'downloaded file equals getFrameExport(0)');
    check(download.suggestedFilename().indexOf('sample-frame-0.json') !== -1,
      `download filename ${download.suggestedFilename()}`);

    console.log('[6] view modes switch without errors');
    for (const v of ['surface', 'tlight', 'slight', 'bright']) {
      await page.selectOption('#viewMode', v);
      await page.waitForTimeout(60);
    }
    const baseNonBlank = await page.evaluate(() => {
      const c = document.getElementById('baseCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let nz = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 30) nz++;
      return nz;
    });
    check(baseNonBlank > 0, `canvas has rendered pixels in bright view (non-black cells=${baseNonBlank})`);

    console.log('[7] upload a generated 32x16x6 scene via file input');
    const edge6 = path.join(ROOT, 'work', 'cases', 'edge-6.json');
    check(fs.existsSync(edge6), 'edge-6 case exists from verify run');
    await page.setInputFiles('#fileInput', edge6);
    await page.waitForFunction(() => window.LightReuseApp.getState().width === 32, null, { timeout: 10000 });
    const stUp = await page.evaluate(() => window.LightReuseApp.getState());
    check(stUp.height === 16 && stUp.frameCount === 6 && stUp.cumulativePixels === 3072,
      `uploaded scene state ${JSON.stringify(stUp)}`);
    await page.evaluate(() => window.LightReuseApp.selectPixel(100));
    await page.waitForFunction(() => !document.getElementById('inspBody').hidden, null, { timeout: 5000 });
    check((await page.locator('.slot-row').count()) === 7, 'inspector works for uploaded scene pixel');

    console.log('[8] restore sample and change seed; compare with oracle seed=42');
    await page.click('#loadSampleBtn');
    await page.waitForFunction(() => window.LightReuseApp.getState().seed === 1729 &&
      window.LightReuseApp.getState().computeMs > 0, null, { timeout: 10000 });
    const seed42Scene = JSON.parse(JSON.stringify(sampleScene));
    seed42Scene.seed = 42;
    const seed42Path = path.join(OUT, 'scene-seed42.json');
    fs.writeFileSync(seed42Path, JSON.stringify(seed42Scene));
    const ref42 = runPyRef(seed42Path, path.join(OUT, 'sample-seed42-ref.json'));
    await page.evaluate(async () => { await window.LightReuseApp.setSeed(42); });
    const st42 = await page.evaluate(() => window.LightReuseApp.getState());
    check(st42.seed === 42, `seed changed to 42 (state seed=${st42.seed})`);
    const exp42f1 = await page.evaluate(() => window.LightReuseApp.getFrameExport(1));
    check(JSON.stringify(exp42f1.pixels) === JSON.stringify(ref42.frames[1].pixels),
      'seed=42 frame1 export matches oracle (RNG continuity across frames)');

    console.log('[9] max-scale stress scene inside the browser (240000 cumulative px)');
    const stress = await page.evaluate(async () => {
      const t0 = performance.now();
      window.LightReuseApp.loadStressScene();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          const s = window.LightReuseApp.getState();
          const stats = document.getElementById('computeStats').textContent;
          if (s.cumulativePixels === 240000 && s.computeMs > 0 && stats.indexOf('ms') !== -1) {
            clearInterval(iv); resolve();
          }
        }, 50);
        setTimeout(() => { clearInterval(iv); resolve(); }, 20000);
      });
      const wall = performance.now() - t0;
      return { state: window.LightReuseApp.getState(), wall };
    });
    check(stress.state.cumulativePixels === 240000, 'stress scene loaded: 240000 cumulative pixels');
    check(stress.state.computeMs < 8000, `browser engine compute ${stress.state.computeMs.toFixed(0)}ms < 8000ms`);
    check(stress.wall < 12000, `recompute wall-to-ready ${stress.wall.toFixed(0)}ms`);
    await page.evaluate(() => window.LightReuseApp.gotoFrame(3));
    await page.waitForTimeout(200);
    const lastFramePainted = await page.evaluate(() => {
      const c = document.getElementById('baseCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let nz = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 30) nz++;
      return { w: c.width, h: c.height, nz };
    });
    check(lastFramePainted.w === 300 && lastFramePainted.h === 200 && lastFramePainted.nz > 20000,
      `last frame (300x200) painted, non-black cells=${lastFramePainted.nz}`);
    await page.screenshot({ path: path.join(OUT, '03-stress-last-frame.png') });

    console.log('[10] self-check button (200 pixel replay audit)');
    await page.click('#selfCheckBtn');
    await page.waitForFunction(
      () => document.getElementById('exportStatus').textContent.indexOf('自检通过') !== -1 ||
            document.getElementById('exportStatus').textContent.indexOf('自检发现') !== -1,
      null, { timeout: 15000 }
    );
    const sc = await page.textContent('#exportStatus');
    check(sc.indexOf('自检通过') !== -1, `in-page replay self-check: ${sc}`);

    console.log('[11] mobile layout at 390px width');
    {
      const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
      const mp = await mctx.newPage();
      const mErrors = [];
      mp.on('pageerror', e => mErrors.push(String(e && e.stack || e)));
      await mp.goto(URL, { waitUntil: 'load', timeout: 30000 });
      await mp.waitForFunction(
        () => window.LightReuseApp && window.LightReuseApp.getState().computeMs > 0,
        null, { timeout: 15000 }
      );
      await mp.evaluate(() => window.LightReuseApp.selectPixel(0));
      await mp.waitForFunction(() => !document.getElementById('inspBody').hidden, null, { timeout: 5000 });
      const overflow = await mp.evaluate(() => ({
        sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth
      }));
      check(overflow.sw <= overflow.cw + 2,
        `mobile no horizontal overflow (scrollWidth=${overflow.sw}, clientWidth=${overflow.cw})`);
      await mp.screenshot({ path: path.join(OUT, '04-mobile.png'), fullPage: true });
      check(mErrors.length === 0, `mobile page no errors: ${mErrors.join(' | ')}`);
      await mctx.close();
    }

    console.log('\n[console] page errors:', pageErrors.length, 'console errors:', consoleErrors.length);
    pageErrors.forEach(e => console.error('  PAGEERROR:', e));
    consoleErrors.forEach(t => console.error('  CONSOLE:', t.slice(0, 300)));
    // Network resource failures (e.g. a missing favicon) are not JS defects.
    const realConsoleErrors = consoleErrors.filter(t => !/Failed to load resource/i.test(t));
    check(pageErrors.length === 0, 'no uncaught page errors');
    check(realConsoleErrors.length === 0, 'no JS console errors');
  } catch (e) {
    failures++;
    console.error('BROWSER CHECK FATAL:', e);
    try { await page.screenshot({ path: path.join(OUT, 'fatal.png'), fullPage: true }); } catch (_) {}
  } finally {
    await browser.close();
    server.kill();
  }

  console.log(`\n${failures === 0 ? 'BROWSER CHECKS PASSED' : failures + ' BROWSER CHECK FAILURES'}`);
  process.exit(failures === 0 ? 0 : 1);
})();
