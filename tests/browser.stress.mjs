// 浏览器端 2 万条压力 + 视觉截图。运行：NODE_PATH=$(npm root -g) node tests/browser.stress.mjs
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
const require = createRequire(import.meta.url);
let coreDir;
try { coreDir = dirname(require.resolve('playwright-core/package.json')); }
catch { coreDir = join(dirname(require.resolve('playwright/package.json')), 'node_modules', 'playwright-core'); }
if (!existsSync(join(coreDir, 'index.mjs'))) throw new Error('找不到 playwright-core');
const { chromium } = await import(pathToFileURL(join(coreDir, 'index.mjs')).href);
import { strict as assert } from 'node:assert';

// 生成 2 万条混合指令（与 Node 压测同种子、同分布）
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261206);
const ri = (n) => Math.floor(rand() * n);
const ops = [];
const live = [];
let nextId = 1;
for (let i = 0; i < 20000; i++) {
  const r = rand();
  if (r < 0.55 || live.length === 0) {
    const roll = rand();
    const size = roll < 0.6 ? { w: 1 + ri(4), h: 1 + ri(4) }
      : roll < 0.9 ? { w: 2 + ri(10), h: 2 + ri(10) }
      : { w: 8 + ri(20), h: 8 + ri(20) };
    ops.push({ op: 'load', id: nextId, ...size });
    live.push(nextId); nextId++;
  } else if (r < 0.75) {
    ops.push({ op: 'touch', id: live[ri(live.length)] });
  } else if (r < 0.88) {
    ops.push({ op: 'lock', id: live[ri(live.length)], on: rand() < 0.7 });
  } else {
    const id = live.splice(ri(live.length), 1)[0];
    ops.push({ op: 'remove', id });
  }
}
const payload = JSON.stringify({ width: 64, height: 64, ops });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://127.0.0.1:8123/index.html');

// 通过页面内 fetch 不可行（本地无此文件），改用 setInputFiles 不可行（无文件），
// 直接在页面上下文注入 File 并触发 change 事件
await page.evaluate((json) => {
  const file = new File([json], 'stress.json', { type: 'application/json' });
  const dt = new DataTransfer();
  dt.items.add(file);
  const input = document.querySelector('#file-input');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}, payload);

const t0 = Date.now();
await page.waitForSelector('#main:not([hidden])', { timeout: 60000 });
const elapsed = Date.now() - t0;

const stats = await page.evaluate(() => ({
  ops: document.querySelector('#stat-ops').textContent.trim(),
  resident: document.querySelector('#stat-resident').textContent.trim(),
  lruRows: document.querySelectorAll('#lru-list .lru-row').length,
  opRows: document.querySelectorAll('#op-list .op-row').length,
}));
assert.equal(stats.ops, '20000');
assert.ok(stats.lruRows > 0);

// 跳到一条淘汰指令，验证幽灵块与详情
const evictIndex = await page.evaluate(() => {
  // 暴露在 window 上不方便，改用过滤后选第一条
  document.querySelector('#filter-result').value = 'evict';
  document.querySelector('#filter-result').dispatchEvent(new Event('change'));
  const row = document.querySelector('#op-list .op-row');
  if (row) row.click();
  return row ? row.dataset.index : null;
});
assert.ok(evictIndex !== null);
await page.waitForTimeout(100);
const detail = await page.textContent('#detail');
assert.match(detail, /淘汰/);

await page.screenshot({ path: 'tests/screenshot-evict.png' });

// 再截一张普通直放态
await page.evaluate(() => {
  document.querySelector('#filter-result').value = 'all';
  document.querySelector('#filter-result').dispatchEvent(new Event('change'));
  document.querySelector('#op-list .op-row').click();
});
await page.waitForTimeout(100);
await page.screenshot({ path: 'tests/screenshot-main.png' });

assert.equal(errors.length, 0, errors.join('\n'));
await browser.close();
console.log(`✓ 浏览器 2 万条压测通过：载入+首屏 ${elapsed}ms，统计=${JSON.stringify(stats)}，无报错`);
console.log('  截图：tests/screenshot-main.png、tests/screenshot-evict.png');
