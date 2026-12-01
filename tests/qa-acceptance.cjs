'use strict';
/*
 * 端到端验收（Playwright + 真实 Chromium）。
 * 以 2026-12-01 首轮 QA 的 verify.cjs 钩子与黄金数字为基础，
 * 但按评分反馈修正了两处错误预期/缺陷回归：
 *   1) 导入的必备标签即使无词缀携带也必须保留 -> absent 应为 0 票、chips 仍有「季节」；
 *   2) 零票（禁用导致）后词缀卡片与锁定/禁用按钮必须仍在且可解除，形成撤销闭环；
 *   另加 1e2 指数输入按 100 解析、file:// 直开、JSON 见证下载、暗色/手机截图。
 * 自启静态服务器（web/ 为根），用法: node tests/qa-acceptance.cjs
 * 可用 QA_PORT / PLAYWRIGHT_MODULE 覆盖。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'web');
const PORT = Number(process.env.QA_PORT || 26131);
const QA_DIR = path.join(ROOT, '.qa');
fs.mkdirSync(QA_DIR, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'affix-qa-'));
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

/* ---------------- 夹具（与首轮 verify.cjs 同源） ---------------- */

const cfg = (tags, affixes, pick, points, require = []) =>
  ({ tags, affixes, pick, points, require, locked: [], disabled: [] });
const weighted = cfg(['活动'], [
  [10, 40, '乙二', 1, 7, []], [10, 30, '乙一', 1, 5, ['活动']],
  [2, 20, '甲二', 1, 3, []], [2, 11, '甲一', 1, 2, ['活动']]
], 2, [2, 2], ['活动']);
const tagged = cfg(['甲', '乙'], [
  [1, 11, '一甲', 1, 1, ['甲']], [1, 12, '一乙', 2, 1, ['乙']],
  [2, 21, '二甲', 3, 1, ['甲']], [3, 31, '三乙', 4, 1, ['乙']]
], 2, [5, 5], ['甲', '乙']);
const big = cfg([], Array.from({ length: 8 }, (_, i) => [i + 1, i + 1, '高位' + (i + 1), 16, 65535, []]), 8, [128, 128]);
const flat = cfg([], Array.from({ length: 48 }, (_, i) => [1 + (i >> 2), 1 + i, '等权' + (1 + i), 1, 1, []]), 7, [0, 128]);
let seed = 20261201;
const rng = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 16) % max; };
const six = ['甲', '乙', '丙', '丁', '戊', '己'];
const dense = cfg(six, Array.from({ length: 48 }, (_, i) =>
  [1 + (i >> 2), 1 + i, '高压' + (1 + i), rng(21), 1 + rng(1048575), [six[rng(6)]]]), 8, [0, 128], six);
const absent = cfg(['花纹', '季节'], [
  [1, 11, '铜叶', 2, 3, ['花纹']], [1, 12, '银叶', 3, 2, []],
  [2, 21, '春纹', 1, 4, []], [3, 31, '青边', 2, 1, ['花纹']]
], 2, [2, 5], ['季节']);
const overFamilies = cfg([], Array.from({ length: 13 }, (_, i) => [i + 1, i + 1, '词缀', 1, 1, []]), 1, [0, 128]);
const overAffixes = cfg([], flat.affixes.concat([[1, 49, '多余', 1, 1, []]]), 1, [0, 128]);

function fixture(name, data) {
  const f = path.join(TMP, name + '.json');
  fs.writeFileSync(f, JSON.stringify(data, null, 2), 'utf8');
  return f;
}
const files = {
  weighted: fixture('weighted', weighted), tagged: fixture('tagged', tagged),
  big: fixture('big', big), flat: fixture('flat', flat), dense: fixture('dense', dense),
  absent: fixture('absent', absent),
  families: fixture('over-families', overFamilies), affixes: fixture('over-affixes', overAffixes),
  sample: path.join(ROOT, 'samples', 'affix-tickets.json')
};

/* 验收参考 DP（独立于页面引擎，复刻首轮 verify.cjs） */
function reference(c) {
  const list = [...new Set(c.affixes.map(a => a[0]))].map(f => c.affixes.filter(a => a[0] === f));
  const mask = tags => tags.reduce((v, t) => v | (1 << c.tags.indexOf(t)), 0);
  const goal = mask(c.require);
  const min = c.points[0], max = c.points[1], width = (max + 1) * 64;
  const solve = force => {
    const restricted = list.map(fam => fam.some(a => a[1] === force) ? fam.filter(a => a[1] === force) : [null, ...fam]);
    let states = new Map([[0, 1n]]);
    for (const options of restricted) {
      const next = new Map();
      for (const [key, tickets] of states) {
        const count = Math.floor(key / width), points = Math.floor((key % width) / 64), tags = key % 64;
        for (const a of options) {
          if (a !== null && (count === c.pick || points + a[3] > max)) continue;
          const newKey = a === null ? key : (count + 1) * width + (points + a[3]) * 64 + (tags | mask(a[5]));
          next.set(newKey, (next.get(newKey) ?? 0n) + (a === null ? tickets : tickets * BigInt(a[4])));
        }
      }
      states = next;
    }
    let sum = 0n;
    for (const [k, t] of states) {
      if (Math.floor(k / width) === c.pick && Math.floor(k % width / 64) >= min && (k % 64 & goal) === goal) sum += t;
    }
    return sum.toString();
  };
  return { total: solve(undefined), numerators: c.affixes.map(a => solve(a[1])) };
}

/* ---------------- 服务器 ---------------- */

function startServer() {
  const child = spawn('python3', ['-m', 'http.server', String(PORT), '--directory', WEB_DIR], {
    cwd: ROOT, stdio: 'ignore'
  });
  serverChild = child;
  child.on('error', e => console.error('server spawn error', e));
  const probe = () => new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/', timeout: 1200 }, res => {
      res.resume();
      resolve(res.statusCode === 200);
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

/* ---------------- 测试框架（继续跑完所有场景） ---------------- */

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
    const sel = s => page.locator(s);
    const txt = s => sel(s).textContent();
    const value = s => sel(s).inputValue();
    const witness = () => value('#witnessText');
    const waitTotal = (exp, timeout = 15000) => page.waitForFunction(
      w => document.querySelector('#totalTickets').textContent === w && !document.querySelector('#computeMeta .spinner'),
      String(exp), { timeout });
    const waitIdle = () => page.waitForFunction(() => !document.querySelector('#computeMeta .spinner'), null, { timeout: 15000 });
    const importFile = f => sel('#fileInput').setInputFiles(f);
    const load = async (label, expected) => { await importFile(files[label]); await waitTotal(expected); };
    const nums = () => sel('.affix-inclusion .num').evaluateAll(nodes => nodes.map(n => n.textContent.trim().split(/\s+/)[0]));
    const row = id => sel('.affix-row').filter({ has: sel('.gid').filter({ hasText: new RegExp('^#' + id + '$') }) });
    const act = (id, name) => row(id).locator('[data-act="' + name + '"]').click();
    const chips = () => sel('#requireChips .chip').allTextContents();
    const lookup = async v => {
      await sel('#ticketInput').fill(String(v));
      await sel('#lookupBtn').click();
      await page.waitForTimeout(60);
      return await sel('.lr-interval').count() ? {
        ids: (await sel('.lr-piece .mono').allTextContents()).filter(x => x.includes('#')).map(x => +x.match(/#(\d+)/)[1]),
        interval: await txt('.lr-interval')
      } : await txt('#lookupResult');
    };
    const shot = n => page.screenshot({ path: path.join(QA_DIR, 'accept-' + n + '.png'), fullPage: true });

    await page.goto(`http://127.0.0.1:${PORT}/`);

    await scenario('A 自动载入样例：21 票 / 分子 / 票号5区间 / 剪贴板见证逐字一致', async () => {
      await waitTotal(21);
      assert.deepEqual(await nums(), ['15', '2', '16', '9']);
      assert.deepEqual(await lookup(5), { ids: [11, 31], interval: '[4, 7)' });
      await sel('#copyWitness').click();
      const snippet = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(snippet, await witness());
      assert.ok(snippet.includes('输入票号: 5') && snippet.includes('合法整件总票数 = 21') && snippet.includes('入选票数=15'));
      await shot('sample');
    });

    await scenario('B 清空后从文件导入仓库样例', async () => {
      await sel('#resetData').click();
      assert(await sel('#emptyState').isVisible());
      await importFile(files.sample);
      await waitTotal(21);
      assert.deepEqual(await nums(), ['15', '2', '16', '9']);
    });

    await scenario('C 票号越界：错误文本含闭区间 [0,20]、输入框 invalid、见证保留输入行', async () => {
      const out = await lookup(21);
      assert.ok(out.includes('[0, 20]'), JSON.stringify(out));
      assert(await sel('#ticketInput.invalid').isVisible());
      await sel('#copyWitness').click();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(copied, await witness());
      assert.ok(copied.split('\n').some(l => l.startsWith('输入票号: 21')));
    });

    await scenario('D tagged：双必备标签恰选2恰5点 → 2 票；上限7 → 3 票；chip 可移除', async () => {
      await load('tagged', 2);
      assert.deepEqual(await nums(), ['1', '1', '1', '1']);
      assert.deepEqual(await lookup(0), { ids: [11, 31], interval: '[0, 1)' });
      assert.deepEqual(await lookup(1), { ids: [12, 21], interval: '[1, 2)' });
      await sel('#pointMax').fill('7'); await waitIdle(); await waitTotal(3);
      assert.deepEqual(await nums(), ['1', '1', '2', '2']);
      assert.equal((await chips()).length, 2);
      await sel('#requireChips button').first().click(); await waitIdle();
      assert.equal((await chips()).length, 1);
    });

    await scenario('E weighted：倒序数组黄金分子、边界区间、恰选1时不选在前', async () => {
      await load('weighted', 39);
      assert.deepEqual(await nums(), ['24', '15', '25', '14']);
      const edges = {};
      for (const t of [9, 10, 23, 24]) edges[t] = await lookup(t);
      assert.deepEqual(edges, {
        9: { ids: [11, 30], interval: '[0, 10)' },
        10: { ids: [11, 40], interval: '[10, 24)' },
        23: { ids: [11, 40], interval: '[10, 24)' },
        24: { ids: [20, 30], interval: '[24, 39)' }
      });
      await sel('#pickMin').fill('1');
      await sel('#pickMax').fill('1');
      await sel('#pointMin').fill('1');
      await sel('#pointMax').fill('1');
      await sel('#requireChips button').click();
      await waitTotal(17);
      assert.deepEqual(await lookup(0), { ids: [30], interval: '[0, 5)' });
    });

    await scenario('F 锁定/互斥定位/焦点/解除/禁用零票，且零票后按钮可撤销闭环（上轮缺陷回归）', async () => {
      await load('weighted', 39);
      await act(20, 'lock'); await waitTotal(15);
      assert.deepEqual(await nums(), ['0', '15', '15', '0']);
      await act(11, 'lock');
      await sel('#alertBox.show').waitFor();
      const alert = await txt('#alertBox');
      assert(alert.includes('家族 2') && alert.includes('20 与') && alert.includes('11') && alert.includes('互斥'), alert);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'lockedField');
      await shot('conflict');
      // 再点一次 #11 的锁定 => 取消互斥，恢复 #20 单锁 15 票
      await act(11, 'lock'); await waitTotal(15);
      // 禁用 #30 => 0 票
      await act(30, 'disable'); await waitTotal(0);
      assert(await sel('#noSolution').isVisible());
      assert(await sel('#lookupPanel').isHidden());
      // 关键回归：零票时管理按钮仍在
      assert(await row(30).locator('[data-act="disable"]').isVisible());
      assert(await row(20).locator('[data-act="lock"]').isVisible());
      assert.equal((await witness()).match(/入选票数=0/g).length, 4);
      await shot('no-solution');
      // 撤销禁用 => 回到 [20,30] 15 票并可反查
      await act(30, 'disable'); await waitTotal(15);
      assert.deepEqual(await lookup(0), { ids: [20, 30], interval: '[0, 15)' });
      // 解除 #20 锁定 => 恢复全量 39 票
      await act(20, 'lock'); await waitTotal(39);
      assert.deepEqual(await nums(), ['24', '15', '25', '14']);
    });

    await scenario('G big：65535^8 全精度、8 分子相等、末票区间、剪贴板、越界闭区间', async () => {
      const n = (65535n ** 8n).toString();
      const last = (BigInt(n) - 1n).toString();
      await load('big', n);
      assert.deepEqual(await nums(), Array(8).fill(n));
      assert.deepEqual(await lookup(last), { ids: [1, 2, 3, 4, 5, 6, 7, 8], interval: '[0, ' + n + ')' });
      await sel('#copyWitness').click();
      const w = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(w, await witness());
      assert.ok(w.includes('合法整件总票数 = ' + n));
      assert.equal((w.match(new RegExp('入选票数=' + n, 'g')) || []).length, 8);
      assert.ok(w.includes('输入票号: ' + last) && w.includes('半开区间: [0, ' + n + ')'));
      const out = await lookup(n);
      assert(out.includes('[0, ' + last + ']') && (await sel('#ticketInput.invalid').isVisible()));
      await shot('big');
    });

    await scenario('H flat：48 条满额改 pick8 → 32440320 / 5406720，端到端 <8s', async () => {
      await load('flat', '12976128');
      const st = Date.now();
      await sel('#pickMax').fill('8');
      await sel('#pickMin').fill('8');
      await waitTotal('32440320');
      const ms = Date.now() - st;
      assert.deepEqual(await nums(), Array(48).fill('5406720'));
      assert.ok(ms < 8000, '端到端 ' + ms + 'ms');
      await shot('full-48');
    });

    await scenario('I dense：48 词缀/6 标签随机权重与参考 DP 48 分子一致，改点数下限 <8s', async () => {
      const ref = reference(dense);
      await load('dense', ref.total);
      assert.deepEqual(await nums(), ref.numerators);
      const reduced = Object.assign({}, dense, { points: [55, 128] });
      const refReduced = reference(reduced);
      const st = Date.now();
      await sel('#pointMin').fill('55');
      await waitTotal(refReduced.total);
      const ms = Date.now() - st;
      assert.deepEqual(await nums(), refReduced.numerators);
      assert.ok(ms < 8000, 'dense 端到端 ' + ms + 'ms');
      assert.equal(await txt('#totalTickets'), '4600749063726305664396471522497118136298094');
    });

    await scenario('J 数量边界：13 家族 / 49 词缀告警文案', async () => {
      await importFile(files.families);
      await page.waitForFunction(() => document.querySelector('#alertBox').textContent.includes('家族最多 12 个'), null, { timeout: 10000 });
      await importFile(files.affixes);
      await page.waitForFunction(() => document.querySelector('#alertBox').textContent.includes('词缀最多 48 条'), null, { timeout: 10000 });
    });

    await scenario('K absent 修正回归：必备标签「季节」无词缀携带也保留 → 0 票且 chip 仍在；移除后 29 票', async () => {
      await load('absent', '0');
      assert(await sel('#noSolution').isVisible());
      assert(await sel('#lookupPanel').isHidden());
      const cs = await chips();
      assert.equal(cs.length, 1, '导入的必备标签必须保留为 chip，实际 ' + JSON.stringify(cs));
      assert.ok(cs[0].includes('季节'));
      assert.equal(await sel('.affix-row').count(), 4, '零票时词缀行仍渲染');
      // 手动再添加同名标签（幂等）仍为 0
      await sel('#requireInput').fill('季节');
      await sel('#requireInput').press('Enter');
      await waitIdle();
      assert.equal(await txt('#totalTickets'), '0');
      // 移除该 chip => 无要求 => 29 票，分子 15/10/24/9，首票 [21,31] [0,4)
      await sel('#requireChips .chip').click();
      await waitTotal('29');
      assert.deepEqual(await nums(), ['15', '10', '24', '9']);
      assert.deepEqual(await lookup(0), { ids: [21, 31], interval: '[0, 4)' });
      await shot('tag-restored');
    });

    await scenario('L 指数写法 1e2 按 100 解析保持 21 票；非法 1.5 标红；恢复', async () => {
      await importFile(files.sample); await waitTotal(21);
      await sel('#pointMin').fill('0');
      await page.waitForFunction(() => document.querySelector('#witnessText').value.includes('合计点数区间: [0, 5]'), null, { timeout: 5000 });
      await sel('#pointMax').fill('1e2');
      // 总票数始终是 21，不能用 waitTotal 同步；直接等见证文本反映新区间（防抖重算后）
      await page.waitForFunction(() => document.querySelector('#witnessText').value.includes('合计点数区间: [0, 100]'), null, { timeout: 5000 });
      const wLine = (await witness()).split('\n').find(l => l.startsWith('合计点数区间:'));
      assert.ok(wLine.includes('[0, 100]'), wLine);
      assert.equal(await value('#pointMax'), '1e2');
      await sel('#pointMax').fill('1.5');
      await page.waitForFunction(() => document.querySelector('#pointMax').classList.contains('invalid'), null, { timeout: 5000 });
      assert(await sel('#alertBox.show').isVisible());
      await sel('#pointMax').fill('5');
      await page.waitForFunction(() => !document.querySelector('#pointMax').classList.contains('invalid') &&
        document.querySelector('#witnessText').value.includes('合计点数区间: [0, 5]'), null, { timeout: 5000 });
      await waitTotal(21);
    });

    await scenario('M JSON 见证下载：BigInt 字符串完整、含票号查验', async () => {
      await importFile(files.sample); await waitTotal(21);
      await lookup(5);
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 10000 }),
        sel('#exportJsonBtn').click()
      ]);
      const dlPath = path.join(TMP, 'witness.json');
      await download.saveAs(dlPath);
      const j = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
      assert.equal(j.totals.totalTickets, '21');
      assert.equal(j.numerators.find(n => n.affixId === 11).inclusionTickets, '15');
      assert.equal(j.ticketQuery.found, true);
      assert.equal(j.ticketQuery.range.start, '4');
      assert.equal(j.ticketQuery.range.end, '7');
    });

    await scenario('N file:// 直开 web/index.html 自动载入 21 票、UTF-8', async () => {
      const filePage = await ctx.newPage();
      const fileErrors = [];
      filePage.on('pageerror', e => fileErrors.push(e.message));
      await filePage.goto(pathToFileURL(path.join(ROOT, 'web', 'index.html')).href);
      await filePage.waitForFunction(() => document.querySelector('#totalTickets').textContent === '21', null, { timeout: 15000 });
      assert.equal(await filePage.evaluate(() => document.characterSet), 'UTF-8');
      assert.equal(fileErrors.length, 0, fileErrors.join('; '));
      await filePage.screenshot({ path: path.join(QA_DIR, 'accept-file.png'), fullPage: false });
      await filePage.close();
    });

    await scenario('O 主页面无未捕获 JS 错误', async () => {
      assert.deepEqual(pageErrors, [], pageErrors.join('\n'));
    });

    // 暗色主题与手机视口截图（人工视觉复核）
    try {
      const darkCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
      const dp = await darkCtx.newPage();
      await dp.goto(`http://127.0.0.1:${PORT}/`);
      await dp.waitForFunction(() => document.querySelector('#totalTickets').textContent === '21', null, { timeout: 15000 });
      await dp.fill('#ticketInput', '5');
      await dp.click('#lookupBtn');
      await dp.waitForSelector('.lr-interval');
      await dp.screenshot({ path: path.join(QA_DIR, 'accept-dark.png'), fullPage: true });
      await darkCtx.close();
      const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true });
      const mp = await mobCtx.newPage();
      await mp.goto(`http://127.0.0.1:${PORT}/`);
      await mp.waitForFunction(() => document.querySelector('#totalTickets').textContent === '21', null, { timeout: 15000 });
      await mp.screenshot({ path: path.join(QA_DIR, 'accept-mobile.png'), fullPage: true });
      await mobCtx.close();
      results.push({ name: 'P 暗色/手机截图', ok: true, ms: 0 });
      console.log('  PASS  P 暗色/手机截图');
    } catch (e) { results.push({ name: 'P 暗色/手机截图', ok: false, error: e.message }); console.log('  FAIL  P 暗色/手机截图: ' + e.message); }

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
    console.log('全部通过。截图见 .qa/accept-*.png');
  }
};

run().catch(e => { console.error('QA 脚本致命错误:', e); process.exit(1); });
