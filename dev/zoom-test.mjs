import path from 'node:path';
import fs from 'node:fs';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(400);
// 500x500 doc to test fit-to-scale down
const W = 500, H = 500; const frames = [];
const scene = (x, y) => 40 + ((x * 3 + y * 5) % 180);
for (let f = 0; f < 4; f++) {
  const gray = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) gray.push((scene(x, y) + f) % 256);
  const bad = [];
  if (f === 2) for (let i = 0; i < 4000; i++) { const x = 20 + (i % 40), y = 30 + Math.floor(i / 40) * 3; gray[y * W + x] = 250; bad.push([x, y]); }
  frames.push({ shot: 'A', offset: [f % 2, 0], gray, bad });
}
fs.writeFileSync('/tmp/big.json', JSON.stringify({ width: W, height: H, frames, ringLimit: 4, blockTolerance: 2 }));
await page.setInputFiles('#fileInput', '/tmp/big.json');
await page.waitForFunction(() => window.__sq.state.result && window.__sq.state.result.stats.badPixels > 0, null, { timeout: 30000 });
await page.waitForTimeout(200);
const z = await page.evaluate(() => ({ zoom: window.__sq.state.zoomFactor, scale: window.__sq.state.scale, fit: window.__sq.state.fitScale, label: document.getElementById('zoomLabel').textContent, cvW: document.getElementById('view').style.width }));
console.log(JSON.stringify(z));
await page.screenshot({ path: '/tmp/shot-big2.png' });
const oc = await page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth }));
console.log('overflow', JSON.stringify(oc));
await browser.close();
