import path from 'node:path';
import fs from 'node:fs';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;

const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const errors = [];
for (const [name, opts] of [
  ['desktop-light', { width: 1440, height: 1000, colorScheme: 'light' }],
  ['desktop-dark', { width: 1440, height: 1000, colorScheme: 'dark' }],
  ['phone-light', { width: 400, height: 900, colorScheme: 'light', isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
]) {
  const page = await browser.newPage({ viewport: { width: opts.width, height: opts.height }, colorScheme: opts.colorScheme, deviceScaleFactor: 1 });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(name + ': ' + m.text()); });
  page.on('pageerror', (e) => errors.push(name + ' pageerror: ' + e.message));
  await page.goto(file, { waitUntil: 'load' });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `/tmp/shot-${name}.png`, fullPage: false });
  // check horizontal overflow
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return { scrollW: doc.scrollWidth, clientW: doc.clientWidth, bodyScroll: document.body.scrollWidth };
  });
  console.log(name, JSON.stringify(overflow));
  const stats = await page.evaluate(() => {
    const el = document.getElementById('runLine');
    return { run: el && el.textContent, blocks: document.querySelectorAll('#blockChips .blk').length, rows: document.querySelectorAll('#candTable tbody tr').length };
  });
  console.log('  ', JSON.stringify(stats));
  await page.close();
}
await browser.close();
console.log('ERRORS', JSON.stringify(errors, null, 1));
