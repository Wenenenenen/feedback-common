/* 端到端：node test/e2e.playwright.js（需全局 playwright + 本地 chromium） */
const path = require('path');
const { chromium } = require(path.join(process.env.HOME,
  '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));

const PAGE_URL = 'file://' + path.join(__dirname, '..', 'index.html');
const SAMPLE = {
  events: [
    { actor: 2, seq: 1, after: [] },
    { actor: 1, seq: 2, after: [[2, 1]] },
    { actor: 1, seq: 1, after: [] },
    { actor: 2, seq: 2, after: [] }
  ],
  caps: { 1: 2, 2: 1 },
  queries: [[[1, 1], [2, 1]], [[2, 1], [1, 2]], [[1, 1], [1, 1]], 'bad']
};
const CHAIN_CASE = {
  events: [
    { actor: 1, seq: 1 }, { actor: 1, seq: 2, after: [[2, 3]] }, { actor: 1, seq: 3 },
    { actor: 2, seq: 1 }, { actor: 2, seq: 2 }, { actor: 2, seq: 3 }
  ],
  caps: { 1: 3, 2: 1 },
  queries: [[[1, 2], [2, 3]]]
};

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ✓ ' + name);
  else { failures++; console.error('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push('pageerror: ' + e.message));
  await page.goto(PAGE_URL);

  console.log('初始渲染');
  check('标题正确', (await page.title()) === '副本日志因果台');
  check('工作区初始隐藏', await page.locator('#sec-overview').isHidden());

  console.log('拒收：缺项');
  await page.locator('#json-input').fill(JSON.stringify({
    events: [{ actor: 1, seq: 1, after: [[9, 9]] }], caps: {}, queries: []
  }));
  await page.locator('#btn-parse').click();
  check('缺项拒收横幅出现', await page.locator('.banner.crit').isVisible());
  check('拒收信息含定位', (await page.locator('.banner.crit').innerText()).includes('[9,9]'));
  check('工作区保持隐藏', await page.locator('#sec-overview').isHidden());

  console.log('拒收：成环');
  await page.locator('#json-input').fill(JSON.stringify({
    events: [
      { actor: 1, seq: 1 }, { actor: 1, seq: 2, after: [[2, 2]] },
      { actor: 2, seq: 1 }, { actor: 2, seq: 2, after: [[1, 2]] }
    ], caps: {}
  }));
  await page.locator('#btn-parse').click();
  check('成环被拒收', (await page.locator('.banner.crit').innerText()).includes('环'));

  console.log('正常导入样例');
  await page.locator('#btn-sample').click();
  await page.locator('#json-input').fill(JSON.stringify(SAMPLE));
  await page.locator('#btn-parse').click();
  check('成功横幅', await page.locator('#import-banner.banner.ok').isVisible());
  check('事件数=4', (await page.locator('#stat-events').innerText()) === '4');
  check('端数=2', (await page.locator('#stat-actors').innerText()) === '2');
  check('查询数=4（含1条无效）', (await page.locator('#stat-queries').innerText()) === '4');
  check('截面事件=3', (await page.locator('#stat-incut').innerText()) === '3');
  check('告警条出现（坏查询）', await page.locator('#warn-banner.banner.warn').isVisible());

  console.log('查询判定');
  const pills = await page.locator('table.q .pill').allInnerTexts();
  check('4 条判定齐全', JSON.stringify(pills) === JSON.stringify(['互不可达', 'A 先于 B', '同一事件', '查询无效']),
    JSON.stringify(pills));

  console.log('cap 调整触发重算');
  const cap2 = page.locator('.cap-input[data-actor="2"]');
  await cap2.fill('0');
  await cap2.dispatchEvent('change');
  // 端2 截空；[1,2] 依赖 [2,1]，端1 收缩到只剩 [1,1] → 截面共 1 条
  check('cap2=0 后截面只剩端1的1条', (await page.locator('#stat-incut').innerText()) === '1');
  check('端1因依赖收缩', (await page.locator('.cap-cell.shrunk').count()) >= 1);
  await page.locator('#btn-reset-caps').click();
  check('恢复后截面=3', (await page.locator('#stat-incut').innerText()) === '3');

  console.log('筛选与分页');
  await page.locator('#query-filter').fill('before');
  check('筛选后只剩 1 条', (await page.locator('#query-count').innerText()).includes('筛选后 1 条'));
  await page.locator('#query-filter').fill('');

  console.log('依赖链追溯场景');
  await page.locator('#json-input').fill(JSON.stringify(CHAIN_CASE));
  await page.locator('#btn-parse').click();
  check('截面端1端点=1', (await page.locator('#cut-summary').innerText()).includes('端1: 端点1'));
  const firstCutBtn = page.locator('.first-cut');
  check('首条被截按钮存在且指向 [1,2]', (await firstCutBtn.innerText()).includes('[1,2]'));
  await firstCutBtn.click();
  const panel = page.locator('.chain-panel');
  check('依赖链面板出现', await panel.isVisible());
  const panelText = await panel.innerText();
  check('链终点是越界前置 [2,3]', panelText.includes('[2,3]'));
  check('链起点是 [1,2]', panelText.includes('[1,2]'));
  check('说明越界上限=1', panelText.includes('上限 1'));

  console.log('导出');
  await page.locator('#btn-build-export').click();
  const exportText = await page.locator('#export-out').innerText();
  const exported = JSON.parse(exportText);
  check('导出含截面终点', exported.cut.endpoints['1'] === 1 && exported.cut.endpoints['2'] === 1);
  check('导出含封闭标记', exported.cut.downsetClosed === true);
  // CHAIN_CASE 的唯一查询 [[1,2],[2,3]]：[1,2] 依赖 [2,3]，故 A 后于 B
  check('导出查询含关系', exported.queries[0].relation === 'after');
  check('导出关系含中文文本', exported.queries[0].relationText === 'A 后于 B');
  check('导出查询含截面归属', typeof exported.queries[0].aInCut === 'boolean');

  console.log('深色主题切换');
  await page.locator('#theme-btn').click();
  check('data-theme=dark', await page.locator('html').getAttribute('data-theme') === 'dark');
  await page.locator('#theme-btn').click();
  check('data-theme=light', await page.locator('html').getAttribute('data-theme') === 'light');

  console.log('无控制台错误');
  check('console 无错误', consoleErrors.length === 0, consoleErrors.join(' | '));

  await browser.close();
  console.log(failures ? '\n存在 ' + failures + ' 项失败' : '\n端到端全部通过');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
