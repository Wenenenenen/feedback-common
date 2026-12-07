import path from 'node:path';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(500);
// click a candidate row
await page.locator('#candTable tbody tr').nth(1).click();
await page.waitForTimeout(200);
await page.locator('.side .panel').nth(1).screenshot({ path: '/tmp/crop-preview-cand.png' });
const r = await page.evaluate(() => ({
  preview: window.__sq.state.previewCand,
  note: document.getElementById('prevNote').textContent,
  seg: [...document.querySelectorAll('.mini-seg button')].map(b => b.className).join('|'),
}));
console.log(JSON.stringify(r));
// switch to source mode and click again
await page.locator('.mini-seg button').nth(2).click();
await page.waitForTimeout(200);
await page.locator('.side .panel').nth(1).screenshot({ path: '/tmp/crop-preview-source.png' });
const n1 = await page.evaluate(() => document.getElementById('prevNote').textContent);
console.log(JSON.stringify({ note: n1 }));
// unresolved block preview
const chips = await page.locator('#blockChips .blk').all();
for (const c of chips) { const t = await c.textContent(); if (t.includes('无来源')) { await c.click(); break; } }
await page.waitForTimeout(250);
await page.locator('.side .panel').nth(1).screenshot({ path: '/tmp/crop-preview-unres.png' });
const n2 = await page.evaluate(() => ({ note: document.getElementById('prevNote').textContent, seg: [...document.querySelectorAll('.mini-seg button')].map(b=>b.className).join('|') }));
console.log(JSON.stringify(n2));

console.log('errs', JSON.stringify(errs));
await browser.close();
