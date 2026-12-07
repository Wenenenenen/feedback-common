import path from 'node:path';
import fs from 'node:fs';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(400);

async function loadJson(obj, name) {
  const p = `/tmp/${name}.json`;
  fs.writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
  await page.setInputFiles('#fileInput', p);
  await page.waitForTimeout(300);
  return await page.evaluate(() => ({
    alertHidden: document.getElementById('loadAlert').hidden,
    alertText: document.getElementById('loadAlert').textContent.slice(0, 200),
    src: document.getElementById('srcName').textContent,
    run: document.getElementById('runLine').textContent,
    blocks: document.getElementById('blockChips').textContent.slice(0, 80),
    facts: [...document.querySelectorAll('#facts li')].map(l => l.textContent),
  }));
}

// 1. over the pixel cap
const over = {
  width: 600, height: 600, frames: [
    { shot: 'A', offset: [0, 0], gray: new Array(360000).fill(128), bad: [] },
    { shot: 'A', offset: [0, 0], gray: new Array(360000).fill(128), bad: [] },
    { shot: 'A', offset: [0, 0], gray: new Array(360000).fill(128), bad: [] },
  ],
  ringLimit: 4, blockTolerance: 2,
};
console.log('overcap', JSON.stringify(await loadJson(over, 'over')));

// 2. malformed json
console.log('badjson', JSON.stringify(await loadJson('{oops', 'bad')));
await page.waitForTimeout(200);

// 3. single frame, no candidates, bad pixels present
console.log('single', JSON.stringify(await loadJson({
  width: 8, height: 6, frames: [{ shot: 'A', offset: [0, 0], gray: new Array(48).fill(100).map((v, i) => i % 255), bad: [[3, 3]] }], ringLimit: 4, blockTolerance: 2,
}, 'single')));

// 4. bad point on ring of a candidate only; also out-of-bounds coverage
console.log('edge', JSON.stringify(await loadJson({
  width: 10, height: 10,
  frames: [
    { shot: 'A', offset: [0, 0], gray: new Array(100).fill(50).map((v, i) => (i * 7) % 200), bad: [] },
    { shot: 'A', offset: [3, 2], gray: new Array(100).fill(50).map((v, i) => (i * 7) % 200), bad: [[1, 1]] },
    { shot: 'A', offset: [0, 0], gray: new Array(100).fill(50).map((v, i) => (i * 7) % 200), bad: [[9, 9]] },
  ], ringLimit: 4, blockTolerance: 2,
}, 'edge')));

// 5. empty frames list
console.log('empty', JSON.stringify(await loadJson({ width: 4, height: 4, frames: [], ringLimit: 4, blockTolerance: 2 }, 'emptyframe')));

// reload demo to leave usable state
await page.locator('#loadDemo').click();
await page.waitForTimeout(400);
const final = await page.evaluate(() => ({ alertHidden: document.getElementById('loadAlert').hidden, run: document.getElementById('runLine').textContent }));
console.log('final', JSON.stringify(final));
console.log('errs', JSON.stringify(errs));
await browser.close();
