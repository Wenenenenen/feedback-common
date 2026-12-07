import path from 'node:path';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(500);

const r1 = await page.evaluate(() => {
  const s = window.__sq.state;
  return { target: s.target, focus: s.focus, stats: s.result.stats, results: s.result.results.map(b => ({ n: b.pts.length, sel: b.selected, ranked: b.ranked.length })) };
});
console.log('initial', JSON.stringify(r1));

// export payload check
const exp = await page.evaluate(() => {
  const txt = document.getElementById('expPayload').value;
  const bytes = atob(txt);
  const s = window.__sq.state;
  const res = s.result;
  const head = bytes.slice(0, bytes.indexOf('\n255\n') + 5);
  const w = s.doc.width, h = s.doc.height;
  const headerLen = head.length;
  const px = [];
  for (let i = headerLen; i < bytes.length; i++) px.push(bytes.charCodeAt(i));
  let diff = 0;
  for (let i = 0; i < w * h; i++) if (px[i] !== res.corrected[i]) diff++;
  return { head: JSON.stringify(head), count: px.length, expected: w * h, diff, bytesTotal: bytes.length };
});
console.log('export', JSON.stringify(exp));

// change ring tolerance to 0 via number input
await page.fill('#ringNum', '0');
await page.press('#ringNum', 'Enter');
await page.waitForTimeout(300);
const r2 = await page.evaluate(() => {
  const s = window.__sq.state;
  const b = s.result.results[s.focus];
  return { ring: s.ringLimit, block: s.blockTolerance, focusSel: b.selected, stats: s.result.stats, run: document.getElementById('runLine').textContent };
});
console.log('ring=0', JSON.stringify(r2));

// change block tolerance to 0
await page.fill('#blockNum', '0');
await page.press('#blockNum', 'Enter');
await page.waitForTimeout(300);
const r3 = await page.evaluate(() => {
  const s = window.__sq.state;
  return { ring: s.ringLimit, block: s.blockTolerance, stats: s.result.stats, run: document.getElementById('runLine').textContent };
});
console.log('block=0', JSON.stringify(r3));

// restore via slider and click frame 0 then frame 4
await page.locator('#ringRange').evaluate((el) => { el.value = 4; el.dispatchEvent(new Event('input', { bubbles: true })); });
await page.locator('#blockRange').evaluate((el) => { el.dispatchEvent(new Event('change', { bubbles: true })); });
await page.fill('#blockNum', '2'); await page.press('#blockNum', 'Enter');
await page.waitForTimeout(300);
await page.locator('.frame[data-idx="0"]').click();
await page.waitForTimeout(300);
const r4 = await page.evaluate(() => { const s = window.__sq.state; return { target: s.target, stats: s.result.stats, run: document.getElementById('runLine').textContent }; });
console.log('target 0', JSON.stringify(r4));
await page.locator('.frame[data-idx="5"]').click();
await page.waitForTimeout(300);
const r5 = await page.evaluate(() => { const s = window.__sq.state; return { target: s.target, stats: s.result.stats, run: document.getElementById('runLine').textContent, blocks: document.getElementById('blockChips').textContent }; });
console.log('target 5', JSON.stringify(r5));

// click a candidate row and check preview mode switch
await page.locator('.frame[data-idx="2"]').click();
await page.waitForTimeout(300);
const rows = page.locator('#candTable tbody tr');
await rows.nth(1).click();
await page.waitForTimeout(200);
const r6 = await page.evaluate(() => { const s = window.__sq.state; return { preview: s.previewCand, cls: [...document.querySelectorAll('#candTable tbody tr')].map(t => t.className) }; });
console.log('preview row', JSON.stringify(r6));

// mode diff + zoom
await page.locator('#modeSeg button[data-mode="diff"]').click();
await page.waitForTimeout(150);
const r7 = await page.evaluate(() => ({ mode: window.__sq.state.mode }));
console.log('mode', JSON.stringify(r7));
await page.locator('[data-z="in"]').click();
await page.locator('[data-z="in"]').click();
await page.waitForTimeout(150);
const r8 = await page.evaluate(() => ({ zoom: window.__sq.state.zoomFactor, scale: window.__sq.state.scale, label: document.getElementById('zoomLabel').textContent }));
console.log('zoom', JSON.stringify(r8));

// load original sample
await page.locator('#loadOriginal').click();
await page.waitForTimeout(400);
const r9 = await page.evaluate(() => { const s = window.__sq.state; return { name: document.getElementById('srcName').textContent, target: s.target, stats: s.result.stats, sel: s.result.results.map(b=>b.selected) }; });
console.log('original', JSON.stringify(r9));
console.log('errs', JSON.stringify(errs));
await browser.close();
