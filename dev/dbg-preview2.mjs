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
  const cell = cv.width / ((b.bbox.x1 - Math.max(0,b.bbox.x0-2))+1);
  // sample the center of each block cell relative to canvas origin
  const x0 = Math.max(0, b.bbox.x0-2), y0 = Math.max(0, b.bbox.y0-2);
  const pts = b.pts.map(([x,y]) => {
    const px = g2.getImageData((x-x0)*cell + cell/2, (y-y0)*cell + cell/2, 1, 1).data;
    return [x, y, px[0], px[1], px[2]];
  });
  return { cell, pts };
});
console.log(JSON.stringify(info));
await browser.close();
