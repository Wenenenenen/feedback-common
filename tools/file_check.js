/* Verify the page also works when opened directly via file:// (no server). */
const path = require('path');
let chromium;
try { ({ chromium } = require('playwright')); }
catch { ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright')); }
const ROOT = path.resolve(__dirname, '..');
const CHROME = '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';
let failures = 0;
function check(c, m) { console.log((c ? '  ✓ ' : '  ✗ FAIL: ') + m); if (!c) failures++; }
(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--allow-file-access-from-files'] });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
  await page.waitForFunction(() => window.LightReuseApp && window.LightReuseApp.getState().computeMs > 0, null, { timeout: 15000 });
  const st = await page.evaluate(() => window.LightReuseApp.getState());
  check(st.width === 4 && st.frameCount === 3 && st.cumulativePixels === 24, `file:// embedded sample computed: ${JSON.stringify(st)}`);
  const exp = await page.evaluate(() => window.LightReuseApp.getFrameExport(0));
  check(exp.pixels[0].spatial.weight === 7552 && exp.pixels[0].brightness256 === 10040,
    `file:// export pixel0 spatial W=${exp.pixels[0].spatial.weight} B=${exp.pixels[0].brightness256}`);
  await page.evaluate(() => window.LightReuseApp.selectPixel(0));
  await page.waitForFunction(() => !document.getElementById('inspBody').hidden &&
    document.getElementById('inspBody').textContent.indexOf('4992') !== -1, null, { timeout: 5000 });
  const row4 = await page.locator('.slot-row').nth(4).textContent();
  check(row4.indexOf('1792 → 4992') !== -1 && row4.indexOf('2 → 4') !== -1, 'file:// phase-2 trace shows corrected transitions');
  check(errors.length === 0, `file:// no page errors${errors.length ? ': ' + errors.join(' | ') : ''}`);
  await browser.close();
  console.log(failures === 0 ? 'FILE CHECK PASSED' : failures + ' FILE CHECK FAILURES');
  process.exit(failures ? 1 : 0);
})();
