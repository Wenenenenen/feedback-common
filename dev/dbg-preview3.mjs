import path from 'node:path';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'scratch-quorum-reel.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(600);
const info = await page.evaluate(() => {
  const st = window.__sq.state;
  const d = st.doc;
  const b = st.result.results[2];
  const cv = document.getElementById('preview');
  const g2 = cv.getContext('2d');
  // read a horizontal and vertical profile
  const row = [];
  for (let x = 0; x < cv.width * 2 && x < 30; x++) {
    const v = g2.getImageData(x, 30, 1, 1).data[0];
    row.push(v);
  }
  return { size: [cv.width, cv.height], row, bbox: b.bbox, x0: Math.max(0,b.bbox.x0-2), y0: Math.max(0,b.bbox.y0-2) };
});
console.log(JSON.stringify(info));
await browser.close();
