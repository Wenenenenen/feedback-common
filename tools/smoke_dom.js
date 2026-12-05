#!/usr/bin/env node
/* Headless DOM smoke + interaction + screenshot check for index.html.
 * Serves the repo over http://127.0.0.1:8937 (start:
 *   python3 -m http.server 8937 --bind 127.0.0.1 --directory <repo> )
 * Run: node tools/smoke_dom.js
 */
'use strict';
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const SHOT = '/tmp/dc-shots';
const URL = 'http://127.0.0.1:8937/index.html';
fs.mkdirSync(SHOT, { recursive: true });

function loadPlaywright() {
  try { return require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'); }
  catch (e) { return require('playwright'); }
}
const { chromium } = loadPlaywright();

async function launchBrowser() {
  try { return await chromium.launch({ headless: true }); }
  catch (e) {
    const roots = ['/home/wendy/.cache/ms-playwright', '/root/.cache/ms-playwright'];
    const candidates = [];
    roots.forEach((r) => {
      if (!fs.existsSync(r)) return;
      fs.readdirSync(r).filter((d) => /^chromium/.test(d)).forEach((d) => {
        candidates.push(path.join(r, d, 'chrome-linux', 'chrome'));
        candidates.push(path.join(r, d, 'chrome-linux', 'headless_shell'));
      });
    });
    for (const exe of candidates) {
      if (fs.existsSync(exe)) {
        try { return await chromium.launch({ headless: true, executablePath: exe }); } catch (_) {}
      }
    }
    throw e;
  }
}

function attachErrors(page, errors, tag) {
  page.on('console', (m) => { if (m.type() === 'error') errors.push('[' + tag + '] console.error: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('[' + tag + '] pageerror: ' + e.message));
}

(async () => {
  const errors = [];
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1360, height: 940 } });
  attachErrors(page, errors, 'desktop');

  await page.goto(URL, { waitUntil: 'load' });
  await page.waitForSelector('.band-card', { timeout: 8000 });
  await page.waitForFunction(() => !document.querySelector('#source-name').textContent.includes('…'));

  const sourceName = await page.textContent('#source-name');
  console.log('source:', sourceName);
  assert.ok(sourceName.includes('自动读取'), 'should fetch the repo sample over HTTP');

  const expected = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample-export.json'), 'utf8'));
  const exp0 = JSON.parse(await page.textContent('#export-pre'));
  assert.deepStrictEqual(exp0, expected, 'page export must match oracle export');
  console.log('export matches Python oracle:', JSON.stringify(exp0.bands.map(b => [b.band, b.ranges, b.min, b.max])));

  assert.strictEqual(await page.$$eval('.band-card', (els) => els.length), 2);
  assert.strictEqual(await page.$$eval('svg.chart .cg-curve-active', (els) => els.length), 2);
  assert.strictEqual(await page.$$eval('.rail-seg', (els) => els.length), 2);
  assert.strictEqual(await page.$$eval('.reading-card', (els) => els.length), 1);
  assert.strictEqual(await page.$$eval('#layer-library table tbody tr', (els) => els.length), 2);

  await page.screenshot({ path: SHOT + '/01-desktop-top.png' });
  await page.locator('#results').scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await page.screenshot({ path: SHOT + '/02-desktop-results.png' });
  await page.screenshot({ path: SHOT + '/03-full-light.png', fullPage: true });

  // chart hover tooltip — scroll the hit area into view and target its center
  const hit = page.locator('.cg-hit').first();
  await hit.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  const hitBox = await hit.boundingBox();
  await page.mouse.move(hitBox.x + hitBox.width * 0.55, hitBox.y + hitBox.height * 0.5);
  await page.waitForTimeout(200);
  const tipState = await page.$eval('#chart-tip-0', (el) => ({ hidden: el.hidden, text: el.textContent }));
  assert.ok(!tipState.hidden && tipState.text.includes('底材档'), 'chart hover tooltip should show grade; got: ' + JSON.stringify(tipState).slice(0, 200));
  console.log('chart tooltip ok:', tipState.text.replace(/\s+/g, ' ').slice(0, 120));
  await page.mouse.move(0, 0);

  // theme toggle to dark
  await page.click('#theme-toggle');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);
  await page.screenshot({ path: SHOT + '/04-desktop-dark-top.png' });
  await page.locator('#results').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await page.screenshot({ path: SHOT + '/05-desktop-dark-results.png' });
  await page.click('#theme-toggle');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');

  // reading row selection
  await page.click('tr.reading-row[data-bi="1"][data-ri="0"]');
  await page.waitForTimeout(100);
  assert.ok(await page.$eval('tr.reading-row[data-bi="1"]', (el) => el.classList.contains('selected')));

  // bench: flip first row, then flip-all, then reset -> export returns to oracle
  await page.click('#bench-list [data-act="bench-flip"][data-i="0"]');
  await page.waitForTimeout(120);
  assert.strictEqual(await page.getAttribute('#bench-list [data-act="bench-flip"][data-i="0"]', 'aria-pressed'), 'true');
  assert.ok((await page.textContent('#export-stack')).includes('台面已编辑'));
  const flippedExport = JSON.parse(await page.textContent('#export-pre'));
  assert.ok(JSON.stringify(flippedExport) !== JSON.stringify(exp0), 'editing the proof stack must change proof bounds');
  console.log('after flip row0:', JSON.stringify(flippedExport.bands.map(b => [b.min, b.max])));

  await page.click('#btn-flip-all');
  await page.waitForTimeout(120);
  await page.click('#btn-reset-preview');
  await page.waitForTimeout(120);
  const resetExport = JSON.parse(await page.textContent('#export-pre'));
  assert.deepStrictEqual(resetExport, expected, 'reset must restore package preview export');
  assert.ok((await page.textContent('#export-stack')).includes('= 数据包 preview'));
  console.log('bench edit/reset cycle ok');

  // send reading a stack to bench -> one 乳白 row
  await page.click('[data-act="send-proof"][data-ri="0"][data-side="a"]');
  await page.waitForTimeout(150);
  const benchNames = await page.$$eval('#bench-list .bench-row .layer-name', (els) => els.map((e) => e.textContent));
  assert.deepStrictEqual(benchNames, ['乳白']);
  await page.click('#btn-reset-preview');
  await page.waitForTimeout(100);

  // file import path (real sample)
  await page.setInputFiles('#file-input', path.join(REPO, 'samples', 'diffuse-coating-cases.json'));
  await page.waitForFunction(() => document.querySelector('#source-name').textContent.includes('导入文件'));
  await page.waitForSelector('.band-card');
  console.log('file import ok:', await page.textContent('#source-name'));

  // conflict fixture -> firstConflict = 1, null bounds, bad pills + box
  await page.setInputFiles('#file-input', path.join(SHOT, 'conflict.json'));
  await page.waitForTimeout(300);
  const badPills = await page.$$eval('.status-pill.bad', (els) => els.map((e) => e.textContent.trim()));
  assert.strictEqual(badPills.length, 2, 'both bands should be empty');
  assert.ok(badPills[0].includes('第 1 条读数筛空'));
  const conflictH = await page.textContent('.conflict-box h4');
  assert.ok(conflictH.includes('第 1 条读数首次把'));
  const conflictExport = JSON.parse(await page.textContent('#export-pre'));
  assert.strictEqual(conflictExport.bands[0].firstConflict, 1);
  assert.strictEqual(conflictExport.bands[0].min, null);
  assert.strictEqual(conflictExport.bands[0].max, null);
  await page.locator('#results').scrollIntoViewIfNeeded();
  await page.screenshot({ path: SHOT + '/06-conflict.png' });
  console.log('conflict path ok:', conflictH.replace(/\s+/g, ' ').slice(0, 60));

  // multi-segment fixture -> two separated rails
  await page.setInputFiles('#file-input', path.join(SHOT, 'multi.json'));
  await page.waitForTimeout(300);
  const labels = await page.$$eval('.band-card[data-band="0"] .rail-seg', (els) => els.map((e) => e.getAttribute('aria-label')));
  assert.strictEqual(labels.length, 2, 'two separated segments must render');
  assert.ok(labels[0].includes('0 到 9'));
  assert.ok(labels[1].includes('240 到 254'));
  const multiExport = JSON.parse(await page.textContent('#export-pre'));
  assert.deepStrictEqual(multiExport.bands[0].ranges, [[0, 9], [240, 254]]);
  await page.locator('#results').scrollIntoViewIfNeeded();
  await page.screenshot({ path: SHOT + '/07-multi-segments.png' });
  console.log('multi-segment render ok:', JSON.stringify(labels));

  // mobile viewport
  const mp = await browser.newPage({ viewport: { width: 390, height: 844 } });
  attachErrors(mp, errors, 'mobile');
  await mp.goto(URL, { waitUntil: 'load' });
  await mp.waitForSelector('.band-card', { timeout: 8000 });
  await mp.screenshot({ path: SHOT + '/08-mobile-top.png' });
  await mp.locator('#bench-h').scrollIntoViewIfNeeded();
  await mp.waitForTimeout(150);
  await mp.screenshot({ path: SHOT + '/09-mobile-bench.png' });
  await mp.locator('#results').scrollIntoViewIfNeeded();
  await mp.waitForTimeout(150);
  await mp.screenshot({ path: SHOT + '/10-mobile-results.png' });
  const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 2, 'mobile horizontal overflow: ' + overflow + 'px');
  console.log('mobile horizontal overflow px:', overflow);

  await browser.close();

  if (errors.length) {
    console.error('\nBROWSER ERRORS:\n' + errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('\nSMOKE OK — no console/page errors; screenshots in ' + SHOT);
  }
})().catch((e) => { console.error('SMOKE FAIL:', e); process.exit(1); });
