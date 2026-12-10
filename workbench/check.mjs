// 验收脚本：真实浏览器里测量主线程长任务、拖动行为与结果一致性。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const here = path.dirname(new URL(import.meta.url).pathname);
process.chdir(here);
fs.mkdirSync('dist', { recursive: true });
fs.copyFileSync('index.html', 'dist/index.html');
const srv = require('./server.cjs');
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
const url = `http://127.0.0.1:${port}/`;

const TOTAL = 12000;
function truth() {
  const out = {};
  for (let k = 2; k <= 9; k++) {
    let count = 0, x = 0;
    for (let i = 0; i < TOTAL; i++) {
      if (i % 10 < k) continue;
      let h = i + 1;
      for (let j = 0; j < TOTAL; j++) h = Math.imul(h ^ j, 1664525) + 1013904223 | 0;
      count++; x ^= h;
    }
    out[k] = { count, checksum: x >>> 0 };
  }
  return out;
}
const expected = truth();

const longTasks = [];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 800 } });
const failures = [];
function check(cond, msg) { if (!cond) failures.push(msg); else console.log('ok  -', msg); }

await page.addInitScript(() => {
  window.__long = [];
  new PerformanceObserver(list => {
    for (const e of list.getEntries()) window.__long.push({ start: e.startTime, dur: e.duration });
  }).observe({ type: 'longtask', buffered: true });
});
await page.goto(url);

const read = () => page.evaluate(() => ({
  outGate: document.getElementById('outGate').textContent,
  count: document.getElementById('count').textContent,
  checksum: document.getElementById('checksum').textContent,
  gateNow: document.getElementById('gateNow').textContent,
}));

await page.waitForFunction(() => document.getElementById('checksum').textContent !== '—', null, { timeout: 20000 });
await page.waitForTimeout(300);
let r = await read();
check(r.outGate === '4 档', `首屏当前门槛 = 4 档 (${r.outGate})`);
check(r.count === expected[4].count + ' 件', `首屏命中数正确 (${r.count} vs ${expected[4].count})`);
check(r.checksum === String(expected[4].checksum), `首屏校验号正确 (${r.checksum} vs ${expected[4].checksum})`);
check((await page.evaluate(() => window.__long)).length === 0, '首屏重算期间无 ≥50ms 长任务');

// 取滑块位置
const box = await page.locator('#gate').boundingBox();
const y = box.y + box.height / 2;
const xAt = k => box.x + 8 + (box.width - 16) * (k - 2) / 7;

// 长距离拖动：2 → 9 → 2，全程采样
await page.evaluate(() => { window.__long.length = 0; });
const before = await read();
await page.mouse.move(xAt(4), y);
await page.mouse.down();
const during = [];
for (let k = 4; k <= 9; k++) {
  await page.mouse.move(xAt(k), y, { steps: 6 });
  during.push(await read());
}
for (let k = 9; k >= 2; k--) {
  await page.mouse.move(xAt(k), y, { steps: 6 });
  during.push(await read());
}
const midDrag = await read();
await page.mouse.up();
await page.waitForFunction(() => document.getElementById('checksum').textContent !== '—', null, { timeout: 5000 });
await page.waitForTimeout(200);
await page.mouse.up().catch(() => {});
const after = await read();

const gateTrack = during.map(d => d.gateNow).join(',');
check(gateTrack === '4,5,6,7,8,9,9,8,7,6,5,4,3,2', `拖动中当前档位读数跟随 (${gateTrack})`);
check(during.every(d => d.checksum === before.checksum && d.count === before.count), '拖动未结束时不落任何一档结果');
check(midDrag.gateNow === '2', `停在最后一档 = 2 (${midDrag.gateNow})`);
check(after.outGate === '2 档', `松手后只落最后一档 2 (${after.outGate})`);
check(after.count === expected[2].count + ' 件' && after.checksum === String(expected[2].checksum),
  `2 档结果正确 (${after.count}/${after.checksum})`);
check((await page.evaluate(() => window.__long)).length === 0, '连续拖动全程无 ≥50ms 长任务');

// 同档位来回重算一致
async function setGate(k) {
  await page.evaluate(k => {
    const g = document.getElementById('gate');
    g.value = String(k);
    g.dispatchEvent(new Event('input', { bubbles: true }));
    g.dispatchEvent(new Event('change', { bubbles: true }));
  }, k);
}
const seen = {};
for (const k of [2, 5, 9, 5, 2, 5]) {
  await setGate(k);
  await page.waitForFunction(g => document.getElementById('outGate').textContent === g + ' 档', k, { timeout: 5000 });
  await page.waitForTimeout(80);
  const now = await read();
  check(now.count === expected[k].count + ' 件' && now.checksum === String(expected[k].checksum),
    `${k} 档结果正确 (${now.count}/${now.checksum})`);
  const sig = now.count + '|' + now.checksum;
  if (seen[k]) check(seen[k] === sig, `${k} 档来回重算一致 (${sig})`);
  seen[k] = sig;
}

// 点重算：同档也重出一份一致结果
await page.evaluate(() => { window.__long.length = 0; });
await page.click('#go');
await page.waitForTimeout(200);
const again = await read();
check(again.outGate === '5 档' && again.count === expected[5].count + ' 件' && again.checksum === String(expected[5].checksum),
  '点重算后结果仍正确一致');
check((await page.evaluate(() => window.__long)).length === 0, '点重算无 ≥50ms 长任务');

// 键盘调整
await page.focus('#gate');
await page.keyboard.press('ArrowRight');
await page.waitForFunction(() => document.getElementById('outGate').textContent === '6 档', null, { timeout: 5000 });
await page.waitForTimeout(80);
const kb = await read();
check(kb.checksum === String(expected[6].checksum), `键盘改档结果正确 (${kb.checksum})`);

// 刷新首屏计时：从导航到结果可见
const t0 = Date.now();
await page.reload();
await page.waitForFunction(() => document.getElementById('checksum').textContent !== '—', null, { timeout: 20000 });
const loadMs = Date.now() - t0;
await page.waitForTimeout(200);
const lt = await page.evaluate(() => window.__long.map(e => Math.round(e.dur)));
check(lt.length === 0, `刷新后首屏无 ≥50ms 长任务 (${lt.join(',') || 'none'})`);
console.log('info - 刷新到首屏结果可见', loadMs, 'ms');

await browser.close();
srv.close();
if (failures.length) {
  console.error('\nFAILED:\n - ' + failures.join('\n - '));
  process.exit(1);
}
console.log('\n全部通过');
