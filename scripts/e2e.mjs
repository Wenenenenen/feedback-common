// 页面端到端冒烟：node scripts/e2e.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  const file = path.join(root, rel || 'index.html');
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  try {
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(readFileSync(file));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const pageUrl = `http://127.0.0.1:${server.address().port}/index.html`;

const browser = await chromium.launch();
const errors = [];
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

await page.goto(pageUrl);
await page.waitForTimeout(400);

// 1. 样例自动装载
const stats = await page.locator('#stats').innerText();
if (!stats.includes('可达 3/3')) throw new Error('样例应 3/3 可达: ' + stats);

// 2. 画布已绘制
const painted = await page.evaluate(() => {
  const c = document.getElementById('graph');
  const ctx = c.getContext('2d');
  const data = ctx.getImageData(0, 0, c.width, c.height).data;
  return data.some((v, i) => i % 4 === 3 && v > 0);
});
if (!painted) throw new Error('画布没有任何绘制内容');

// 3. 通过搜索定位并选中 loft（同时验证房间选择与路线）
await page.locator('#room-search').fill('loft');
await page.locator('#btn-locate').click();
await page.waitForTimeout(200);
const route = (await page.locator('#tab-route').innerText()).replace(/\s+/g, ' ');
for (const token of ['到达拍 9', '剩余响度 2', '#1', '#2', 'yard', 'hall', 'loft']) {
  if (!route.includes(token)) throw new Error('路线缺少 ' + token + '\n' + route);
}
if (!route.includes('出发 6 → 到达 9')) throw new Error('第二跳时刻不对: ' + route);

// 4. 门编辑：把 door 2 的区间 [6,15) 改成终点 5（终点早于起点场景 [6,5)）应被拒绝
await page.locator('.tabs button[data-tab="doors"]').click();
const before = await page.locator('.door-row[data-door="2"] input[data-side="1"]').inputValue();
await page.locator('.door-row[data-door="2"] input[data-side="1"]').fill('5');
await page.locator('.door-row[data-door="2"] input[data-side="1"]').dispatchEvent('change');
await page.waitForTimeout(100);
const after = await page.locator('.door-row[data-door="2"] input[data-side="1"]').inputValue();
if (after !== before) throw new Error(`非法区间未被拒绝: ${before} -> ${after}`);
const errBox = await page.locator('.door-row[data-door="2"] .iv-err').count();
if (!errBox) throw new Error('非法区间没有错误提示');

// 5. 合法修改：door 2 起点 6 改成 8，loft 到达应变晚（dep8 + ticks3 = 11）
await page.locator('.door-row[data-door="2"] input[data-side="0"]').fill('8');
await page.locator('.door-row[data-door="2"] input[data-side="0"]').dispatchEvent('change');
await page.waitForTimeout(100);
await page.locator('.tabs button[data-tab="route"]').click();
const route2 = (await page.locator('#tab-route').innerText()).replace(/\s+/g, ' ');
if (!route2.includes('到达拍 11')) throw new Error('合法修改后应到达拍 11: ' + route2);

// 6. 导出 JSON
await page.locator('.tabs button[data-tab="export"]').click();
await page.waitForTimeout(100);
const exported = JSON.parse(await page.locator('#export-json').inputValue());
if (exported.rooms.length !== 3) throw new Error('导出房间数不对');
const loftRow = exported.rooms.find((r) => r.room === 'loft');
if (loftRow.tick !== 11 || loftRow.power !== 2 || JSON.stringify(loftRow.path) !== JSON.stringify(['yard', 'hall', 'loft'])) {
  throw new Error('导出 loft 行不对: ' + JSON.stringify(loftRow));
}

// 7. CSV 复制（clipboard 权限）
await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
await page.locator('#btn-copy-csv').click();
await page.waitForTimeout(150);
const clip = await page.evaluate(() => navigator.clipboard.readText());
if (!clip.startsWith('room,reachable,tick,power,doors,path')) throw new Error('CSV 复制失败');

// 8. 文件导入：自造一份大文件（800 房 4000 门）
const big = buildBig();
await page.setInputFiles('#file-input', {
  name: 'big.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify(big)),
});
await page.waitForTimeout(300);
const bigStats = await page.locator('#stats').innerText();
if (!bigStats.includes('可达 ')) throw new Error('大数据集未计算');
const bigReach = /可达 (\d+)\/800/.exec(bigStats)?.[1];
console.log('大数据集可达房间数:', bigReach);

// 9. 回到样例，截三张核心面板（路线 / 门编辑 / 时间轴）
await page.locator('#btn-sample').click();
await page.waitForTimeout(200);
await page.locator('#room-search').fill('loft');
await page.locator('#btn-locate').click();
await page.waitForTimeout(200);
await page.setViewportSize({ width: 1280, height: 860 });
await page.evaluate(() => document.documentElement.dataset.theme = '');
await page.waitForTimeout(150);
await page.screenshot({ path: new URL('./shot-route.png', import.meta.url).pathname });
await page.locator('.tabs button[data-tab="doors"]').click();
await page.waitForTimeout(100);
await page.screenshot({ path: new URL('./shot-doors.png', import.meta.url).pathname });

// 截图：桌面浅色（大数据集）
await page.locator('.tabs button[data-tab="export"]').click();
await page.setInputFiles('#file-input', {
  name: 'big.json',
  mimeType: 'application/json',
  buffer: Buffer.from(JSON.stringify(big)),
});
await page.waitForTimeout(300);
await page.screenshot({ path: new URL('./shot-light.png', import.meta.url).pathname, fullPage: false });

// 深色
await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
await page.waitForTimeout(150);
await page.screenshot({ path: new URL('./shot-dark.png', import.meta.url).pathname, fullPage: false });

// 手机宽度
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => document.documentElement.dataset.theme = '');
await page.waitForTimeout(150);
await page.screenshot({ path: new URL('./shot-mobile.png', import.meta.url).pathname, fullPage: false });
const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
if (overflow) throw new Error('手机宽度出现横向滚动');

if (errors.length) throw new Error('浏览器错误:\n' + errors.join('\n'));
await browser.close();
server.close();
console.log('E2E 全部通过');

function buildBig() {
  let s = 12345;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const n = 800;
  const rooms = Array.from({ length: n }, (_, i) => 'room' + i);
  const doors = [];
  for (let k = 1; k <= 4000; k++) {
    const u = Math.floor(rand() * n), v = Math.floor(rand() * n);
    const base = Math.floor(rand() * 1e12);
    doors.push({
      id: k, from: rooms[u], to: rooms[v],
      ticks: Math.floor(rand() * 1e6), loss: Math.floor(rand() * 5),
      open: [[base, base + Math.floor(rand() * 1e9)]],
    });
  }
  return {
    until: 1e12, rooms, doors,
    pulses: [{ id: 1, room: rooms[0], tick: 0, power: 31 }],
  };
}
