const { chromium } = require('playwright');
const path = require('path');
(async () => {
  const browser = await chromium.launch({ headless: true, args:['--no-sandbox'] });
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', e => errs.message ? errs.push(e.message) : errs.push(e.message));
  page.on('console', m => { if (m.type()==='error' && !/favicon|Failed to load resource/.test(m.text())) errs.push('console: '+m.text().slice(0,200)); });
  await page.goto('file://' + path.join(process.cwd(), 'index.html'), { waitUntil:'load' });
  await page.waitForFunction(() => window.__BS_APP__ && window.__BS_APP__.state.solution, null, { timeout: 10000 });
  const info = await page.evaluate(() => ({
    source: window.__BS_APP__.state.sourceName,
    c: document.getElementById('stat-c').textContent,
    s: document.getElementById('stat-s').textContent,
    dlEnabled: !document.getElementById('btn-dl-levels').disabled,
    canvasW: document.getElementById('cv-target').width,
  }));
  console.log('FILE:// INFO', JSON.stringify(info));
  console.log('ERRORS', errs.length ? errs : 'none');
  await browser.close();
  process.exit(errs.length ? 1 : 0);
})().catch(e=>{console.error(e);process.exit(2)});
