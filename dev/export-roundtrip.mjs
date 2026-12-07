import path from 'node:path';
import fs from 'node:fs';
import { execSync } from 'node:child_process';
const pw = await import('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs');
const { chromium } = pw.default || pw;
const root = path.resolve(new URL(import.meta.url).pathname, '../..');
const file = 'file://' + path.join(root, 'dev/page/index-dev.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(file, { waitUntil: 'load' });
await page.waitForTimeout(400);
await page.locator('#loadOriginal').click();
await page.waitForTimeout(400);
const info = await page.evaluate(() => ({
  payload: document.getElementById('expPayload').value,
  name: document.getElementById('expName').value,
  expected: Array.from(window.__sq.state.result.corrected),
  target: window.__sq.state.target,
}));
fs.writeFileSync('/tmp/export.b64', info.payload);
execSync('base64 -d /tmp/export.b64 > /tmp/export.pgm');
const buf = fs.readFileSync('/tmp/export.pgm');
const head = buf.slice(0, 30).toString('latin1');
const idx = head.indexOf('255\n') + 4;
const px = buf.slice(idx);
console.log('header:', JSON.stringify(buf.slice(0, idx).toString('latin1')));
console.log('pixels:', px.length, 'expected:', info.expected.length);
let diff = 0;
for (let i = 0; i < info.expected.length; i++) if (px[i] !== info.expected[i]) diff++;
console.log('mismatches:', diff, 'name:', info.name);
// compare against original sample frame 2 bad pixels
const orig = JSON.parse(fs.readFileSync(path.join(root, 'samples/scratch-quorum.json'), 'utf8'));
const W = orig.width;
const g = orig.frames[2].gray;
const expectedGood = orig.frames[1].gray;
console.log('patched values at bad pts:');
for (const [x, y] of orig.frames[2].bad) console.log(` (${x},${y}) orig=${g[y*W+x]} new=${px[y*W+x]} cand(F1 offset1,0)=${expectedGood[y*W+x-1]}`);
await browser.close();
