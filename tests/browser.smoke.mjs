// 浏览器冒烟测试：用 Playwright 真实打开页面，验证载入、渲染、跳转与导出。
// 运行：NODE_PATH=$(npm root -g) node tests/browser.smoke.mjs
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
// 兼容全局安装：playwright-core 可能是顶层包，也可能嵌套在 playwright/node_modules 下
let coreDir;
try { coreDir = dirname(require.resolve('playwright-core/package.json')); }
catch {
  coreDir = join(dirname(require.resolve('playwright/package.json')), 'node_modules', 'playwright-core');
}
if (!existsSync(join(coreDir, 'index.mjs'))) throw new Error('找不到 playwright-core');
const { chromium } = await import(pathToFileURL(join(coreDir, 'index.mjs')).href);
import { strict as assert } from 'node:assert';

const URL = process.env.ATLAS_URL || 'http://127.0.0.1:8123/index.html';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(URL);
await page.click('#load-sample-2');
await page.waitForSelector('#main:not([hidden])');

// 统计条出现，指令数为 7
const ops = await page.textContent('#stat-ops');
assert.equal(ops.trim(), '7');
const canvasInfo = await page.evaluate(() => {
  const c = document.querySelector('#atlas');
  const ctx = c.getContext('2d');
  const data = ctx.getImageData(0, 0, c.width, c.height).data;
  let nonBg = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) nonBg++;
  return { w: c.width, h: c.height, nonBg };
});
assert.ok(canvasInfo.nonBg > 100, '画布应已绘制内容');

// 跳到初始态，再逐步前进，位置文案变化
await page.click('#step-first');
assert.match(await page.textContent('#timeline-pos'), /初始/);
await page.click('#step-next');
assert.match(await page.textContent('#timeline-pos'), /#0/);

// 点击列表中的失败/成功行：样例全成功，改验证第 4 行（lock）
await page.evaluate(() => document.querySelector('#op-list .op-row:nth-child(3)').click());
const detail = await page.textContent('#detail');
assert.match(detail, /lock/);

// 过滤：只看 load
await page.selectOption('#filter-result', 'all');
await page.fill('#filter-id', '2');
const visible = await page.textContent('#visible-count');
assert.match(visible, /显示 2/); // id2：#1 load、#2 lock

// 清除过滤，验证导出按钮可点且触发下载
await page.fill('#filter-id', '');
const [download] = await Promise.all([
  page.waitForEvent('download'),
  page.click('#export-coords'),
]);
assert.equal(download.suggestedFilename().startsWith('atlas-coords-'), true);

const [dl2] = await Promise.all([
  page.waitForEvent('download'),
  page.click('#export-evictions'),
]);
assert.equal(dl2.suggestedFilename(), 'atlas-evictions.csv');

// LRU 面板有内容（样例最终有驻留块）
const lruRows = await page.$$eval('#lru-list .lru-row', (els) => els.length);
assert.ok(lruRows >= 1, 'LRU 面板应至少有一个驻留块');

// 键盘左右切换
const posBefore = await page.textContent('#timeline-pos');
await page.keyboard.press('ArrowLeft');
const posAfter = await page.textContent('#timeline-pos');
assert.notEqual(posAfter, posBefore);

assert.equal(errors.length, 0, '页面报错：\n' + errors.join('\n'));
await browser.close();
console.log('✓ 浏览器冒烟测试通过：载入、Canvas 渲染、跳转、过滤、导出、键盘均正常，无控制台错误');
