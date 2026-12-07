import path from 'node:path';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(2500);
const info = await page.evaluate(async () => {
  await document.fonts.ready;
  const loaded = [...document.fonts].map(f => `${f.family} ${f.weight} ${f.status}`);
  const el = document.getElementById('expHead');
  const cs = getComputedStyle(el);
  return { loaded, mono: cs.fontFamily, sampleCheck: cs.fontSize };
});
console.log(JSON.stringify(info, null, 1));
await browser.close();
