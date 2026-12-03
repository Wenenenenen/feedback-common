'use strict';
/* 页面端到端实测：Playwright + 本机静态服务器。 */
const path = require('path');
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const BASE = process.env.CC_BASE || 'http://127.0.0.1:8231/index.html';
const SHOTS = '/tmp/cc-shots';
const SAMPLE = path.join(__dirname, '..', 'samples', 'collision-channels.json');

const errors = [];
function assert(cond, msg) {
  if (!cond) { errors.push(msg); console.error('  ✗ ' + msg); }
  else console.log('  ✓ ' + msg);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.result-banner', { timeout: 10000 });
  await page.waitForTimeout(300);

  // 1. 首屏样例最优 = #2
  let banner = await page.textContent('.result-banner h2');
  assert(/启用 1 条通道/.test(banner), '首屏横幅显示 1 条通道（实际：' + banner.trim() + '）');
  const mainMetric = await page.textContent('.metric .m-value.accent');
  assert(mainMetric.trim() === '1', '第一指标=1（实际 ' + mainMetric.trim() + '）');
  const seq = await page.textContent('.metric:nth-child(3) .seq-chips');
  assert(seq.replace(/\s+/g, '').includes('#2'), '序列含 #2（实际 ' + seq.trim() + '）');
  const rackPick0 = await page.textContent('.rack-cell[data-slot="0"] .rack-pick');
  assert(rackPick0.trim() === '#2', '机架槽0显示最优 #2（实际 ' + rackPick0.trim() + '）');
  const tplRows = await page.$$eval('.tpl-row', els => els.length);
  assert(tplRows === 3, '模板列表渲染 3 行（实际 ' + tplRows + '）');
  await page.screenshot({ path: SHOTS + '/01-desktop-light.png', fullPage: true });

  // 2. 展开第 1 对必报覆盖
  await page.click('[data-act="toggle-req"][data-i="0"]');
  await page.waitForSelector('#req-row-0 .cover-detail:not([hidden])');
  const candText = await page.textContent('#req-row-0 .cand-table-wrap');
  assert(candText.includes('#1') && candText.includes('#2'), '第1对展开列出候选 #1 #2');
  await page.click('[data-act="toggle-req"][data-i="0"]'); // 收起

  // 3. 锁定 #1 → 最优 [#1,#3]
  await page.click('[data-act="toggle-lock"][data-id="1"]');
  await page.waitForFunction(() => document.querySelector('.result-banner h2') &&
    /启用 2 条通道/.test(document.querySelector('.result-banner h2').textContent));
  const seq2 = await page.textContent('.metric:nth-child(3) .seq-chips');
  assert(seq2.replace(/\s+/g, '') === '#1#3', '锁定#1后序列 [#1,#3]（实际 ' + seq2.replace(/\s+/g, '') + '）');
  const cost2 = await page.textContent('.metric:nth-child(2) .m-value');
  assert(cost2.trim() === '1', '锁定#1后总代价=1（实际 ' + cost2.trim() + '）');
  assert(await page.$('.channel-card.is-locked') !== null, '锁定通道卡片有锁定样式');
  await page.screenshot({ path: SHOTS + '/02-locked-1.png', fullPage: true });

  // 4. 再锁 #2 → 槽0双锁冲突
  await page.click('[data-act="toggle-lock"][data-id="2"]');
  await page.waitForSelector('.banner-conflict', { timeout: 5000 });
  const conflictTitle = await page.textContent('.issue-card .issue-title');
  assert(/槽位 0/.test(conflictTitle), '冲突标题指出槽位 0（实际：' + conflictTitle.trim() + '）');
  const conflictMsg = await page.textContent('.issue-card .issue-msg');
  assert(conflictMsg.includes('#1') && conflictMsg.includes('#2'), '冲突原因列出 #1 #2');
  const conflictButtons = await page.$$eval('.issue-card [data-act="unlock"]', els => els.map(e => e.getAttribute('data-id')));
  assert(conflictButtons.includes('1') && conflictButtons.includes('2'), '冲突卡提供两个解除按钮');
  await page.screenshot({ path: SHOTS + '/03-lock-conflict.png', fullPage: true });

  // 5. 从冲突卡解除 #2 → 回到 [#1,#3]
  await page.click('.issue-card [data-act="unlock"][data-id="2"]');
  await page.waitForSelector('.banner-ok', { timeout: 5000 });
  const seq3 = await page.textContent('.metric:nth-child(3) .seq-chips');
  assert(seq3.replace(/\s+/g, '') === '#1#3', '解除#2后恢复 [#1,#3]（实际 ' + seq3.replace(/\s+/g, '') + '）');

  // 6. 粘贴“槽位互斥无解”数据 → unsat 诊断
  await page.click('#pasteBtn');
  await page.waitForSelector('#pasteOverlay:not([hidden])');
  await page.fill('#pasteText', JSON.stringify({
    allowed: [['A', 'X'], ['B', 'X'], ['C', 'Z']],
    required: [['A', 'X'], ['B', 'X']],
    templates: [
      { id: 1, slot: 0, from: ['A'], to: ['X'], cost: 1 },
      { id: 2, slot: 0, from: ['B'], to: ['X'], cost: 1 },
      { id: 3, slot: 1, from: ['C'], to: ['Z'], cost: 0 }
    ],
    locked: []
  }));
  await page.click('#pasteSubmit');
  await page.waitForSelector('.banner-unsat', { timeout: 5000 });
  const unsatTitle = await page.textContent('.banner-unsat h2');
  assert(/没有可行配置/.test(unsatTitle), '槽位互斥场景显示无解横幅');
  const diag1 = await page.textContent('#diag-row-1');
  assert(diag1.includes('槽位 0') && diag1.includes('#2') && diag1.includes('#1'), '无解诊断归因槽位互斥');
  await page.screenshot({ path: SHOTS + '/04-unsat-contention.png', fullPage: true });

  // 7. 再粘贴“越权模板”数据并锁定 #1 → locked-illegal 冲突优先于求解
  await page.click('#pasteBtn');
  await page.waitForSelector('#pasteOverlay:not([hidden])');
  await page.fill('#pasteText', JSON.stringify({
    allowed: [['A', 'X']],
    required: [['A', 'X']],
    templates: [
      { id: 1, slot: 0, from: ['A'], to: ['X', 'Y'], cost: 1 },
      { id: 2, slot: 1, from: ['A'], to: ['X'], cost: 2 }
    ],
    locked: []
  }));
  await page.click('#pasteSubmit');
  await page.waitForSelector('.banner-ok', { timeout: 5000 }); // #2 单独合法覆盖
  await page.click('[data-act="toggle-lock"][data-id="1"]');
  await page.waitForSelector('.banner-conflict', { timeout: 5000 });
  const ilMsg = await page.textContent('.issue-card .issue-msg');
  assert(ilMsg.includes('A → Y') && ilMsg.includes('许可表'), '越权锁定冲突列出表外对 A→Y');
  await page.screenshot({ path: SHOTS + '/05-illegal-lock.png', fullPage: true });

  // 8. 文件导入样例 → 重置为样例最优 [#2]，锁定清空
  await page.setInputFiles('#fileInput', SAMPLE);
  await page.waitForFunction(() => {
    const h = document.querySelector('.result-banner h2');
    return h && /启用 1 条通道/.test(h.textContent);
  }, { timeout: 5000 });
  const seq4 = await page.textContent('.metric:nth-child(3) .seq-chips');
  assert(seq4.replace(/\s+/g, '') === '#2', '文件导入样例后回到 [#2]');
  const lockPressed = await page.$eval('[data-act="toggle-lock"][data-id="1"]', b => b.getAttribute('aria-pressed'));
  assert(lockPressed === 'false', '导入后锁定状态重置');

  // 9. 筛选与搜索
  await page.click('[data-act="set-filter"][data-f="illegal"]');
  assert((await page.$$('.tpl-row')).length === 0, '样例无越权模板，越权筛选为空状态');
  await page.click('[data-act="set-filter"][data-f="all"]');
  await page.fill('#tplSearch', '吊篮');
  await page.waitForTimeout(150);
  const searchRows = await page.$$eval('.tpl-row', els => els.map(e => e.getAttribute('data-id')));
  assert(searchRows.join(',') === '2,3', '搜索“吊篮”命中 #2 #3（实际 ' + searchRows.join(',') + '）');
  await page.fill('#tplSearch', '');

  // 10. 槽位机架点击筛选
  await page.click('.rack-cell[data-slot="1"]');
  await page.waitForTimeout(150);
  const slotRows = await page.$$eval('.tpl-row', els => els.map(e => e.getAttribute('data-id')));
  assert(slotRows.join(',') === '3', '点击槽1机架筛选出 #3（实际 ' + slotRows.join(',') + '）');
  await page.click('.filter-chips .filter-chip.active[data-f="all"]'); // 槽位筛选 chip 的清除按钮
  await page.waitForTimeout(100);

  // 11. 主题切换 + 深色截图
  await page.click('#themeBtn');
  await page.waitForTimeout(200);
  assert(await page.evaluate(() => document.documentElement.dataset.theme) === 'dark', '主题切到 dark');
  await page.screenshot({ path: SHOTS + '/06-desktop-dark.png', fullPage: true });

  // 12. 复制按钮不报错（剪贴板在 headless 可能拒绝，有兜底）
  await page.click('[data-act="copy-json"]');
  await page.waitForTimeout(300);

  await context.close();

  // 13. 移动端 + 深色系统偏好
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true });
  const mp = await mctx.newPage();
  const merrors = [];
  mp.on('pageerror', e => merrors.push(e.message));
  await mp.goto(BASE, { waitUntil: 'domcontentloaded' });
  await mp.waitForSelector('.result-banner', { timeout: 10000 });
  await mp.waitForTimeout(400);
  const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 2, '390px 宽度无横向页面滚动（溢出 ' + overflow + 'px）');
  await mp.screenshot({ path: SHOTS + '/07-mobile-dark.png', fullPage: true });
  // 展开模板行检查详情不溢出
  await mp.click('[data-act="toggle-tpl"][data-id="2"]');
  await mp.waitForSelector('.tpl-row.open .tpl-detail:not([hidden])');
  await mp.screenshot({ path: SHOTS + '/08-mobile-tpl-open.png', fullPage: true });
  assert(merrors.length === 0, '移动端无 pageerror' + (merrors.length ? ': ' + merrors.join(';') : ''));
  await mctx.close();
  await browser.close();

  const realErrors = errors.filter(e => !/fonts\.(googleapis|gstatic)|Failed to load resource.*font|net::ERR|URL scheme "file" is not supported|Fetch API cannot load/.test(e));
  if (realErrors.length) {
    console.error('\n页面错误：\n' + realErrors.join('\n'));
    process.exit(1);
  }
  console.log('\nUI 实测全部通过，截图在 ' + SHOTS);
})().catch(e => { console.error(e); process.exit(1); });
