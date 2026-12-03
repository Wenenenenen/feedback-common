'use strict';
/*
 * Relic Cache Odds 端到端验收（Playwright + 真实 Chromium）。
 * 逐条覆盖任务验收点：
 *   A 自动载入样例（T=55、约分概率、首票区间 [0,40)）
 *   B 验收点1：网页改权重 + 锁定/解锁 → 导出最终配置 → 重新导入 → 快照一致
 *   C 验收点2：(2,3,0)(5,7,11)(0,13,17) → T=779、524/779、0
 *   D 验收点3：16×16 全 1e6 → 16!·10^96、全 1/16、首尾票区间、8 秒内
 *   E 验收点4：Z,A / 列序 9,2 → (2,9)[0,14)、(9,2)[14,29)、票 29 越界
 *   F 验收点5：前三点点只能共享两件遗物 → 全局无解、概率/票号清空、撤回恢复
 *   G file:// 直开 web/index.html 自动载入、UTF-8、无页面错误
 *   H 见证文本与剪贴板逐字一致；暗色/手机截图
 * 自启静态服务器（以仓库根为根，根 index.html 即自包含应用）。
 * 用法: node tests/qa-acceptance.cjs （可用 QA_PORT / PLAYWRIGHT_MODULE 覆盖）
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.QA_PORT || 26142);
const QA_DIR = path.join(ROOT, '.qa');
fs.mkdirSync(QA_DIR, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'relic-qa-'));
let serverChild = null;
process.on('exit', () => { try { serverChild && serverChild.kill(); } catch (_) {} });

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
    '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'
  ].filter(Boolean);
  let lastErr;
  for (const c of candidates) {
    try { return require(c); } catch (e) { lastErr = e; }
  }
  throw new Error('无法加载 playwright: ' + (lastErr && lastErr.message));
}
const { chromium } = loadPlaywright();

/* ---------------- 夹具（严格按验收点数字构造） ---------------- */

const ap2 = {
  caches: ['甲岗', '乙亭', '旧库'],
  relics: [1, 2, 3],
  weights: [[2, 3, 0], [5, 7, 11], [0, 13, 17]],
  locks: []
};
const ap3 = {
  caches: Array.from({ length: 16 }, (_, i) => '藏点' + String(i + 1).padStart(2, '0')),
  relics: Array.from({ length: 16 }, (_, i) => i + 1),
  weights: Array.from({ length: 16 }, () => Array(16).fill(1000000)),
  locks: []
};
const ap4 = {
  caches: ['Z', 'A'],
  relics: [9, 2],
  weights: [[3, 2], [7, 5]],
  locks: []
};
const ap5 = {
  caches: ['点一', '点二', '点三', '点四'],
  relics: [1, 2, 3, 4],
  weights: [[1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1]],
  locks: []
};
function fixture(name, data) {
  const f = path.join(TMP, name + '.json');
  fs.writeFileSync(f, JSON.stringify(data, null, 2), 'utf8');
  return f;
}
const files = {
  ap2: fixture('ap2', ap2),
  ap3: fixture('ap3', ap3),
  ap4: fixture('ap4', ap4),
  ap5: fixture('ap5', ap5),
  sample: path.join(ROOT, 'samples', 'relic-cache-odds.json')
};
const sampleRaw = JSON.parse(fs.readFileSync(files.sample, 'utf8'));

/* ---------------- 服务器（仓库根） ---------------- */

function startServer() {
  const child = spawn('python3', ['-m', 'http.server', String(PORT)], {
    cwd: ROOT, stdio: 'ignore'
  });
  serverChild = child;
  child.on('error', e => console.error('server spawn error', e));
  const probe = () => new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/index.html', timeout: 1200 }, res => {
      res.resume(); resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
  const deadline = Date.now() + 10000;
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (await probe()) return resolve(child);
      if (Date.now() > deadline) { child.kill(); return reject(new Error('静态服务器未就绪（端口 ' + PORT + '）')); }
      setTimeout(tick, 150);
    };
    tick();
  });
}

/* ---------------- 场景框架 ---------------- */

const results = [];
async function scenario(name, fn) {
  const t0 = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - t0 }); console.log(`  PASS  ${name} (${Date.now() - t0}ms)`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log(`  FAIL  ${name}: ${e.message}`); }
}

const run = async () => {
  const server = await startServer();
  const browser = await chromium.launch({ headless: true }).catch(async () =>
    chromium.launch({ headless: true, executablePath: '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome' }));
  const pageErrors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light', permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await ctx.newPage();
    page.on('pageerror', e => pageErrors.push(e.message));

    const waitTotal = (exp, timeout = 20000) => page.waitForFunction(
      w => document.querySelector('#totalWeight') && document.querySelector('#totalWeight').textContent === String(w),
      String(exp), { timeout });
    const importFile = f => page.locator('#fileInput').setInputFiles(f);
    const load = async (f, expected) => { await importFile(f); await waitTotal(expected); };
    const fracGrid = () => page.$$eval('#probBody tr', rows => rows.map(tr =>
      [...tr.querySelectorAll('.prob-frac')].map(e => e.textContent.trim())));
    const lookup = async v => {
      await page.locator('#ticketInput').fill(String(v));
      await page.locator('#lookupBtn').click();
      await page.waitForTimeout(80);
      const hasIv = await page.locator('.lr-interval').count();
      if (hasIv) {
        const ordText = await page.locator('.lr-ordinal').textContent();
        const ordMatch = ordText.match(/序号\s*(\d+)/);
        return {
          interval: (await page.locator('.lr-interval').textContent()).trim(),
          ids: await page.locator('.lr-placement li .lr-relic').allTextContents().then(xs => xs.map(x => Number(x.match(/#(-?\d+)/)[1]))),
          ordinal: ordMatch ? ordMatch[1] : null
        };
      }
      return { text: (await page.locator('#lookupResult').textContent()).replace(/\s+/g, ' ').trim() };
    };
    const shot = n => page.screenshot({ path: path.join(QA_DIR, 'qa-' + n + '.png'), fullPage: true });

    await page.goto(`http://127.0.0.1:${PORT}/index.html`);

    /* A 自动载入样例 */
    await scenario('A 自动载入样例：T=55、概率矩阵、票号0→(2,5,9)[0,40)', async () => {
      await waitTotal(55);
      const grid = await fracGrid();
      assert.deepEqual(grid[0], ['8/11', '3/11', '0']);
      assert.deepEqual(grid[1], ['3/11', '8/11', '0']);
      assert.deepEqual(grid[2], ['0', '0', '1']);
      const q0 = await page.locator('.lr-interval').textContent(); // 启动自动查 0
      assert.equal(q0.trim(), '[0, 40)');
      const ids = await page.locator('.lr-placement li .lr-relic').allTextContents();
      assert.deepEqual(ids.map(x => Number(x.match(/#(\d+)/)[1])), [2, 5, 9]);
      assert.equal(await page.locator('#sourceLabel').textContent(), '内置样例 samples/relic-cache-odds.json');
      assert.equal(await page.locator('#placementCount').textContent(), '2');
      await shot('sample');
    });

    /* B 验收点1：网页改权重 + 锁定/解锁 + 导出再导入一致 */
    await scenario('B 改权重/锁定/解锁后，导出最终配置重新导入，快照一致', async () => {
      await importFile(files.sample);
      await waitTotal(55);
      // 改 北岗(i=0) × #2(j=0) 权重 4 → 10
      await page.locator('input.weight-input[data-i="0"][data-j="0"]').fill('10');
      await waitTotal(115); // 10*2*5=100 + 1*3*5=15
      assert.deepEqual((await fracGrid())[0], ['20/23', '3/23', '0']);
      // 锁定 水亭(i=1) → #5（option value 为遗物编号字符串）
      await page.locator('select.lock-select[data-i="1"]').selectOption('5');
      await waitTotal(100); // 只剩 (北岗#2, 水亭#5, 旧库#9)=100
      assert.equal(await page.locator('#lockedCount').textContent(), '2'); // 样例原有旧库锁 + 新锁
      // 解锁水亭
      await page.locator('select.lock-select[data-i="1"]').selectOption('');
      await waitTotal(115);
      assert.equal(await page.locator('#lockedCount').textContent(), '1');
      // 经「导出当前配置 JSON」下载最终输入
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 10000 }),
        page.locator('#exportConfigBtn').click()
      ]);
      const finalPath = path.join(TMP, 'final-from-page.json');
      await dl.saveAs(finalPath);
      const finalJson = JSON.parse(fs.readFileSync(finalPath, 'utf8'));
      assert.deepEqual(finalJson.caches, sampleRaw.caches);
      assert.deepEqual(finalJson.relics, sampleRaw.relics);
      assert.equal(finalJson.weights[0][0], 10);
      assert.deepEqual(finalJson.locks, [{ cache: '旧库', relic: 9 }]);
      const before = await page.evaluate(() => window.RelicCacheOdds.getSnapshot());
      // 用导出的同一份最终输入重新导入
      await importFile(finalPath);
      await waitTotal(115);
      const after = await page.evaluate(() => window.RelicCacheOdds.getSnapshot());
      assert.equal(after.totalWeight, before.totalWeight);
      assert.deepEqual(after.probabilities.map(r => r.cells.map(c => c.text)),
        before.probabilities.map(r => r.cells.map(c => c.text)));
      assert.deepEqual(after.locks, before.locks);
      assert.deepEqual((await fracGrid())[0], ['20/23', '3/23', '0']);
      await shot('edit-roundtrip');
    });

    /* C 验收点2 */
    await scenario('C 验收点2：T=779，第一点最小编号 524/779、最大编号 0，边界票', async () => {
      await load(files.ap2, 779);
      const grid = await fracGrid();
      assert.deepEqual(grid[0], ['524/779', '255/779', '0']);
      const snap = await page.evaluate(() => window.RelicCacheOdds.getSnapshot());
      assert.equal(snap.probabilities[0].cells[0].text, '524/779');
      assert.equal(snap.probabilities[0].cells[2].text, '0');
      assert.deepEqual(await lookup(0), { interval: '[0, 238)', ids: [1, 2, 3], ordinal: '0' });
      const q238 = await lookup(238);
      assert.equal(q238.interval, '[238, 524)');
      assert.deepEqual(q238.ids, [1, 3, 2]);
      const q524 = await lookup(524);
      assert.equal(q524.interval, '[524, 779)');
      assert.deepEqual(q524.ids, [2, 1, 3]);
      await shot('ap2-779');
    });

    /* D 验收点3 */
    await scenario('D 验收点3：16 点全 1e6 → 16!·10^96、256 个概率全 1/16、首尾区间、<8s', async () => {
      const expectedTotal = (Array.from({ length: 16 }, (_, i) => BigInt(i + 1)).reduce((a, b) => a * b, 1n) * 10n ** 96n).toString();
      const t0 = Date.now();
      await importFile(files.ap3);
      await waitTotal(expectedTotal, 30000);
      const ms = Date.now() - t0;
      assert.ok(ms < 8000, '导入到出结果 ' + ms + 'ms');
      const texts = await page.$$eval('.prob-frac', nodes => nodes.map(n => n.textContent.trim()));
      assert.equal(texts.length, 256);
      assert.ok(texts.every(t => t === '1/16'), '所有边缘概率应为 1/16，实际集合 ' + JSON.stringify([...new Set(texts)]));
      const w1e96 = (10n ** 96n).toString();
      const q0 = await lookup(0);
      assert.equal(q0.interval, '[0, ' + w1e96 + ')');
      assert.deepEqual(q0.ids, Array.from({ length: 16 }, (_, i) => i + 1));
      const qLast = await lookup(BigInt(expectedTotal) - 1n);
      assert.equal(qLast.interval, '[' + (BigInt(expectedTotal) - 10n ** 96n).toString() + ', ' + expectedTotal + ')');
      assert.deepEqual(qLast.ids, Array.from({ length: 16 }, (_, i) => 16 - i));
      await shot('ap3-big');
    });

    /* E 验收点4 */
    await scenario('E 验收点4：列序 [9,2] 与编号序相反，边界票 0/13/14/28 与越界 29', async () => {
      await load(files.ap4, 29);
      assert.deepEqual(await lookup(0), { interval: '[0, 14)', ids: [2, 9], ordinal: '0' });
      assert.equal((await lookup(13)).interval, '[0, 14)');
      const q14 = await lookup(14);
      assert.equal(q14.interval, '[14, 29)');
      assert.deepEqual(q14.ids, [9, 2]);
      assert.equal((await lookup(28)).interval, '[14, 29)');
      const q29 = await lookup(29);
      assert.ok(q29.text && q29.text.includes('越界') && q29.text.includes('[0, 28]') && q29.text.includes('[0, 29)'), JSON.stringify(q29));
      assert.equal(await page.locator('.lr-interval').count(), 0); // 越界不返回摆法
      assert.ok(await page.locator('#ticketInput.invalid').count() >= 1);
      await shot('ap4-tickets');
    });

    /* F 验收点5 */
    await scenario('F 验收点5：三点共享两件遗物 → 无解清空；撤回后恢复查询', async () => {
      await load(files.ap5, 24);
      const q0 = await lookup(0);
      assert.equal(q0.interval, '[0, 1)');
      assert.deepEqual(q0.ids, [1, 2, 3, 4]);
      // 把前三个藏点对第 3、4 件遗物（j=2,3）的权重清零
      for (const i of [0, 1, 2]) {
        for (const j of [2, 3]) {
          await page.locator(`input.weight-input[data-i="${i}"][data-j="${j}"]`).fill('0');
        }
      }
      await page.waitForSelector('#noSolution.show', { timeout: 10000 });
      const reason = await page.locator('#noSolutionReason').textContent();
      assert.ok(reason.includes('点一、点二、点三') && reason.includes('#1、#2'), reason);
      // 概率表清空
      assert.equal(await page.locator('#probBody .prob-frac').count(), 0);
      assert.equal(await page.locator('#probWrap').isHidden(), true);
      assert.equal(await page.locator('#probCleared').isHidden(), false);
      // 旧票号摆法/区间清空
      assert.equal(await page.locator('.lr-interval').count(), 0);
      assert.equal(await page.locator('.lr-placement').count(), 0);
      const resultText = await page.locator('#lookupResult').textContent();
      assert.ok(!resultText.includes('[0, 1)'), '旧区间必须清空，实际：' + resultText);
      assert.ok(resultText.includes('无解'));
      await shot('ap5-no-solution');
      // 撤回改动：六个格子恢复为 1
      for (const i of [0, 1, 2]) {
        for (const j of [2, 3]) {
          await page.locator(`input.weight-input[data-i="${i}"][data-j="${j}"]`).fill('1');
        }
      }
      await waitTotal(24);
      await page.waitForFunction(() => !document.querySelector('#noSolution').classList.contains('show'), null, { timeout: 10000 });
      const qAgain = await lookup(0);
      assert.equal(qAgain.interval, '[0, 1)');
      assert.deepEqual(qAgain.ids, [1, 2, 3, 4]);
      await shot('ap5-restored');
    });

    /* G 剪贴板见证逐字一致 + 见证含黄金数字 */
    await scenario('G 见证文本与剪贴板逐字一致且包含关键数字', async () => {
      await importFile(files.sample);
      await waitTotal(55);
      await lookup(5);
      await page.locator('#copyWitnessBtn').click();
      await page.waitForTimeout(120);
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      const witness = await page.locator('#witnessText').inputValue();
      assert.equal(copied, witness);
      assert.ok(witness.includes('总权重 T: 55'));
      assert.ok(witness.includes('8/11') && witness.includes('3/11'));
      assert.ok(witness.includes('[0, 40)'));
      assert.ok(witness.includes('北岗 → #2'));
    });

    /* H file:// 直开 web/index.html */
    await scenario('H file:// 直开 web/index.html：自动载入 55、UTF-8、无 JS 错误', async () => {
      const fp = await ctx.newPage();
      const errs = [];
      fp.on('pageerror', e => errs.push(e.message));
      await fp.goto(pathToFileURL(path.join(ROOT, 'web', 'index.html')).href);
      await fp.waitForFunction(() => document.querySelector('#totalWeight') &&
        document.querySelector('#totalWeight').textContent === '55', null, { timeout: 15000 });
      assert.equal(await fp.evaluate(() => document.characterSet), 'UTF-8');
      assert.equal(errs.length, 0, errs.join('; '));
      await fp.screenshot({ path: path.join(QA_DIR, 'qa-file.png'), fullPage: false });
      await fp.close();
    });

    /* I 主页面无未捕获错误 */
    await scenario('I 主页面无未捕获 JS 错误', async () => {
      assert.deepEqual(pageErrors, [], pageErrors.join('\n'));
    });

    /* K 格子小锁按钮：加锁 → 收窄到单摆法 T=40；再点同一锁解除 → T=55；钩子 setLock 同效 */
    await scenario('K 每格锁按钮加锁/解锁闭环 + window 钩子', async () => {
      await importFile(files.sample);
      await waitTotal(55);
      const cellLock = 'button[data-lock-cell][data-i="1"][data-j="1"]'; // 水亭 × #5
      assert.equal(await page.locator(cellLock).getAttribute('aria-pressed'), 'false');
      await page.locator(cellLock).click();
      await waitTotal(40); // 仅 (北岗#2=4, 水亭#5=2, 旧库#9=5) = 40
      assert.equal(await page.locator(cellLock).getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#lockedCount').textContent(), '2');
      const q = await lookup(0);
      assert.equal(q.interval, '[0, 40)');
      assert.deepEqual(q.ids, [2, 5, 9]);
      // 再点同一个格子锁 => 解除
      await page.locator(cellLock).click();
      await waitTotal(55);
      assert.equal(await page.locator(cellLock).getAttribute('aria-pressed'), 'false');
      // 钩子：锁定北岗(i=0)到 #9（该配对权重 0）→ 无解面板与原因
      const snap0 = await page.evaluate(() => window.RelicCacheOdds.setLock(0, 9));
      assert.equal(snap0.ok, false);
      await page.waitForSelector('#noSolution.show', { timeout: 5000 });
      assert.ok((await page.locator('#noSolutionReason').textContent()).includes('权重为 0'));
      // 钩子解锁 → 恢复
      const snap1 = await page.evaluate(() => window.RelicCacheOdds.setLock(0, null));
      assert.equal(snap1.ok, true);
      assert.equal(snap1.totalWeight, '55');
      await page.waitForFunction(() => !document.querySelector('#noSolution').classList.contains('show'), null, { timeout: 5000 });
    });

    /* J 暗色 / 手机截图（视觉复核） */
    try {
      const darkCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
      const dp = await darkCtx.newPage();
      await dp.goto(`http://127.0.0.1:${PORT}/index.html`);
      await dp.waitForFunction(() => document.querySelector('#totalWeight').textContent === '55', null, { timeout: 15000 });
      await dp.click('#lookupBtn');
      await dp.waitForSelector('.lr-interval');
      await dp.screenshot({ path: path.join(QA_DIR, 'qa-dark.png'), fullPage: true });
      await darkCtx.close();
      const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true });
      const mp = await mobCtx.newPage();
      await mp.goto(`http://127.0.0.1:${PORT}/index.html`);
      await mp.waitForFunction(() => document.querySelector('#totalWeight').textContent === '55', null, { timeout: 15000 });
      await mp.screenshot({ path: path.join(QA_DIR, 'qa-mobile.png'), fullPage: true });
      await mobCtx.close();
      results.push({ name: 'J 暗色/手机截图', ok: true, ms: 0 });
      console.log('  PASS  J 暗色/手机截图');
    } catch (e) { results.push({ name: 'J 暗色/手机截图', ok: false, error: e.message }); console.log('  FAIL  J 暗色/手机截图: ' + e.message); }

    await ctx.close();
  } finally {
    await browser.close();
    try { server.kill(); } catch (_) {}
    setTimeout(() => { try { server.kill('SIGKILL'); } catch (_) {} }, 800).unref();
  }

  const failed = results.filter(r => !r.ok);
  console.log(`\nQA 验收：${results.length - failed.length}/${results.length} 场景通过`);
  if (failed.length) {
    console.log('失败场景:');
    failed.forEach(f => console.log(' - ' + f.name + ' :: ' + f.error));
    process.exitCode = 1;
  } else {
    console.log('全部通过。截图见 .qa/qa-*.png');
  }
};

run().catch(e => { console.error('QA 脚本致命错误:', e); process.exit(1); });
