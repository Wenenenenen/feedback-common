/* One-off visual focus shots for the inspector fixes (dev utility). */
const path = require('path');
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright')); }
const ROOT = path.resolve(__dirname, '..');
const CHROME = '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';
(async () => {
  const { spawn } = require('child_process');
  const server = spawn('python3', ['-I', '-m', 'http.server', '8139', '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, deviceScaleFactor: 2 });
  await page.goto('http://127.0.0.1:8139/index.html', { waitUntil: 'load' });
  await page.waitForFunction(() => window.LightReuseApp && window.LightReuseApp.getState().computeMs > 0);
  await page.evaluate(() => window.LightReuseApp.selectPixel(0));
  await page.waitForFunction(() => !document.getElementById('inspBody').hidden);
  await page.locator('.stage-card.spatial').screenshot({ path: path.join(ROOT, 'work/browser/fix-spatial-card.png') });
  // 5th trace row (index 4): spatial slot #1 = right neighbour with source text
  await page.locator('.slot-row').nth(4).screenshot({ path: path.join(ROOT, 'work/browser/fix-neighbor-row.png') });
  // The bright verdict line specifically
  await page.locator('.stage-card.spatial .slot-note').last().screenshot({ path: path.join(ROOT, 'work/browser/fix-bright-verdict.png') });
  console.log('focus shots saved');
  await browser.close();
  server.kill();
})();
