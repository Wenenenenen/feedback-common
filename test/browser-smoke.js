/* 浏览器端到端冒烟：node test/browser-smoke.js
 * 直接以 file:// 打开 index.html（验证离线双击也能用），
 * 覆盖：样例自动排程、锁/解锁、坏锁报错、JSON 下载、无解见证、24 人耗时、截图。 */
'use strict';
const fs = require('fs');
const path = require('path');
let pw;
try { pw = require('playwright'); }
catch (_) { pw = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'); }

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_CHROME = '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';
const CHROME = process.env.CHROME_BIN || (fs.existsSync(DEFAULT_CHROME) ? DEFAULT_CHROME : undefined);
const SHOT = '/tmp';

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra ? ':: ' + extra : ''); }
}

(async () => {
  const browser = await pw.chromium.launch({ headless: true, executablePath: CHROME,
    args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => consoleErrors.push('pageerror: ' + e.message));

  const BASE = process.env.BASE_URL || ('file://' + path.join(ROOT, 'index.html'));
  await page.goto(BASE);
  await page.waitForSelector('.table-card', { timeout: 15000 });
  await page.waitForTimeout(250);

  // ---- 样例：最优解精确校验 ----
  const banner = await page.textContent('#status-banner');
  check('样例横幅=最优完整排程', banner.includes('最优完整排程'), banner.slice(0, 100));
  check('样例 3 张桌卡', (await page.$$eval('.table-card', e => e.length)) === 3);
  const home1 = await page.$eval('.tables-grid .table-card:nth-child(1) .seat-home .player-id', e => e.textContent);
  const away1 = await page.$eval('.tables-grid .table-card:nth-child(1) .seat-away .player-id', e => e.textContent);
  check('样例首桌 主席#4 / 客席#1', home1.trim() === '#4' && away1.trim() === '#1', home1 + '/' + away1);
  const costs = (await page.$eval('#cost-cards', e => e.textContent)).replace(/\s+/g, ' ');
  check('样例代价 c2=6 c3=0 c4=2',
    costs.includes('积分差总和6') && costs.includes('同社团桌数0') &&
    costs.includes('赛后席差绝对值之和2'),
    costs.slice(0, 260));
  const seq = (await page.$eval('.cc-seq .cc-value', e => e.textContent)).replace(/\s+/g, ' ').trim();
  check('样例破平序列', seq.startsWith('0 1 4 4 2 3 3 5 6 6'), seq.slice(0, 80));
  await page.screenshot({ path: SHOT + '/club-01-sample.png', fullPage: true });

  // ---- 锁桌 ----
  await page.click('.tables-grid .table-card:nth-child(1) [data-action="lock"]');
  await page.waitForSelector('.table-card.is-locked', { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('#status-banner')
    .textContent.includes('正在精确求解'), null, { timeout: 15000 });
  check('锁桌后出现 1 张锁定卡', (await page.$$eval('.table-card.is-locked', e => e.length)) === 1);
  const lockDir = await page.$eval('#lock-list .lock-item.is-valid .lock-dir', e => e.textContent);
  check('锁方向为 主席#4 → 客席#1', lockDir.includes('主席 #4') && lockDir.includes('客席 #1'), lockDir);
  check('锁后仍为最优', (await page.textContent('#status-banner')).includes('最优完整排程'));
  await page.screenshot({ path: SHOT + '/club-02-locked.png', fullPage: true });

  // ---- 解锁 ----
  await page.click('.table-card.is-locked [data-action="unlock"]');
  await page.waitForFunction(() => document.querySelectorAll('#lock-list .lock-item.is-valid').length === 0,
    null, { timeout: 15000 });
  check('桌卡解锁后锁列表清空', true);

  // ---- 坏锁包导入 ----
  await page.setInputFiles('#file-input', path.join(ROOT, 'test/fixtures/bad-locks.json'));
  await page.waitForSelector('#lock-error-panel:not([hidden]) .lock-error-item', { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('#status-banner')
    .textContent.includes('正在精确求解'), null, { timeout: 15000 });
  const errPanel = await page.$eval('#lock-error-panel', e => e.textContent);
  check('坏锁：未知编号报错', errPanel.includes('不在选手名册'));
  check('坏锁：同一人报错', errPanel.includes('同为编号 1'));
  check('坏锁：重赛报错', errPanel.includes('已有交手记录'));
  check('坏锁：禁配报错', errPanel.includes('禁配记录'));
  check('坏锁条目数=4', (await page.$$eval('#lock-error-panel .lock-error-item', e => e.length)) === 4);
  const lockListText = await page.$eval('#lock-list', e => e.textContent);
  check('合法锁 [1→3] 保留并生效', lockListText.includes('主席 #1') && lockListText.includes('客席 #3'));
  check('坏锁包仍给出最优排程', (await page.textContent('#status-banner')).includes('最优完整排程'));
  await page.screenshot({ path: SHOT + '/club-03-bad-locks.png', fullPage: true });

  // ---- 下载 JSON ----
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10000 }),
    page.click('#btn-download')
  ]);
  const dlPath = SHOT + '/club-download.json';
  await download.saveAs(dlPath);
  const dl = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  check('下载 JSON 结构与状态', dl.schema === 'club-round-plan/v1' && dl.status === 'optimal' &&
    dl.tables.length === 3 && dl.costs.c2 === 6, JSON.stringify({ schema: dl.schema, status: dl.status, n: dl.tables.length }));
  check('下载包含 4 条锁错误', Array.isArray(dl.lockErrors) && dl.lockErrors.length === 4);
  check('下载桌内含主客与代价', dl.tables[0].homeId != null && dl.tables[0].home &&
    dl.tables[0].home.balanceAfter != null && dl.tables[0].away.balanceAfter != null &&
    dl.tables[0].scoreDiff != null);

  // ---- 无解见证 ----
  await page.setInputFiles('#file-input', path.join(ROOT, 'test/fixtures/no-solution.json'));
  await page.waitForFunction(() => document.querySelector('#status-banner')
    .textContent.includes('无解见证'), null, { timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('#status-banner')
    .textContent.includes('正在精确求解'), null, { timeout: 15000 });
  const wb = await page.textContent('#status-banner');
  check('见证横幅与免责声明', wb.includes('最大合法桌数见证') && wb.includes('不能当作正式排程'));
  check('见证展示 1 张桌', (await page.$$eval('.table-card', e => e.length)) === 1);
  const meta = await page.$eval('#status-banner .banner-meta', e => e.textContent);
  check('见证未配对 #3 #4', meta.includes('#3') && meta.includes('#4'), meta.replace(/\s+/g, ' '));
  const [dlW] = await Promise.all([
    page.waitForEvent('download', { timeout: 10000 }),
    page.click('#btn-download')
  ]);
  const dlWPath = SHOT + '/club-download-witness.json';
  await dlW.saveAs(dlWPath);
  const dlWJson = JSON.parse(fs.readFileSync(dlWPath, 'utf8'));
  check('见证下载标记 officialSchedule=false 且含免责声明',
    dlWJson.status === 'witness' && dlWJson.officialSchedule === false && !!dlWJson.disclaimer &&
    dlWJson.maxLegalTables === 1, JSON.stringify({ status: dlWJson.status, official: dlWJson.officialSchedule, max: dlWJson.maxLegalTables }));
  await page.screenshot({ path: SHOT + '/club-04-witness.png', fullPage: true });

  // ---- 24 人满员：导入与改锁耗时（8 秒预算） ----
  let t0 = Date.now();
  await page.setInputFiles('#file-input', path.join(ROOT, 'test/fixtures/full24.json'));
  await page.waitForFunction(() => {
    const b = document.querySelector('#status-banner');
    return b && (b.textContent.includes('最优完整排程') || b.textContent.includes('无解见证')) &&
      !b.textContent.includes('正在精确求解');
  }, null, { timeout: 20000 });
  const importMs = Date.now() - t0;
  const fb = await page.textContent('#status-banner');
  check('24 人导入求解 < 8s（浏览器实测 ' + importMs + 'ms）', importMs < 8000);
  check('24 人最优、12 桌', fb.includes('最优完整排程') &&
    (await page.$$eval('.table-card', e => e.length)) === 12, fb.slice(0, 120));
  const solveTxt = await page.$eval('#status-banner .banner-meta', e => e.textContent);
  const m = solveTxt.match(/求解耗时\s*([\d.]+)\s*ms/);
  check('页面显示求解耗时', !!m, solveTxt.replace(/\s+/g, ' ').slice(0, 160));

  t0 = Date.now();
  await page.click('.table-card [data-action="lock"]');
  await page.waitForFunction(() => document.querySelector('.table-card.is-locked') &&
    !document.querySelector('#status-banner').textContent.includes('正在精确求解'), null, { timeout: 20000 });
  const lockMs = Date.now() - t0;
  check('24 人改锁重排 < 8s（浏览器实测 ' + lockMs + 'ms）', lockMs < 8000);
  await page.screenshot({ path: SHOT + '/club-05-full24.png', fullPage: false });

  // ---- 移动端布局 ----
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: SHOT + '/club-06-mobile.png', fullPage: true });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
  check('移动端无横向溢出', overflow);

  check('无浏览器控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 6).join(' || '));

  await browser.close();
  console.log('\n浏览器冒烟结果: ' + passed + ' 通过, ' + failed + ' 失败');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('SMOKE HARNESS ERROR:', e && e.stack || e); process.exit(2); });
