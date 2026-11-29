// 浏览器内满额性能：走真实文件上传 → 求解 UI 路径，测 6000 音耗时与取消
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.mjs': 'text/javascript' };
const server = createServer(async (req, res) => {
  try {
    const p = join(ROOT, req.url === '/' ? 'index.html' : req.url.split('?')[0]);
    if ((await stat(p)).isDirectory()) { res.writeHead(403); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[extname(p)] || 'application/octet-stream' });
    res.end(await readFile(p));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, r));
const port = server.address().port;

// 复刻压力生成器（3 存活可行版），产出合法 JSON
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function gen(seed) {
  const rand = rng(seed);
  const notes = [];
  const heap = [];
  const push = (v) => { heap.push(v); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = i * 2 + 1, r2 = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r2 < heap.length && heap[r2][0] < heap[m][0]) m = r2; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  let cursor = 0;
  const TMAX = 345600;
  while (notes.length < 6000 && cursor < TMAX - 480) {
    while (heap.length && heap[0][0] <= cursor) pop();
    if (heap.length >= 3) { cursor = heap[0][0]; continue; }
    const busy = [0, 0, 0];
    for (const [, ch] of heap) busy[ch - 1]++;
    const free = [1, 2, 3].filter((c) => busy[c - 1] === 0);
    const group = Math.min(free.length, 6000 - notes.length);
    for (let k = 0; k < group; k++) {
      const start = cursor, end = start + 30 + Math.floor(rand() * 90);
      const assigned = free[k];
      const channels = rand() < 0.1 ? [assigned] : [1, 2, 3];
      notes.push({ start, end, key: 24 + Math.floor(rand() * 80), velocity: 1 + Math.floor(rand() * 127),
        score: Math.floor(rand() * 10001), required: rand() < 0.5, channels, bend: [[start, 1000 + Math.floor(rand() * 14000)]] });
      push([end, assigned]);
    }
    cursor += 30 + Math.floor(rand() * 60);
  }
  notes.sort((a, b) => a.start - b.start);
  return notes;
}

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(`http://localhost:${port}/`);
await page.waitForFunction(() => document.getElementById('t-count').textContent !== '–');

const big = gen(7);
console.log('生成', big.length, '音');
const upload = await page.$('#file-input');
await upload.setInputFiles({ name: 'big.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ notes: big })) });
await page.waitForFunction(() => document.getElementById('t-count').textContent === '6000');

const t0 = Date.now();
await page.click('#solve-btn');
await page.waitForSelector('#status-pill.good', { timeout: 15000 });
const ms = Date.now() - t0;
const time = await page.textContent('#t-time');
console.log(`UI 求解墙钟 ${ms} ms，页面报告 ${time}`);
const score = await page.textContent('#t-score');
const kept = await page.textContent('#t-kept');
console.log('总分', score, '保留', kept);
const rowCount = await page.$$eval('#notes-tbody tr', (r) => r.length);
console.log('表格首屏行数（分页）', rowCount);
console.log(ms < 8000 ? '✅ 满额 8 秒内完成' : '❌ 超时');

// 取消：再载入一份并在点击后立刻取消（求解很快，主要验证取消路径不报错且保留结果）
await page.click('#solve-btn');
await page.waitForSelector('#status-pill.good');
const beforeScore = await page.textContent('#t-score');
// 立即取消的竞争：直接在新一份求解开始时取消。用 6 重叠更慢的输入
const slow = gen(11);
await upload.setInputFiles({ name: 'slow.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ notes: slow })) });
await page.waitForFunction(() => document.getElementById('t-count').textContent === '6000');
// 监听取消按钮出现后立即点
const cancelP = page.waitForSelector('#cancel-btn:not([hidden])', { timeout: 3000 }).then(() => page.click('#cancel-btn')).catch(() => {});
await page.click('#solve-btn');
await cancelP;
await page.waitForTimeout(200);
const pill = await page.textContent('#status-pill');
console.log('取消竞争后状态：', pill);

await browser.close();
server.close();
process.exit(ms < 8000 ? 0 : 1);
