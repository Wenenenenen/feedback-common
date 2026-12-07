import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js';
const { chromium } = pw;
import path from 'node:path';
const url = 'file://' + path.resolve('dist/index.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
const errors = [];
page.on('console', m => { if (m.type()==='error') errors.push(m.text()); });
page.on('pageerror', e => errors.push('PAGEERR '+e.message));
await page.goto(url, { waitUntil: 'load' });
await page.waitForTimeout(1500);
await page.screenshot({ path: 'work/shot-full.png', fullPage: true });
await page.screenshot({ path: 'work/shot-top.png' });
console.log('errors:', errors.slice(0,10));
console.log('state:', await page.evaluate(() => ({
  ready: document.getElementById('runstate-text')?.textContent,
  metrics: ['m-regions','m-trapped','m-gaps','m-clamp'].map(id=>document.getElementById(id)?.textContent),
})));
await browser.close();
