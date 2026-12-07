import path from 'node:path';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(600);
await page.locator('.rail').screenshot({ path: '/tmp/crop-rail.png' });
await page.locator('.side .panel').nth(1).screenshot({ path: '/tmp/crop-block.png' });
await page.locator('.side .panel').nth(2).screenshot({ path: '/tmp/crop-cand.png' });
await page.locator('.foot .panel').nth(0).screenshot({ path: '/tmp/crop-export.png' });
await page.locator('.foot .panel').nth(1).screenshot({ path: '/tmp/crop-rules.png' });
// click an unresolved block to inspect
const chips = await page.locator('#blockChips .blk').all();
for (const c of chips) {
  const txt = await c.textContent();
  if (txt.includes('无来源')) { await c.click(); break; }
}
await page.waitForTimeout(200);
await page.locator('.side .panel').nth(1).screenshot({ path: '/tmp/crop-block-unres.png' });
await page.locator('.side .panel').nth(2).screenshot({ path: '/tmp/crop-cand-unres.png' });
await browser.close();
