const path = require('path');
const { chromium } = require('playwright');
const ROOT = path.join(__dirname, '..');
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto('file://' + path.join(ROOT, 'index.html'));
  await page.locator('#fileInput').setInputFiles(path.join(ROOT, 'samples', 'region-palette.json'));
  await page.click('#solveBtn');
  await page.waitForFunction(() => /求解成功/.test(document.getElementById('banner').textContent));
  await page.screenshot({ path: path.join(ROOT, 'tests', 'shot-main.png'), fullPage: false });
  await page.click('.tab2[data-tab="edges"]');
  await page.locator('#edgeTable .mini').first().click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(ROOT, 'tests', 'shot-edges.png'), fullPage: false });
  await browser.close();
  console.log('screenshots written');
})();
