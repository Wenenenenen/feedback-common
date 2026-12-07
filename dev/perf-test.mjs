import path from 'node:path';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(400);
const res = await page.evaluate(() => {
  const W = 500, H = 500, N = 4; // exactly 1,000,000 pixels
  const frames = [];
  const scene = (x, y) => 40 + ((x * 3 + y * 5) % 180);
  for (let f = 0; f < N; f++) {
    const gray = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) gray.push((scene(x, y) + f) % 256);
    const bad = [];
    // a big diagonal scratch block of 4000 pixels on frame 2
    if (f === 2) {
      for (let i = 0; i < 4000; i++) {
        const x = 20 + (i % 40), y = 30 + Math.floor(i / 40) * 3;
        gray[y * W + x] = 250; bad.push([x, y]);
      }
    }
    frames.push({ shot: 'A', offset: [f % 2, 0], gray, bad });
  }
  const t0 = performance.now();
  const { doc, errors } = window.__sq.normalizeDoc({ width: W, height: H, frames, ringLimit: 4, blockTolerance: 2 });
  if (!doc) return { errors };
  const t1 = performance.now();
  const r = window.__sq.solve(doc, 2, 4, 2);
  const t2 = performance.now();
  return { normalize: t1 - t0, solve: t2 - t1, stats: r.stats, errors };
});
console.log(JSON.stringify(res, null, 1));
// also test loading through the real UI and measure time
const t = await page.evaluate(async () => {
  const W = 500, H = 500; const frames = [];
  const scene = (x, y) => 40 + ((x * 3 + y * 5) % 180);
  for (let f = 0; f < 4; f++) {
    const gray = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) gray.push((scene(x, y) + f) % 256);
    const bad = [];
    if (f === 2) for (let i = 0; i < 4000; i++) { const x = 20 + (i % 40), y = 30 + Math.floor(i / 40) * 3; gray[y * W + x] = 250; bad.push([x, y]); }
    frames.push({ shot: 'A', offset: [f % 2, 0], gray, bad });
  }
  return { raw: { width: W, height: H, frames, ringLimit: 4, blockTolerance: 2 } };
});
await page.evaluate(({ raw }) => {
  // load via internal API by dispatching a file is awkward; use the sample loader path
  window.__loadForTest = raw;
}, t);
// use file input with a generated JSON blob
const json = await page.evaluate(({ raw }) => JSON.stringify(raw), t);
const fs = await import('node:fs');
fs.writeFileSync('/tmp/big.json', json);
await page.setInputFiles('#fileInput', '/tmp/big.json');
const t0 = Date.now();
await page.waitForFunction(() => window.__sq.state.result && window.__sq.state.result.stats.badPixels > 0, null, { timeout: 30000 });
const elapsed = Date.now() - t0;
const info = await page.evaluate(() => ({ run: document.getElementById('runLine').textContent, stats: window.__sq.state.result.stats }));
console.log('ui load+render', elapsed, 'ms', JSON.stringify(info));
await page.screenshot({ path: '/tmp/shot-big.png' });
await browser.close();
