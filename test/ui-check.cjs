/*
 * 浏览器端 UI 冒烟 / 交互 / 导出验证（Playwright + 本机 Chromium）。
 * 前置：在仓库根目录运行 `python3 -m http.server 8123`（脚本默认访问 127.0.0.1:8123）。
 * 运行：node test/ui-check.cjs
 */
'use strict';
const path = require('path');
const fs = require('fs');

const SHOTS = path.join(__dirname, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (e) {
  ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));
}
const CHROME_CANDIDATES = [
  '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
  '/home/wendy/.cache/ms-playwright/chromium-1200/chrome-linux/chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'
];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || null;

const BASE = process.env.CE_BASE || 'http://127.0.0.1:8123';
const ROOT = path.join(__dirname, '..');

const failures = [];
function assert(cond, msg) {
  if (cond) { console.log('  ✓ ' + msg); }
  else { failures.push(msg); console.error('  ✗ ' + msg); }
}

function buildBigScenario() {
  const sample = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'coast-energy.json'), 'utf8'));
  const big = JSON.parse(JSON.stringify(sample));
  big.capacity = 128;
  big.start = { speed: 1, charge: 128 };
  big.finish = { minSpeed: 1, maxSpeed: 16, minCharge: 0 };
  big.segments = [];
  for (let i = 0; i < 1200; i++) {
    const modes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((s) => ({
      speed: s, spend: (s * 7 + i) % 129, regen: (s * 13 + i) % 8
    }));
    modes[0] = { speed: 1, spend: 0, regen: 0 };
    big.segments.push({ dist: (i % 1000000) + 1, rise: 16, fall: 16, modes });
  }
  return big;
}

(async () => {
  const browser = await chromium.launch({
    executablePath: CHROME || undefined,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource|net::|coast-energy\.json/.test(m.text())) {
      pageErrors.push('console.error: ' + m.text());
    }
  });

  console.log('\n[UI 1] 初始加载（fetch 样例）');
  await page.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
  await page.waitForSelector('.result-banner.ok', { timeout: 10000 });
  assert((await page.textContent('.brand-text h1')).includes('分段配速规划器'), '标题渲染');
  const frac = (await page.textContent('.metric-value.fraction')) || '';
  assert(frac.includes('14/3'), '精确总时间指标显示 14/3（实际：' + frac.trim() + '）');
  const chips = await page.$$eval('#segmentTbody .gear-chip', (els) => els.map((e) => e.textContent.trim()));
  assert(JSON.stringify(chips) === JSON.stringify(['3', '2', '3']), '表格档位序列 [3,2,3]（实际 ' + chips.join(',') + '）');
  const meta = await page.textContent('#sourceMetaText');
  assert(meta.includes('samples/coast-energy.json') && meta.includes('3 段'), '来源元信息：' + meta.trim());
  const svgCount = await page.locator('.chart-host svg').count();
  assert(svgCount === 2, '两张图表 SVG 均渲染（' + svgCount + '）');
  const rowCount = await page.locator('#segmentTbody tr[data-i]').count();
  assert(rowCount === 3, '表格 3 行（' + rowCount + '）');
  await page.screenshot({ path: path.join(SHOTS, '01-light-desktop.png'), fullPage: true });

  console.log('\n[UI 2] 图表悬停联动 tooltip');
  await page.locator('#batteryChartHost').scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  const bBox = await page.locator('#batteryChartHost svg').boundingBox();
  await page.mouse.move(bBox.x + bBox.width * 0.62, bBox.y + bBox.height * 0.55);
  await page.waitForTimeout(250);
  assert(await page.locator('#chartTooltip').isVisible(), 'tooltip 可见');
  const tip = (await page.textContent('#chartTooltip')) || '';
  assert(tip.includes('电量') && tip.includes('段时间'), 'tooltip 含电量与段时间');
  const crossVisible = await page.locator('#chB').isVisible();
  assert(crossVisible, '电量图十字线显示');
  await page.screenshot({ path: path.join(SHOTS, '02-hover-tooltip.png') });

  console.log('\n[UI 3] 深色主题');
  await page.click('#themeToggle');
  await page.waitForTimeout(250);
  const theme = await page.getAttribute('html', 'data-theme');
  assert(theme === 'dark', '切换到 dark（' + theme + '）');
  await page.screenshot({ path: path.join(SHOTS, '03-dark-desktop.png'), fullPage: true });
  await page.click('#themeToggle');
  await page.waitForTimeout(150);

  console.log('\n[UI 4] 起步电量改为 0 -> 无解');
  await page.fill('#startCharge', '0');
  await page.waitForSelector('.result-banner.bad', { timeout: 6000 });
  const bad = (await page.textContent('.result-banner.bad')) || '';
  assert(bad.includes('无解'), '显示无解横幅');
  assert(await page.locator('#chartsCard').isHidden(), '无解时图表隐藏');
  assert(await page.locator('#exportCard').isHidden(), '无解时导出卡隐藏');
  await page.screenshot({ path: path.join(SHOTS, '04-no-solution.png'), fullPage: true });

  console.log('\n[UI 5] 恢复起步电量 3 -> 最优恢复');
  await page.fill('#startCharge', '3');
  await page.waitForSelector('.result-banner.ok', { timeout: 6000 });
  assert((await page.textContent('.metric-value.fraction') || '').includes('14/3'), '恢复后重新得到 14/3');

  console.log('\n[UI 6] 文件导入 samples/coast-energy.json');
  await page.setInputFiles('#fileInput', path.join(ROOT, 'samples', 'coast-energy.json'));
  await page.waitForSelector('.result-banner.ok', { timeout: 6000 });
  const meta2 = await page.textContent('#sourceMetaText');
  assert(meta2.includes('coast-energy.json'), '导入后来源更新：' + meta2.trim());

  console.log('\n[UI 7] 导出 JSON / CSV');
  const [dlJson] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.click('#exportJsonBtn')]);
  const jsonPath = path.join(SHOTS, 'export-plan.json');
  await dlJson.saveAs(jsonPath);
  const exported = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert(JSON.stringify(exported.gears) === '[3,2,3]', '导出 JSON gears=[3,2,3]');
  assert(exported.objective.totalTimeExact === '14/3', '导出 JSON 精确总时间 14/3');
  assert(exported.segments.length === 3 && exported.segments[0].chargeBefore === 3, '导出含分段与电量轨迹');
  const [dlCsv] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.click('#exportCsvBtn')]);
  const csvPath = path.join(SHOTS, 'export-plan.csv');
  await dlCsv.saveAs(csvPath);
  const csv = fs.readFileSync(csvPath, 'utf8');
  assert(csv.includes('14/3') && csv.includes('精确总时间') && csv.includes('段时间(精确)'), 'CSV 含表头、精确总时间 14/3 与汇总');
  assert(csv.split('\r\n').length >= 5, 'CSV 行数正确（表头+3段+汇总）');

  console.log('\n[UI 8] 移动端视口');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(SHOTS, '05-mobile.png'), fullPage: true });
  const layoutOk = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
  assert(layoutOk, '390px 宽度无横向溢出');

  console.log('\n[UI 9] 1200 段大文件导入与渲染');
  const bigPath = path.join(__dirname, 'big-1200.json');
  fs.writeFileSync(bigPath, JSON.stringify(buildBigScenario()));
  await page.setViewportSize({ width: 1440, height: 1000 });
  const t0 = Date.now();
  await page.setInputFiles('#fileInput', bigPath);
  await page.waitForFunction(() => {
    const b = document.querySelector('.count-badge');
    return b && b.textContent === '1200 段' && document.querySelectorAll('#segmentTbody tr[data-i]').length === 1200;
  }, { timeout: 20000 });
  await page.waitForSelector('.result-banner.ok', { timeout: 20000 });
  const uiMs = Date.now() - t0;
  const bigFrac = (await page.textContent('.metric-value.fraction')) || '';
  const bigSvgPaths = await page.locator('#batteryChartHost svg path').count();
  assert(bigFrac.length > 0, '1200 段求解完成，总时间分数：' + bigFrac.trim() + '（UI 端到端 ' + uiMs + 'ms）');
  assert(bigSvgPaths >= 2, '大图路径已绘制（path 数 ' + bigSvgPaths + '）');
  await page.locator('#chartsCard').scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOTS, '06-big1200.png'), fullPage: false });
  fs.unlinkSync(bigPath);

  console.log('\n[UI 10] file:// 直接打开（内置样例回退）');
  const filePage = await context.newPage();
  const fileErrors = [];
  filePage.on('pageerror', (e) => fileErrors.push(e.message));
  await filePage.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
  await filePage.waitForSelector('.result-banner.ok', { timeout: 8000 });
  const fileFrac = (await filePage.textContent('.metric-value.fraction')) || '';
  assert(fileFrac.includes('14/3'), 'file:// 下内置样例回退求解成功：' + fileFrac.trim());
  assert(fileErrors.length === 0, 'file:// 无页面异常：' + fileErrors.join('; '));
  await filePage.close();

  assert(pageErrors.length === 0, '主页面无未捕获异常' + (pageErrors.length ? '：\n    ' + pageErrors.join('\n    ') : ''));

  await browser.close();

  console.log('\n截图与导出位于 test/shots/');
  if (failures.length) {
    console.error('\nUI 检查失败 ' + failures.length + ' 项：\n - ' + failures.join('\n - '));
    process.exit(1);
  }
  console.log('UI 检查全部通过。');
})().catch((e) => { console.error(e); process.exit(1); });
