// tests/browser-smoke.js — Playwright 渲染冒烟测试
// 用法：node tests/browser-smoke.js
const path = require('path');
const fs = require('fs');
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const FILE = 'file://' + path.join(__dirname, '..', 'dist', 'index.html');
const SHOTS = path.join(__dirname, '..', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));

  await page.goto(FILE);
  await page.waitForSelector('#canvasMeta');
  await page.waitForTimeout(200);

  // 1. 示例自动渲染：统计非零
  const meta = await page.textContent('#canvasMeta');
  if (!/窗口/.test(meta)) throw new Error('示例未渲染: ' + meta);
  const blank = await page.textContent('#stBlank');
  const erase = await page.textContent('#stErase');
  console.log('meta=', meta, '| blank=', blank, 'erase=', erase);
  if (Number(erase) !== 1) throw new Error('示例擦除格应为 1，实际 ' + erase);

  // 2. 点 (3,2) 根坐标：booth 的 teal paint 经 hall[1] 引用落在该处
  const box = await page.locator('#grid').boundingBox();
  const cell = box.width / 6;
  await page.mouse.click(box.x + 3.5 * cell, box.y + 2.5 * cell);
  await page.waitForTimeout(100);
  const outcome = await page.textContent('#traceOutcome');
  const coord = await page.textContent('#traceCoord');
  console.log('trace@(3,2):', coord, '|', outcome.trim());
  if (!/着色/.test(outcome) || !/#2a7585/.test(outcome)) throw new Error('点格来源错误: ' + outcome);
  const chainTeal = await page.textContent('#traceWinner');
  if (!/hall\[1\].*booth\[1\]/.test(chainTeal.replace(/\s+/g, ''))) throw new Error('teal 获胜链错误: ' + chainTeal);

  // 3. 点擦除格 (3,1)
  await page.mouse.click(box.x + 3.5 * cell, box.y + 1.5 * cell);
  const out2 = await page.textContent('#traceOutcome');
  const winner = await page.textContent('#traceWinner');
  console.log('trace@(3,1):', (await page.textContent('#traceCoord')).trim(), '|', out2.trim());
  if (!/擦除/.test(out2)) throw new Error('擦除格判定错误: ' + out2);
  if (!/booth\[0\]/.test(winner)) throw new Error('获胜链应指向 booth[0]: ' + winner);

  // 4. 注入一份含循环+越界的数据，验证问题面板与定位
  const bad = { root: 'a', rooms: [
    { id: 'a', bounds: [0, 0, 3, 3], records: [
      { op: 'ref', room: 'b', origin: [0, 0] },
      { op: 'paint', x: 2, y: 2, w: 2, h: 1, color: '#fff' }
    ]},
    { id: 'b', bounds: [0, 0, 1, 1], records: [{ op: 'ref', room: 'a', origin: [0, 0] }] }
  ]};
  await page.evaluate((d) => {
    // 通过内部 loadData 不可见，改用文件输入的 FileReader 等价路径：dispatch DataTransfer
    const dt = new DataTransfer();
    dt.items.add(new File([JSON.stringify(d)], 'bad.json', { type: 'application/json' }));
    const input = document.getElementById('fileInput');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, bad);
  await page.waitForTimeout(200);
  const errN = await page.textContent('#errCount');
  console.log('错误数:', errN);
  if (Number(errN) < 2) throw new Error('应至少报 cycle + out-of-bounds，实际 ' + errN);
  await page.click('.tab[data-tab="errors"]');
  const firstCode = await page.textContent('.error-row .code');
  console.log('首条错误码:', firstCode);
  await page.click('.error-row .jump');
  await page.waitForTimeout(250);
  const activeTab = await page.textContent('.tab.active');
  const focused = await page.locator('.rec-row.focus').count();
  console.log('跳转后标签:', activeTab, '聚焦记录数:', focused);
  if (!/模板记录/.test(activeTab) || focused !== 1) throw new Error('错误定位失败');

  // 5. 256 窗与性能
  await page.fill('#winW', '256'); await page.fill('#winH', '256');
  await page.click('#applyWin');
  await page.waitForTimeout(150);
  console.log('256 窗 meta:', await page.textContent('#canvasMeta'));
  console.log('求值耗时:', await page.textContent('#stTime'), 'ms');

  // 6. 截图：桌面明暗（显式设置 data-theme，避免依赖切换顺序）
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, 'desktop-light.png'), fullPage: true });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, 'desktop-dark.png'), fullPage: true });

  // 7. 窄屏
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, 'phone-dark.png'), fullPage: true });
  const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
  const clientW = await page.evaluate(() => document.documentElement.clientWidth);
  console.log('窄屏 scrollWidth/clientWidth:', scrollW, clientW);
  if (scrollW > clientW) throw new Error('窄屏出现横向滚动');

  // 8. 回到示例数据，截一张正常着色的画布与点格来源树
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.click('#sampleBtn');
  await page.waitForTimeout(200);
  const sbox = await page.locator('#grid').boundingBox();
  const scell = sbox.width / 6;
  await page.mouse.click(sbox.x + 3.5 * scell, sbox.y + 1.5 * scell);
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, 'sample-trace-dark.png'), fullPage: true });

  if (errors.length) throw new Error('控制台错误: ' + errors.join(' | '));
  await browser.close();
  console.log('\n浏览器冒烟测试全部通过，截图在 shots/');
})().catch(e => { console.error(e); process.exit(1); });
