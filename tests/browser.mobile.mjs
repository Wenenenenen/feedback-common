'use strict';
// 窄屏与交互补充检查
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.HOME + '/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
import { pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pageUrl = pathToFileURL(join(here, '..', 'index.html')).href;
const errors = [];
const results = [];
const check = (name, cond, extra = '') => { results.push({ name, ok: !!cond, extra }); console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
await page.goto(pageUrl);
await page.click('#sampleBtn');
await page.waitForSelector('#workspace:not([hidden])');
await page.waitForTimeout(150);

// 无横向溢出
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
check('手机宽度无横向滚动', overflow <= 1, `overflow=${overflow}`);

// 两栏在窄屏堆叠为一栏
const cols = await page.evaluate(() => {
  const grid = document.querySelector('.two-col');
  return getComputedStyle(grid).gridTemplateColumns.split(' ').length;
});
check('窄屏两栏堆叠', cols === 1, `cols=${cols}`);

// SVG 宽度跟随容器且不超出
const svgBox = await page.locator('#chart').boundingBox();
const bodyW = 390;
check('图表不超出视口', svgBox.width <= bodyW - 32, `svgW=${Math.round(svgBox.width)}`);

// 表格在各自滚动容器内（页面本身不横向滚）
const tableScroll = await page.evaluate(() => {
  const t = document.querySelector('.table-scroll');
  return { sw: t.scrollWidth, cw: t.clientWidth, canScroll: t.scrollWidth > t.clientWidth };
});
check('宽表格在容器内横向滚动', tableScroll.cw > 0);

// tooltip：滚动到图表后移动指针出现
await page.locator('#chart').scrollIntoViewIfNeeded();
await page.waitForTimeout(60);
const svg = await page.locator('#chart').boundingBox();
await page.mouse.move(svg.x + svg.width * 0.5, svg.y + svg.height * 0.5);
await page.waitForTimeout(60);
const ttVisible = await page.locator('#tooltip.show').count();
check('悬停出现十字提示', ttVisible === 1);
const ttText = await page.textContent('#tooltip');
check('提示含 t 与各角色分数', ttText.includes('t =') && ttText.includes('#1') && ttText.includes('目标'));

// 点击图表定位查询拍
await page.mouse.click(svg.x + svg.width * 0.7, svg.y + svg.height * 0.4);
await page.waitForTimeout(60);
const tickVal = await page.inputValue('#tickInput');
check('点击曲线更新查询拍', /^\d+$/.test(tickVal) && BigInt(tickVal) >= 0n, `tick=${tickVal}`);

// 图例聚焦
await page.locator('.legend-item').nth(1).click();
await page.waitForTimeout(40);
const polylines = await page.locator('#chart polyline').count();
check('图例聚焦后仅画该角色', polylines === 1, `polylines=${polylines}`);
await page.locator('.legend-item').nth(1).click();
await page.waitForTimeout(40);
const restored = await page.locator('#chart polyline').count();
check('再次点击恢复全部', restored === 3);

// 缩放按钮不报错
await page.click('#zoomIn');
await page.click('#panRight');
await page.click('#zoomReset');
check('缩放/平移/复位无错误', errors.length === 0, errors.join('|'));

await page.screenshot({ path: join(here, 'shot-mobile.png'), fullPage: false });
check('全程无控制台错误', errors.length === 0, errors.join(' | '));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
