import path from 'node:path';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
for (const [name, vp, scheme] of [['desk', { width: 1440, height: 1000 }, 'light'], ['dark', { width: 1440, height: 1000 }, 'dark'], ['phone', { width: 400, height: 900 }, 'light']]) {
  const page = await browser.newPage({ viewport: vp, colorScheme: scheme });
  await page.goto(file, { waitUntil: 'load' });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `/tmp/full-${name}.png`, fullPage: true });
  await page.close();
}
await browser.close();
