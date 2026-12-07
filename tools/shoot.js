/* 真实浏览器渲染检查：截图 + 控制台/页面错误收集 */
const path = require('path');
const { chromium } = require(path.join(process.env.HOME, '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));

const FILE = 'file://' + path.join(__dirname, '..', 'dist', 'index.html');
const OUT = path.join(__dirname, '..', 'test', 'shots');
const fs = require('fs');
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const views = [
    { name: 'desktop-dark', w: 1280, h: 1400, theme: 'dark' },
    { name: 'desktop-light', w: 1280, h: 1400, theme: 'light' },
    { name: 'phone-dark', w: 390, h: 1500, theme: 'dark' },
  ];
  for (const v of views) {
    const ctx = await browser.newContext({
      viewport: { width: v.w, height: v.h },
      colorScheme: v.theme === 'dark' ? 'dark' : 'light',
    });
    const page = await ctx.newPage();
    page.on('console', m => { if (m.type() === 'error') errors.push(`[${v.name}] console: ${m.text()}`); });
    page.on('pageerror', e => errors.push(`[${v.name}] pageerror: ${e.message}`));
    await page.goto(FILE);
    await page.waitForTimeout(400);
    if (v.theme === 'light') await page.click('#themeBtn');
    await page.waitForTimeout(300);
    // 滚到底部触发完整渲染
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(200);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(OUT, v.name + '.png'), fullPage: true });

    // 功能性探测
    const info = await page.evaluate(() => ({
      tableRows: document.querySelectorAll('#tableBody tr').length,
      meta: document.getElementById('tlMeta').innerText,
      canvasW: document.getElementById('timeline').width,
      canvasH: document.getElementById('timeline').height,
      inspector: document.getElementById('blockKv').children.length,
      trackCards: document.querySelectorAll('.track-card').length,
      bodyScrollW: document.documentElement.scrollWidth,
      winInner: window.innerWidth,
    }));
    console.log(v.name, JSON.stringify(info));
    await ctx.close();
  }
  // 交互：点击时间线中部选块、翻页、改参数
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1200 }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push('interact pageerror: ' + e.message));
  await page.goto(FILE);
  await page.waitForTimeout(300);
  await page.click('#timeline', { position: { x: 500, y: 120 } });
  await page.fill('#pBlock', '240');
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => ({
    blockVal: document.getElementById('pBlock').value,
    meta: document.getElementById('tlMeta').innerText,
    rows: document.querySelectorAll('#tableBody tr').length,
  }));
  console.log('after block=240:', JSON.stringify(after));
  await page.screenshot({ path: path.join(OUT, 'interact.png'), fullPage: true });
  await ctx.close();

  await browser.close();
  if (errors.length) { console.error('ERRORS:\n' + errors.join('\n')); process.exit(1); }
  console.log('No console/page errors.');
})();
