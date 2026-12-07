'use strict';
/* 浏览器端 QA：起服务后运行 `node tools/browser_qa.cjs`。
 * 覆盖：自动载入样例 -> ready 钩子 -> 状态/系数 -> 画布非空 -> 悬停读数 ->
 * 试听 blob -> 导出与 Python 黄金 WAV 逐字节一致 -> UI 加重叠标定（并集去重）
 * -> H=3 重处理 -> 上传奇异段 ZIP（标记+原样导出）-> 多段间隙透传 -> 主题截图。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let chromium;
try {
  ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));
} catch (e) {
  ({ chromium } = require('playwright'));
}

const ROOT = path.join(__dirname, '..');
const QA = path.join(ROOT, 'work', 'analysis');
const SHOTS = path.join(QA, 'qa-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const BASE = process.env.QA_BASE || 'http://127.0.0.1:30911/';
const EXE = path.join(process.env.HOME, '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome');

async function saveDownload(page, clickFn, outPath) {
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 20000 }),
    clickFn(),
  ]);
  await dl.saveAs(outPath);
  return fs.readFileSync(outPath);
}

async function run() {
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(EXE) ? EXE : undefined });
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(e.message));

  try {
    console.log('== 1. 打开页面并等待自动载入样例 ==');
    await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForFunction(() => document.body.dataset.caseReady === '1', { timeout: 20000 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(SHOTS, '01-sample.png'), fullPage: true });

    const st0 = await page.evaluate(() => window.__hum.getState());
    console.log('state:', JSON.stringify({
      ready: st0.ready, source: st0.sourceName, n: st0.n, h: st0.harmonics,
      seg: st0.segments.map((s) => ({ i: s.index, st: s.status, rank: s.rank, cols: s.columns, beta: s.beta, ties: s.tieFrames, cal: s.calibration })),
    }, null, 1));
    assert.equal(st0.ready, true);
    assert.equal(st0.n, 8000);
    assert.equal(st0.harmonics, 2);
    assert.equal(st0.segments[0].status, 'ok');
    assert.equal(st0.segments[0].rank, 5);
    assert.equal(st0.segments[0].tieFrames, 4);
    assert.deepEqual(st0.segments[0].beta.map((x) => Math.round(x * 1e6) / 1e6), [500, 2, 0, 0, 1]);

    const dom0 = await page.evaluate(() => ({
      segCards: document.querySelectorAll('#segmentList .seg-card').length,
      okBadge: !!document.querySelector('.seg-badge.ok'),
      singularBadge: !!document.querySelector('.seg-badge.singular'),
      coefText: document.querySelector('#segmentList .coef-table')?.textContent || '',
      exportDisabled: document.getElementById('exportBtn').disabled,
      resDisabled: document.getElementById('listenResidual').disabled,
      segCount: document.getElementById('segCount').textContent,
    }));
    console.log('dom:', dom0);
    assert.equal(dom0.segCards, 1);
    assert.equal(dom0.okBadge, true);
    assert.equal(dom0.singularBadge, false);
    assert.ok(dom0.coefText.includes('h1') && dom0.coefText.includes('h2'));
    assert.equal(dom0.exportDisabled, false);
    assert.equal(dom0.resDisabled, false);

    console.log('== 2. 画布确实绘制了内容 ==');
    const paint = await page.evaluate(() => {
      const out = {};
      for (const id of ['waveOriginal', 'waveResidual']) {
        const c = document.getElementById(id);
        const ctx = c.getContext('2d');
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let painted = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) painted++;
        out[id] = { w: c.width, h: c.height, painted };
      }
      return out;
    });
    console.log('paint:', paint);
    assert.ok(paint.waveOriginal.painted > 3000, 'original canvas empty');
    assert.ok(paint.waveResidual.painted > 3000, 'residual canvas empty');

    console.log('== 3. 悬停读数联动 ==');
    await page.locator('#waveOriginal').scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    const box = await page.locator('#waveOriginal').boundingBox();
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.5, { steps: 5 });
    await page.waitForTimeout(200);
    const hover = await page.textContent('#hoverReadout');
    console.log('hover:', hover);
    assert.ok(hover.includes('帧') && hover.includes('w='), hover);
    // 悬停后十字线应已绘制（画布上出现非背景的十字像素难以稳定断言，至少读数联动即可）
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 5 });
    await page.waitForTimeout(150);
    const hover2 = await page.textContent('#hoverReadout');
    console.log('hover2:', hover2);
    assert.notEqual(hover2, hover);

    console.log('== 4. 试听残差（blob 音频） ==');
    await page.click('#listenResidual');
    await page.waitForTimeout(400);
    const audio = await page.evaluate(() => {
      const a = document.getElementById('compareAudio');
      return { src: a.src, duration: a.duration, paused: a.paused, readyState: a.readyState };
    });
    console.log('audio:', audio);
    assert.ok(audio.src.startsWith('blob:'), audio.src);
    assert.ok(Math.abs(audio.duration - 1) < 0.05, 'duration ~1s got ' + audio.duration);

    console.log('== 5. 导出 WAV 与 Python 黄金文件逐字节一致 ==');
    const dl1 = await saveDownload(page, () => page.click('#exportBtn'), path.join(QA, 'qa-export-sample.wav'));
    const golden = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sample-expected.wav'));
    assert.ok(dl1.equals(golden), 'export differs from golden');
    console.log('export bytes:', dl1.length, 'golden:', golden.length, 'MATCH');

    console.log('== 6. UI 添加与已有区间重叠的标定 [200,1200] -> 并集仍 [100,1300] ==');
    await page.fill('#calStart-0', '200');
    await page.fill('#calEnd-0', '1200');
    await page.click('#calAddForm-0 button[type="submit"]');
    await page.waitForFunction(() => {
      const s = window.__hum.getState().segments[0];
      return s.calibration.length === 1 && s.calibration[0][0] === 100 && s.calibration[0][1] === 1300;
    }, { timeout: 5000 });
    const chipsAfterAdd = await page.$$eval('#calChips-0 .cal-chip', (els) => els.length);
    console.log('chips after add:', chipsAfterAdd);
    assert.equal(chipsAfterAdd, 2); // 原始两个区间都显示；并集报告已合并
    const dl2 = await saveDownload(page, () => page.click('#exportBtn'), path.join(QA, 'qa-export-overlap.wav'));
    assert.ok(dl2.equals(golden), 'overlap-union export differs from golden');
    await page.click('button[data-action="reset-cal"][data-seg="0"]');
    await page.waitForTimeout(300);

    console.log('== 7. 切换 H=3 重处理（样例真实谐波只有 h1/h2，结果应仍与黄金一致） ==');
    await page.selectOption('#harmonicsSelect', '3');
    await page.waitForFunction(() => window.__hum.getState().harmonics === 3, { timeout: 5000 });
    const stH3 = await page.evaluate(() => window.__hum.getState().segments[0].beta);
    console.log('H=3 beta:', stH3);
    assert.ok(Math.abs(stH3[5]) < 1e-9 && Math.abs(stH3[6]) < 1e-9, 'h3 coeffs should be ~0');
    const dl3 = await saveDownload(page, () => page.click('#exportBtn'), path.join(QA, 'qa-export-h3.wav'));
    assert.ok(dl3.equals(golden), 'H=3 export differs from golden');
    await page.selectOption('#harmonicsSelect', '2');
    await page.waitForFunction(() => window.__hum.getState().harmonics === 2, { timeout: 5000 });

    console.log('== 8. 上传奇异段 ZIP：标记无解 + 导出 PCM 与原录音一致 ==');
    await page.setInputFiles('#fileInput', path.join(QA, 'qa-cases', 'case-singular.zip'));
    await page.waitForFunction(() => {
      const s = window.__hum.getState();
      return s.sourceName.includes('case-singular') && s.segments[0] && s.segments[0].status === 'singular';
    }, { timeout: 15000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, '02-singular.png'), fullPage: true });
    const singDom = await page.evaluate(() => ({
      cardBad: document.querySelector('.seg-card.is-singular .seg-badge')?.textContent.trim(),
      warn: document.querySelector('.seg-card.is-singular .seg-warn')?.textContent.replace(/\s+/g, ' ').slice(0, 120),
    }));
    console.log('singular dom:', singDom);
    assert.ok(singDom.cardBad.includes('无唯一解') && singDom.cardBad.includes('原样保留'), singDom.cardBad);
    const dlSing = await saveDownload(page, () => page.click('#exportBtn'), path.join(QA, 'qa-export-singular.wav'));
    const singWav = fs.readFileSync(path.join(QA, 'qa-cases', 'singular.wav'));
    assert.ok(dlSing.subarray(44).equals(singWav.subarray(44)), 'singular segment must export original PCM');
    const singOut = await page.evaluate(() => {
      const o = window.__hum.getOutput();
      return Array.from(o).every((v) => v === 1012);
    });
    assert.equal(singOut, true);

    console.log('== 9. 上传多段 ZIP：两段 ok、间隙帧透传、段内扣净 ==');
    await page.setInputFiles('#fileInput', path.join(QA, 'qa-cases', 'case-multiseg.zip'));
    await page.waitForFunction(() => {
      const s = window.__hum.getState();
      return s.sourceName.includes('case-multiseg') && s.segments.length === 2 &&
        s.segments.every((x) => x.status === 'ok');
    }, { timeout: 15000 });
    const gapCheck = await page.evaluate(() => {
      const out = window.__hum.getOutput();
      const orig = window.__hum.getOriginal();
      const eq = (a, b, lo, hi) => { for (let i = lo; i < hi; i++) if (a[i] !== b[i]) return false; return true; };
      const val = (arr, k) => arr[k];
      let aClean = true, bClean = true;
      for (let k = 0; k < 400; k++) if (out[k] !== 123) aClean = false;
      for (let k = 600; k < 1200; k++) if (out[k] !== 123) bClean = false;
      return {
        gap1: eq(out, orig, 400, 600),
        gap2: eq(out, orig, 1200, 1600),
        aClean, bClean,
        f0out: val(out, 0), f400orig: val(orig, 400), f1599out: val(out, 1599),
      };
    });
    console.log('multiseg check:', gapCheck);
    assert.equal(gapCheck.gap1, true);
    assert.equal(gapCheck.gap2, true);
    assert.equal(gapCheck.aClean, true);
    assert.equal(gapCheck.bClean, true);
    await page.screenshot({ path: path.join(SHOTS, '03-multiseg.png'), fullPage: true });

    console.log('== 10. 主题切换截图 + 重新点击内置样例按钮 ==');
    await page.click('#themeToggle');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', { timeout: 5000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOTS, '04-dark.png'), fullPage: true });
    await page.click('#themeToggle');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', { timeout: 5000 });
    await page.click('#loadSampleBtn');
    await page.waitForFunction(() => {
      const s = window.__hum.getState();
      return s.sourceName && s.sourceName.includes('hum-phase-cases') && s.segments[0].status === 'ok';
    }, { timeout: 20000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOTS, '05-back-to-sample.png'), fullPage: true });

    console.log('== 11. 控制台错误检查 ==');
    console.log('console errors:', consoleErrors);
    console.log('page errors:', pageErrors);
    const realErrors = [...consoleErrors, ...pageErrors].filter((m) => !/favicon|Failed to load resource.*favicon/i.test(m));
    assert.equal(realErrors.length, 0, 'unexpected console/page errors: ' + realErrors.join(' | '));

    console.log('\nBROWSER QA ALL PASSED');
  } catch (e) {
    console.error('BROWSER QA FAILED:', e && e.stack || e);
    try { await page.screenshot({ path: path.join(SHOTS, 'FAIL.png'), fullPage: true }); } catch (_) {}
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

run();
