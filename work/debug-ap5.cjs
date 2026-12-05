const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
const path = require('path');
const fs = require('fs');
const Mix = require('/home/wendy/jianzhi/feedback-tasks/mix-minus-return-desk/js/mixer.js');
const ROOT = '/home/wendy/jianzhi/feedback-tasks/mix-minus-return-desk';
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto('http://127.0.0.1:26510/index.html', { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.dataset.mixDeskReady === '1');
  const t0 = Date.now();
  await page.locator('#zipInput').setInputFiles(path.join(ROOT, 'work/browser-cases/ap5-perf.zip'));
  await page.waitForFunction(() => window.ReturnMixDesk.desk && window.ReturnMixDesk.desk.frames === 2880000, null, { timeout: 60000 });
  await page.waitForTimeout(800); // 等首屏波形/曲线/事件表渲染
  const loadMs = Date.now() - t0;
  const ui = await page.evaluate(() => ({
    badge: document.getElementById('caseBadge').textContent,
    eventsRows: document.querySelectorAll('#eventsBody tr').length,
    note: document.getElementById('eventsNote').textContent,
    bannerHidden: document.getElementById('errorBanner').hidden,
    waveCanvasW: document.getElementById('waveCanvas').width
  }));
  console.log('AP5 import:', JSON.stringify(ui), 'load+render wait ms:', loadMs, 'pageerrors:', errs);
  // 导出末 145 帧 [2879855, 2880000)
  await page.locator('#rangeStart').fill('2879855');
  await page.locator('#rangeStart').press('Tab');
  await page.locator('#rangeEnd').fill('2880000');
  await page.locator('#rangeEnd').press('Tab');
  await page.waitForTimeout(100);
  const [dl] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.locator('#btnExportWav').click()
  ]);
  const out = path.join(ROOT, 'work/browser-downloads/ap5-last145.wav');
  await dl.saveAs(out);
  const samples = Array.from(Mix.parseWavPcm16(fs.readFileSync(out)).samples);
  const ok = samples.length === 145 && samples[0] === 256 && samples.slice(1).every(v => v === -256);
  console.log('AP5 export samples:', samples.length, 'first:', samples[0], 'restUniq:', [...new Set(samples.slice(1))], 'OK:', ok);
  const hdr = fs.readFileSync(out);
  console.log('WAV header:', hdr.toString('ascii',0,4), hdr.toString('ascii',8,12), 'rate', hdr.readUInt32LE(24), 'ch', hdr.readUInt16LE(22), 'bits', hdr.readUInt16LE(34), 'dataLen', hdr.readUInt32LE(40), 'fileLen', hdr.length);
  await page.screenshot({ path: path.join(ROOT, 'work/qa-shots/06-ap5-perf.png'), fullPage: false });
  await browser.close();
  if (!ok || errs.length) { console.error('AP5 CHECK FAILED', errs); process.exit(1); }
  console.log('AP5 BROWSER PERF CHECK PASSED');
})().catch(e => { console.error(e); process.exit(1); });
