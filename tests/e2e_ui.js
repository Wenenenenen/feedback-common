/* 端到端：真实浏览器中加载 index.html，走导入→求解→编辑→回看→导出全流程 */
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const URL = 'file://' + path.join(ROOT, 'index.html');

(async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto(URL);

  // 1. 加载样例（file:// 下 fetch 可能被拦，用文件选择器兜底）
  const fileInput = page.locator('#fileInput');
  await fileInput.setInputFiles(path.join(ROOT, 'samples', 'region-palette.json'));
  await page.waitForTimeout(200);
  const banner = page.locator('#banner');
  const bannerText = await banner.textContent();
  if (!/导入成功/.test(bannerText)) throw new Error('导入未成功: ' + bannerText);
  console.log('✓ 导入成功，banner:', bannerText.trim().slice(0, 80));

  // 2. 元信息标签
  const meta = await page.locator('#meta').textContent();
  ['2 页', '3 标签', '2 邻接', '3 色', '2 袋', '分袋合法'].forEach(t => {
    if (!meta.includes(t)) throw new Error('元信息缺少 ' + t + ': ' + meta);
  });
  console.log('✓ 元信息与分袋合法性展示正确');

  // 3. 求解
  await page.click('#solveBtn');
  await page.waitForFunction(() => /求解成功/.test(document.getElementById('banner').textContent), { timeout: 15000 });
  const solveBanner = await banner.textContent();
  console.log('✓ 求解成功:', solveBanner.match(/目标值（[^】]*）= <b>[\d,]+/)?.[0] || solveBanner.trim().slice(0, 100));

  // 4. 画布已渲染（非空像素）
  const canvasInfo = await page.evaluate(() => {
    const c = document.getElementById('pageCanvas');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let nonEmpty = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] !== 0) nonEmpty++;
    return { w: c.width, h: c.height, nonEmpty };
  });
  if (canvasInfo.nonEmpty === 0) throw new Error('画布为空');
  console.log('✓ 第 1 页画布已渲染，非背景像素', canvasInfo.nonEmpty);

  // 5. 切页
  await page.getByRole('button', { name: '第 2 页' }).click();
  await page.waitForTimeout(100);
  const canvas2 = await page.evaluate(() => {
    const c = document.getElementById('pageCanvas');
    return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v !== 0);
  });
  if (!canvas2) throw new Error('第 2 页画布为空');
  console.log('✓ 跨页切换渲染正常');

  // 6. 邻接表阈值编辑 + 越页来源高亮
  await page.click('.tab2[data-tab="edges"]');
  const edgeRows = await page.locator('#edgeTable tbody tr').count();
  if (edgeRows !== 2) throw new Error('邻接行数应为 2，实际 ' + edgeRows);
  const firstThreshold = page.locator('#edgeTable tbody input').first();
  await firstThreshold.fill('999999');
  await firstThreshold.dispatchEvent('change');
  console.log('✓ 邻接阈值可编辑');

  // 高亮边
  await page.locator('#edgeTable .mini').first().click();
  await page.waitForTimeout(100);
  const hlInfo = await page.locator('#canvasInfo').textContent();
  if (!/高亮邻接边/.test(hlInfo)) throw new Error('邻接高亮未生效: ' + hlInfo);
  console.log('✓ 邻接接触像素高亮与越页来源入口正常');

  // 7. 高阈值导致无解，且不覆盖上次结果
  await page.click('#solveBtn');
  await page.waitForFunction(() => /约束无解/.test(document.getElementById('banner').textContent), { timeout: 15000 });
  const historyCount = await page.locator('.hist').count();
  if (historyCount !== 1) throw new Error('无解时不应新增历史，当前历史条目 ' + historyCount);
  console.log('✓ 约束无解被识别且上次有效结果保留（历史仍为 1 条）');

  // 8. 锁色：把标签 1 锁到色号 2，重新求解
  await page.click('.tab2[data-tab="labels"]');
  const lockSel = page.locator('#labelTable tbody select').first();
  await lockSel.selectOption({ index: 3 }); // 第 0 项是"不锁定"，index 3 = 色号 2
  // 恢复阈值：回到邻接面板把阈值改回 1000
  await page.click('.tab2[data-tab="edges"]');
  await page.locator('#edgeTable tbody input').first().fill('1000');
  await page.locator('#edgeTable tbody input').first().dispatchEvent('change');
  await page.click('#solveBtn');
  await page.waitForFunction(() => /求解成功/.test(document.getElementById('banner').textContent), { timeout: 15000 });
  const lockOk = await page.evaluate(() => {
    // 标签表第一行结果色应显示色号 2
    const row = document.querySelector('#labelTable tbody tr');
    return row.textContent.includes('色号 2');
  });
  if (!lockOk) throw new Error('锁色未生效');
  const historyCount2 = await page.locator('.hist').count();
  if (historyCount2 !== 2) throw new Error('成功求解应新增历史，当前 ' + historyCount2);
  console.log('✓ 锁色生效，第二次成功求解进入历史（2 条）');

  // 9. 历史回看：点历史 #1，画布切换，再回当前
  await page.click('.tab2[data-tab="history"]');
  await page.getByRole('button', { name: /历史 #1/ }).click();
  await page.waitForTimeout(100);
  const warnVisible = await page.locator('.hint.warn').isVisible();
  if (!warnVisible) throw new Error('回看提示未出现');
  const histCanvas = await page.evaluate(() => {
    const c = document.getElementById('pageCanvas');
    return c.getContext('2d').getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v !== 0);
  });
  if (!histCanvas) throw new Error('回看快照画布为空');
  await page.getByRole('button', { name: '回到当前结果' }).click();
  await page.waitForTimeout(100);
  console.log('✓ 历史回看与返回当前结果正常');

  // 10. 导出：拦截下载
  const downloads = [];
  page.on('download', d => downloads.push(d.suggestedFilename()));
  await page.click('#exportCsvBtn');
  await page.click('#exportPageBtn');
  await page.waitForTimeout(300);
  if (!downloads.includes('color-table.csv')) throw new Error('CSV 导出未触发: ' + downloads);
  if (!downloads.some(n => /^page-.*\.png$/.test(n))) throw new Error('PNG 导出未触发: ' + downloads);
  console.log('✓ 导出触发:', downloads.join(', '));

  // 11. 分袋无效场景
  const badJson = JSON.stringify({
    pages: [[[1, 2], [3, 0]]],
    palette: [[0, 0, 0], [1, 1, 1]],
    bags: [[1], [2], [3]], tree_edges: [[0, 1], [1, 2]]
  });
  const badPath = path.join(ROOT, 'tests', '_tmp_bad.json');
  fs.writeFileSync(badPath, badJson);
  await fileInput.setInputFiles(badPath);
  await page.waitForTimeout(200);
  const badBanner = await banner.textContent();
  if (!/分袋无效/.test(badBanner) || !/邻接边/.test(badBanner)) throw new Error('分袋无效未正确报告: ' + badBanner);
  fs.unlinkSync(badPath);
  console.log('✓ 分袋无效与求解失败区分展示');

  // 12. 无效输入（坏 JSON 结构）
  const badInputPath = path.join(ROOT, 'tests', '_tmp_badinput.json');
  fs.writeFileSync(badInputPath, JSON.stringify({ pages: 'oops' }));
  await fileInput.setInputFiles(badInputPath);
  await page.waitForTimeout(200);
  if (!/输入校验失败/.test(await banner.textContent())) throw new Error('输入校验失败未报告');
  fs.unlinkSync(badInputPath);
  console.log('✓ 输入校验失败独立报告');

  if (errors.length) throw new Error('浏览器报错: ' + errors.join(' | '));
  await browser.close();
  console.log('\n全部端到端检查通过，无控制台错误');
})().catch(e => { console.error('E2E 失败:', e); process.exit(1); });
