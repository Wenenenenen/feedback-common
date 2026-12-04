'use strict';
/* 端到端 UI 冒烟/验收：
 *   node tests/e2e.ui.js
 * 或：npm run test:e2e  （脚本会自行起 python3 静态服务，需本机有 Playwright Chromium）
 *
 * 覆盖：样例 fetch 载入与标准答案 37；页归属精确查询；cap 调整；锁定/无解原因；
 * 满额 18×50000 点击重算 < 8s；分页/筛选；JSON/CSV 导出内容；文件导入；主题切换；
 * 页面无未捕获异常。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { execSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 8137;
const BASE = `http://127.0.0.1:${PORT}/index.html`;
const SAMPLE = path.join(ROOT, 'samples', 'archive-dictionaries.json');

function loadPlaywright() {
  try { return require('playwright'); } catch (_) { /* 落到全局 node_modules */ }
  const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
  return require(path.join(globalRoot, 'playwright'));
}
const { chromium } = loadPlaywright();

let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failures.push(name + (detail ? ' :: ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' :: ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${PORT}/samples/archive-dictionaries.json`, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.setTimeout(1000, () => { req.destroy(); resolve(false); });
    });
    if (ok) return;
    await sleep(300);
  }
  throw new Error('静态服务未在 15s 内就绪');
}

async function text(page, sel) {
  const el = await page.$(sel);
  return el ? (await el.textContent()).trim() : null;
}

async function main() {
  const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], {
    cwd: ROOT, stdio: 'ignore'
  });
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  try {
    await waitForServer();
    await page.goto(BASE, { waitUntil: 'networkidle' });

    // ---- 1. 样例经 fetch 载入，标准答案 37 ----
    await page.waitForFunction(() => {
      const el = document.querySelector('[data-testid="total-bytes"]');
      return el && el.textContent.trim() !== '—' && el.textContent.trim() !== '';
    }, { timeout: 10000 });
    const totalText = await text(page, '[data-testid="total-bytes"]');
    check('样例默认最优总字节为 37', totalText === '37', `实际 "${totalText}"`);
    const badge = await text(page, '[data-testid="source-badge"]');
    check('来源徽标显示真实 samples 文件（HTTP fetch 路径）', /archive-dictionaries\.json/.test(badge || '') && !/内置/.test(badge || ''), badge);
    const countText = await text(page, '#stat-count');
    check('入选计数 2 / 3', /^2\s*\/\s*3/.test(countText || ''), countText);
    const selectedRows = await page.$$eval('.sd-id', (els) => els.map((e) => e.textContent.trim()));
    check('入选词典为 #2、#3（顺序升序）', JSON.stringify(selectedRows) === JSON.stringify(['#2', '#3']), JSON.stringify(selectedRows));

    // 明细表每行的「使用词典」列必须与归属一致（回归：store 取值 dictionary 与模板判断 dict 不匹配）
    const tableRows = await page.$$eval('#page-tbody tr', (trs) => trs.map((tr) => {
      const td = tr.children;
      return { id: td[0].textContent.trim(), attr: td[2].textContent.trim(), dict: td[3].textContent.trim(), bytes: td[4].textContent.trim() };
    }));
    check('明细表三行的归属/词典列/采用字节正确',
      JSON.stringify(tableRows) === JSON.stringify([
        { id: '1', attr: '压缩词典', dict: '#2', bytes: '13' },
        { id: '2', attr: '压缩词典', dict: '#2', bytes: '10' },
        { id: '3', attr: '压缩词典', dict: '#3', bytes: '5' }
      ]), JSON.stringify(tableRows));

    // ---- 2. 页归属查询 ----
    await page.fill('[data-testid="page-query-input"]', '1');
    await page.click('[data-testid="page-query-btn"]');
    await page.waitForSelector('.query-card', { timeout: 3000 });
    let q1 = await text(page, '.query-card');
    check('查询页 #1 归属词典 #2 且 13 B', /页\s*#1/.test(q1) && /使用词典\s*#2/.test(q1) && /13\s*B/.test(q1), q1.slice(0, 200));
    const chosen1 = await page.$eval('.query-candidates tr.chosen', (tr) => tr.textContent);
    check('查询卡标记采用行', /词典\s*#2/.test(chosen1), chosen1);

    await page.fill('[data-testid="page-query-input"]', '3');
    await page.click('[data-testid="page-query-btn"]');
    await page.waitForFunction(() => {
      const c = document.querySelector('.query-card');
      return c && /页\s*#3/.test(c.textContent);
    });
    const q3 = await text(page, '.query-card');
    check('查询页 #3 归属词典 #3 且 5 B', /使用词典\s*#3/.test(q3) && /5\s*B/.test(q3), q3.slice(0, 200));

    await page.fill('[data-testid="page-query-input"]', '999');
    await page.click('[data-testid="page-query-btn"]');
    await page.waitForSelector('.query-miss', { timeout: 3000 });
    const miss = await text(page, '.query-miss');
    check('查询不存在页显示未找到', /未找到/.test(miss), miss);
    await page.click('#page-query-clear');

    // ---- 3. 数量上限改为 1 => 38，入选 #2 ----
    const cap = page.locator('[data-testid="cap-input"]');
    await cap.fill('1');
    await cap.dispatchEvent('change');
    await page.waitForFunction(() => document.querySelector('[data-testid="total-bytes"]').textContent.trim() === '38', { timeout: 5000 });
    const selCap1 = await page.$$eval('.sd-id', (els) => els.map((e) => e.textContent.trim()));
    check('cap=1 时最优为 #2、总量 38', JSON.stringify(selCap1) === JSON.stringify(['#2']), JSON.stringify(selCap1));

    // ---- 4. 锁定 #1（cap=1）：仍可行，唯一集合 {1}=45 ----
    await page.click('.dict-row[data-key="1"] .seg-btn[data-mode="locked"]');
    await page.waitForFunction(() => {
      const p = document.querySelector('[data-testid="infeasible"]');
      const t = document.querySelector('[data-testid="total-bytes"]');
      return p && p.hidden && t && t.textContent.trim() === '45';
    }, { timeout: 5000 });
    check('cap=1 且锁定 #1 => 唯一可行 {1}，总量 45', (await text(page, '[data-testid="total-bytes"]')) === '45');

    // 再锁 #2 => 两个锁定 > cap=1 => 无解
    await page.click('.dict-row[data-key="2"] .seg-btn[data-mode="locked"]');
    await page.waitForSelector('[data-testid="infeasible"]:not([hidden])', { timeout: 5000 });
    const infeasible = await text(page, '[data-testid="infeasible-reasons"]');
    check('锁定 2 本 > cap=1 显示无解且原因含名额说明', /锁定\s*2\s*本/.test(infeasible) && /上限为\s*1/.test(infeasible) && /名额/.test(infeasible), infeasible);

    // 取消 #2 锁定（再点一次）=> 恢复可行 45
    await page.click('.dict-row[data-key="2"] .seg-btn[data-mode="locked"]');
    await page.waitForFunction(() => {
      const p = document.querySelector('[data-testid="infeasible"]');
      return p && p.hidden;
    }, { timeout: 5000 });
    check('取消多余锁定后恢复方案 45', (await text(page, '[data-testid="total-bytes"]')) === '45');

    // 禁用 #1（当前 #1 仍锁定）——三态控件下点禁用会直接切换为 disabled，
    // 与原锁定不构成 UI 矛盾；此时 #1 被禁用且 cap=1，可行集只有不含 #1 的单本：最优 #2=38
    await page.click('.dict-row[data-key="1"] .seg-btn[data-mode="disabled"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="total-bytes"]').textContent.trim() === '38', { timeout: 5000 });
    const afterDisable = await page.$$eval('.sd-id', (els) => els.map((e) => e.textContent.trim()));
    check('禁用 #1 后 cap=1 回到 #2=38', JSON.stringify(afterDisable) === JSON.stringify(['#2']), JSON.stringify(afterDisable));

    // 重置条件：cap=2，全部恢复可用（逐一点回可用）
    await cap.fill('2');
    await cap.dispatchEvent('change');
    await page.click('.dict-row[data-key="1"] .seg-btn[data-mode="on"]');
    await page.click('.dict-row[data-key="2"] .seg-btn[data-mode="on"]');
    await page.click('.dict-row[data-key="3"] .seg-btn[data-mode="on"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="total-bytes"]').textContent.trim() === '37', { timeout: 5000 });
    check('条件重置后回到样例最优 37', (await text(page, '[data-testid="total-bytes"]')) === '37');

    // ---- 5. 满额压测：点击 -> 方案可查 < 8s ----
    const tClick = Date.now();
    await page.click('[data-testid="stress-full"]');
    await page.waitForFunction(() => {
      const meta = document.querySelector('[data-testid="solve-meta"]');
      const total = document.querySelector('[data-testid="total-bytes"]');
      return meta && /端到端/.test(meta.textContent) && total && /\d/.test(total.textContent);
    }, { timeout: 15000 });
    const elapsedClick = Date.now() - tClick;
    const metaText = await text(page, '[data-testid="solve-meta"]');
    const m = metaText.match(/端到端\s*([\d.]+)\s*ms/);
    const uiMs = m ? parseFloat(m[1]) : NaN;
    check('满额 18×50000 点击到方案可查 < 8000ms（Playwright 观测 ' + elapsedClick + 'ms，页面报告 ' + uiMs + 'ms）',
      elapsedClick < 8000 && uiMs < 8000, metaText);
    const info = await text(page, '[data-testid="page-info"]');
    check('满额明细表覆盖 50,000 页', /50,000\s*\/\s*50,000/.test(info || ''), info);
    const rowCount = await page.$$eval('#page-tbody tr', (els) => els.length);
    check('默认分页渲染 100 行', rowCount === 100, `实际 ${rowCount}`);

    // 分页
    await page.click('#page-next');
    await sleep(150);
    const info2 = await text(page, '[data-testid="page-info"]');
    check('下一页翻到第 2 页', /第\s*2\s*\/\s*500\s*页/.test(info2 || ''), info2);
    await page.selectOption('[data-testid="page-size"]', '500');
    await sleep(150);
    const rows500 = await page.$$eval('#page-tbody tr', (els) => els.length);
    check('每页 500 行生效', rows500 === 500, `实际 ${rows500}`);

    // 归属筛选（选某本词典）
    const opts = await page.$$eval('[data-testid="filter-attribution"] option', (os) => os.map((o) => o.value));
    const dictOpt = opts.find((o) => o.indexOf('dict:') === 0);
    check('归属筛选含入选词典选项', !!dictOpt, JSON.stringify(opts));
    if (dictOpt) {
      await page.selectOption('[data-testid="filter-attribution"]', dictOpt);
      await sleep(150);
      const filterCheck = await page.$eval('#page-tbody', (tbody, opt) => {
        const rows = [...tbody.querySelectorAll('tr')];
        const ids = [...tbody.querySelectorAll('.cell-dict-id')];
        return {
          rows: rows.length,
          ids: ids.length,
          all: ids.every((e) => e.textContent.trim() === '#' + opt.slice(5))
        };
      }, dictOpt);
      check('筛选后当前页每行都显示所选词典号（无空漏）',
        filterCheck.rows === 500 && filterCheck.ids === 500 && filterCheck.all, JSON.stringify(filterCheck));
      await page.selectOption('[data-testid="filter-attribution"]', 'all');
    }

    // ---- 6. 导出整套 JSON（满额 50k 页） ----
    const jsonPath = path.join(os.tmpdir(), 'adp-e2e-plan.json');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('[data-testid="export-json"]')
    ]);
    const suggested = download.suggestedFilename();
    await download.saveAs(jsonPath);
    const payload = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    check('JSON 导出文件名符合约定', /^archive-dictionary-plan-\d{8}-\d{6}\.json$/.test(suggested), suggested);
    check('导出 JSON 含完整 50,000 页', payload.plan && payload.plan.pages.length === 50000,
      String(payload.plan && payload.plan.pages.length));
    check('导出 JSON 总价与页面一致', payload.plan.totals.totalBytes === payload.plan.pages.reduce((s, p) => s + p.bytes, 0) + payload.plan.totals.dictionaryHeaderBytes);

    // ---- 7. 导出 CSV ----
    const csvPath = path.join(os.tmpdir(), 'adp-e2e-pages.csv');
    const [csvDl] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('[data-testid="export-csv"]')
    ]);
    await csvDl.saveAs(csvPath);
    const csv = fs.readFileSync(csvPath, 'utf8');
    const csvBomStripped = csv.replace(/^\uFEFF/, '');
    const csvLines2 = csvBomStripped.split('\r\n');
    check('CSV 带 UTF-8 BOM 且表头正确', csv.charCodeAt(0) === 0xFEFF && csvLines2[0] === 'pageId,rawBytes,store,dictionaryId,adoptedBytes,savedBytes', csvLines2[0]);
    check('CSV 含 50,000 数据行', csvLines2.length - 1 === 50000, `实际 ${csvLines2.length - 1}`);

    // ---- 8. 文件导入真实样例，回到 37 ----
    await page.setInputFiles('#file-input', SAMPLE);
    await page.waitForFunction(() => document.querySelector('[data-testid="total-bytes"]').textContent.trim() === '37', { timeout: 8000 });
    const badge2 = await text(page, '[data-testid="source-badge"]');
    check('导入 samples 文件后来源徽标为文件名', /archive-dictionaries\.json/.test(badge2 || ''), badge2);

    // ---- 9. 主题切换 ----
    await page.click('#theme-toggle');
    const themeDark = await page.evaluate(() => document.documentElement.dataset.theme);
    check('主题按钮可切到 dark', themeDark === 'dark', themeDark);
    await page.click('#theme-toggle');
    const themeLight = await page.evaluate(() => document.documentElement.dataset.theme);
    check('再次点击切回 light', themeLight === 'light', themeLight);

    // ---- 10. 无控制台/页面异常 ----
    const realConsoleErrors = consoleErrors.filter((t) => !/favicon\.ico/.test(t));
    check('浏览器控制台无 error、页面无未捕获异常', realConsoleErrors.length === 0 && pageErrors.length === 0,
      'console: ' + realConsoleErrors.join(' | ') + ' pageerror: ' + pageErrors.join(' | '));
  } catch (err) {
    failures.push('E2E 异常中断: ' + err.stack);
    console.log('  ✗ E2E 异常中断:', err.message);
    try { await page.screenshot({ path: path.join(os.tmpdir(), 'adp-e2e-error.png'), fullPage: true }); } catch (_) {}
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }

  console.log(`\nE2E 结果：${passed} 通过，${failures.length} 失败`);
  if (failures.length) {
    failures.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
}

main().catch((err) => { console.error(err); process.exit(2); });
