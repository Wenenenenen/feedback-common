#!/usr/bin/env node
/*
 * 浏览器端冒烟 / 视觉检查（Playwright，可选工具，不属于零依赖测试）。
 * 运行：NODE_PATH=$(npm root -g) node tools/ui-check.mjs
 * 会自行启动 tools/serve.mjs，验证：自动载入样例→黄金解渲染、候选禁用/恢复、
 * 导出 JSON、导入无解夹具、file:// 内置回退、明暗截图、控制台错误。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); }
catch {
  const globalRoot = '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules';
  ({ chromium } = require(path.join(globalRoot, 'playwright')));
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8931;
const BASE = `http://127.0.0.1:${PORT}/`;
const SHOT_DIR = '/tmp/parade-shots';
fs.mkdirSync(SHOT_DIR, { recursive: true });

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  ✓ ' + name); }
  else { failures++; console.error('  ✗ ' + name + (extra ? ' :: ' + extra : '')); }
}

const server = spawn(process.execPath, [path.join(ROOT, 'tools', 'serve.mjs'), String(PORT)], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']
});
server.stdout.on('data', d => process.env.UI_VERBOSE && process.stdout.write('[serve] ' + d));
server.stderr.on('data', d => process.stderr.write('[serve-err] ' + d));

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE); if (r.ok) return; } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('server did not start');
}

const errors = [];
const browser = await chromium.launch({ headless: true });
let page = null;
try {
  await waitForServer();
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/favicon/.test(m.text())) errors.push('console.error: ' + m.text()); });

  // 1. 载入样例并自动求解
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('stat-cost')?.textContent === '3', null, { timeout: 8000 });
  check('自动 fetch samples 并求得黄金代价 3', (await page.textContent('#stat-cost')).trim() === '3');
  check('状态横幅含序列 [2, 0, 1]', (await page.textContent('#status-detail')).includes('[2, 0, 1]'));
  check('数据来源标记为 samples/parade-slots.json', (await page.textContent('#source-label')).includes('samples/parade-slots.json'));

  // 2. 渲染结构
  await page.waitForSelector('.parade-chart-svg');
  const barCount = await page.locator('.bar-mark').count();
  const closedCount = await page.locator('.closed-mark').count();
  check('SVG 占用条数量 = 3（T1 一段 gate、T2 一段 gate、T3 一段 ramp）', barCount === 3, 'got ' + barCount);
  check('停用窗标记数量 = 1（ramp [1,2)）', closedCount === 1, 'got ' + closedCount);
  check('图例含 3 队 + 停用窗', (await page.locator('#chart-legend .legend-item').count()) === 4);
  check('明细表 3 行', (await page.locator('#occupancy-tbody tr').count()) === 3);
  const selected = await page.locator('.chip--selected').count();
  check('每队一个选中芯片（共 3）', selected === 3, 'got ' + selected);
  const selectedOffsets = await page.$$eval('.team-card', cards => cards.map(c => {
    const sel = c.querySelector('.chip--selected');
    return sel ? sel.dataset.offset : null;
  }));
  check('选中芯片偏移按队序为 [2,0,1]', JSON.stringify(selectedOffsets) === JSON.stringify(['2', '0', '1']), JSON.stringify(selectedOffsets));

  // 工具提示
  await page.locator('.bar-mark').first().hover();
  await page.waitForSelector('.chart-tooltip:not([hidden])');
  const tipText = await page.textContent('.chart-tooltip');
  check('悬浮提示含队伍与实际窗', tipText.includes('队伍 #1') && tipText.includes('[2, 4)'), tipText.slice(0, 80));

  // 截图浅色
  await page.screenshot({ path: path.join(SHOT_DIR, 'parade-light.png'), fullPage: true });

  // 3. 主题切换 + 深色截图
  await page.click('#theme-toggle');
  await page.waitForTimeout(300);
  check('切换到 dark 主题', (await page.getAttribute('html', 'data-theme')) === 'dark');
  await page.screenshot({ path: path.join(SHOT_DIR, 'parade-dark.png'), fullPage: true });
  await page.click('#theme-toggle');
  await page.waitForTimeout(200);

  // 4. 禁用队1的候选 2 → 期望代价 4、序列 [3,0,1]
  await page.click('.chip[data-key="1#2"]');
  await page.waitForFunction(() => document.getElementById('stat-cost')?.textContent === '4', null, { timeout: 8000 });
  check('禁用 1#2 后重算代价 4', (await page.textContent('#stat-cost')).trim() === '4');
  check('新序列 [3, 0, 1]', (await page.textContent('#status-detail')).includes('[3, 0, 1]'));
  await page.screenshot({ path: path.join(SHOT_DIR, 'parade-disabled.png'), fullPage: true });

  // 5. 恢复
  await page.click('.chip[data-key="1#2"]');
  await page.waitForFunction(() => document.getElementById('stat-cost')?.textContent === '3', null, { timeout: 8000 });
  check('恢复 1#2 后回到代价 3', (await page.textContent('#stat-cost')).trim() === '3');

  // 6. 导出 JSON
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#btn-export-json')
  ]);
  const dlPath = await download.path();
  const exported = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  check('导出 JSON status=optimal-solution', exported.status === 'optimal-solution');
  check('导出 JSON 代价 3 与序列 [2,0,1]',
    exported.objective.totalCost === 3 &&
    JSON.stringify(exported.solution.delaySequenceByTeamId) === '[2,0,1]');
  check('导出 JSON 含通道占用与校验', !!exported.solution.channelOccupancy && exported.solution.verification.valid === true);

  // Markdown 导出
  const [mdDl] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#btn-export-md')
  ]);
  const md = fs.readFileSync(await mdDl.path(), 'utf8');
  check('Markdown 报告含黄金代价', md.includes('最小总代价 = 3') && md.includes('[2, 0, 1]'));

  // 7. 导入无解夹具
  await page.setInputFiles('#file-input', path.join(ROOT, 'tests', 'fixtures', 'no-solution.json'));
  await page.waitForSelector('#diagnosis-card:not([hidden])', { timeout: 8000 });
  await page.waitForFunction(() => document.getElementById('stat-cost')?.textContent === '无解', null, { timeout: 8000 });
  check('无解夹具：诊断卡显示', await page.isVisible('#diagnosis-card'));
  check('无解夹具：状态横幅为 bad', (await page.getAttribute('#status-banner', 'class')).includes('status-banner--bad'));
  check('无解夹具：图表空态遮罩显示', await page.isVisible('#chart-empty-overlay'));
  const diagText = await page.textContent('#diag-list');
  check('诊断内容指出队伍 #1 撞停用窗/无候选', diagText.includes('#1'), diagText.slice(0, 120));
  await page.screenshot({ path: path.join(SHOT_DIR, 'parade-no-solution.png'), fullPage: true });

  // 8. file:// 直接打开 → 内置样例回退并求解
  const filePage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  filePage.on('pageerror', e => errors.push('file-pageerror: ' + e.message));
  await filePage.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
  await filePage.waitForFunction(() => document.getElementById('stat-cost')?.textContent === '3', null, { timeout: 8000 });
  check('file:// 双击打开时内置样例回退求解成功', (await filePage.textContent('#stat-cost')).trim() === '3');
  check('file:// 来源标记为内置副本回退', (await filePage.textContent('#source-label')).includes('内置副本'));
  await filePage.close();

  // 9. 窄屏响应式截图
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  mobile.on('pageerror', e => errors.push('mobile-pageerror: ' + e.message));
  await mobile.goto(BASE, { waitUntil: 'networkidle' });
  await mobile.waitForFunction(() => document.getElementById('stat-cost')?.textContent === '3', null, { timeout: 8000 });
  await mobile.screenshot({ path: path.join(SHOT_DIR, 'parade-mobile.png'), fullPage: true });
  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('390px 宽度无横向页面溢出', overflow <= 2, 'scrollWidth diff=' + overflow);
  await mobile.close();

  check('浏览器无未捕获错误/控制台错误', errors.length === 0, errors.join(' | '));
} catch (e) {
  failures++;
  console.error('UI CHECK FATAL:', e && e.stack || e);
  try { await page.screenshot({ path: path.join(SHOT_DIR, 'parade-fatal.png'), fullPage: true }); } catch { /* ignore */ }
} finally {
  await browser.close();
  server.kill();
}

console.log('\nUI 检查失败数：' + failures);
console.log('截图目录：' + SHOT_DIR);
process.exit(failures === 0 ? 0 : 1);
