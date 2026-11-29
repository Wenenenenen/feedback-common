/* 端到端测试：无头 Chromium 驱动真实页面（node tests/e2e.js）
 * 需要全局安装的 playwright（与仓库其它任务一致，不放进本项目依赖）。
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (e) {
  try {
    ({ chromium } = require(path.join(
      process.env.HOME, '.nvm/versions/node', process.version, 'lib/node_modules/playwright')));
  } catch (e2) {
    console.error('未找到 playwright；本测试仅用于开发期验证，页面本身零依赖。');
    process.exit(0);
  }
}

const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'combo-e2e-'));
let fails = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok - ' + name);
  else { fails++; console.error('FAIL - ' + name + (extra ? ' :: ' + extra : '')); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(PAGE);
  await page.waitForTimeout(300);

  // —— 样本重放 ——
  const rows = await page.$$eval('#traceBody tr', (rs) => rs.length);
  check('逐拍表 7 行（含第 0 拍初态）', rows === 7, 'rows=' + rows);
  const r3 = await page.$eval('#traceBody tr[data-beat="3"]', (tr) => tr.innerText);
  check('第 3 拍命中并取消 → 招式 2', /取消/.test(r3) && /招式 2/.test(r3), r3);
  const r4 = await page.$eval('#traceBody tr[data-beat="4"]', (tr) => tr.className);
  check('第 4 拍标记冻结', /frozen/.test(r4), r4);

  // —— 未取消原因 ——
  await page.click('#traceBody tr[data-beat="3"]');
  let reason = await page.$eval('#reasonBox', (el) => el.innerText);
  check('右栏第 3 拍解释为已取消', /已取消/.test(reason), reason);
  await page.click('#traceBody tr[data-beat="6"]');
  reason = await page.$eval('#reasonBox', (el) => el.innerText);
  check('第 6 拍原因为本招无取消窗', /没有取消窗/.test(reason), reason);
  await page.click('#traceBody tr[data-beat="4"]');
  reason = await page.$eval('#reasonBox', (el) => el.innerText);
  check('第 4 拍原因为冻结', /冻结/.test(reason), reason);

  // —— 单拍改键：下拉与键盘 ——
  await page.selectOption('#traceBody select.select-in[data-beat="1"]', 'null');
  let r3b = await page.$eval('#traceBody tr[data-beat="3"]', (tr) => tr.innerText);
  check('移除第 1 拍键后第 3 拍不再取消', !/取消/.test(r3b), r3b);
  await page.selectOption('#traceBody select.select-in[data-beat="1"]', '1');
  await page.click('#traceBody tr[data-beat="2"]');
  await page.keyboard.press('2');
  let v = await page.$eval('#traceBody select.select-in[data-beat="2"]', (s) => s.value);
  check('键盘 2 把第 2 拍设为键 2', v === '2', v);
  let r2 = await page.$eval('#traceBody tr[data-beat="2"]', (tr) => tr.innerText);
  check('第 2 拍未取消（命中限定未满足）', !/取消/.test(r2), r2);
  await page.keyboard.press('0');
  v = await page.$eval('#traceBody select.select-in[data-beat="2"]', (s) => s.value);
  check('键盘 0 恢复无键', v === 'null', v);

  // —— 加 / 删拍 ——
  const before = await page.$$eval('#traceBody tr', (rs) => rs.length);
  await page.click('#btnAddBeat');
  await page.waitForTimeout(50);
  const afterAdd = await page.$$eval('#traceBody tr', (rs) => rs.length);
  check('加一拍行数 +1', afterAdd === before + 1, before + '->' + afterAdd);
  await page.click('#btnDelBeat');
  await page.waitForTimeout(50);
  const afterDel = await page.$$eval('#traceBody tr', (rs) => rs.length);
  check('删一拍行数复原', afterDel === before, before + '->' + afterDel);

  // —— 搜索 / 载入 ——
  await page.click('#btnSample');
  await page.waitForTimeout(80);
  await page.click('#btnSearch');
  await page.waitForFunction(
    () => /首次达标|无解|未在预算内完成|场景有误/.test(document.querySelector('#resultBox').innerText),
    { timeout: 20000 });
  const result = await page.$eval('#resultBox', (el) => el.innerText);
  check('搜索得到第 6 拍首次达标', /第 6 拍首次达标/.test(result), result);
  check('载入按钮可用', (await page.$eval('#btnApplyResult', (b) => b.disabled)) === false);
  await page.click('#btnApplyResult');
  await page.waitForTimeout(80);
  const inputs = await page.$$eval('#traceBody select.select-in', (sels) => sels.map((s) => s.value));
  check('载入结果 = 1,null,2,null,null,null',
    JSON.stringify(inputs) === JSON.stringify(['1', 'null', '2', 'null', 'null', 'null']),
    JSON.stringify(inputs));

  // —— 无解 + 导出 ——
  await page.fill('#maxBeat', '2');
  await page.click('#btnSearch');
  await page.waitForFunction(
    () => /无解/.test(document.querySelector('#resultBox').innerText), { timeout: 15000 });
  const [dlNo] = await Promise.all([page.waitForEvent('download'), page.click('#btnExportResult')]);
  const expNo = JSON.parse(fs.readFileSync(await dlNo.path(), 'utf8'));
  check('无解可导出且标明 found=false', expNo.found === false && expNo.search.maxBeat === 2,
    JSON.stringify(expNo).slice(0, 160));

  // —— 有解导出含 240 拍 ——
  await page.fill('#maxBeat', '240');
  await page.click('#btnSearch');
  await page.waitForFunction(
    () => /首次达标/.test(document.querySelector('#resultBox').innerText), { timeout: 15000 });
  const [dlYes] = await Promise.all([page.waitForEvent('download'), page.click('#btnExportResult')]);
  const expYes = JSON.parse(fs.readFileSync(await dlYes.path(), 'utf8'));
  check('有解导出含 240 拍输入且 firstGoalBeat=6',
    expYes.found === true && expYes.firstGoalBeat === 6 && expYes.inputs.length === 240);
  check('导出前 6 拍匹配',
    JSON.stringify(expYes.inputs.slice(0, 6)) === JSON.stringify([1, null, 2, null, null, null]));

  // —— 非法导入保留当前 ——
  const badPath = path.join(TMP, 'bad.json');
  fs.writeFileSync(badPath, '{"keys":[1,1],"moves":[]}');
  await page.setInputFiles('#fileImport', badPath);
  await page.waitForTimeout(200);
  check('非法场景导入失败并保留当前',
    /失败/.test(await page.$eval('#importStatus', (el) => el.innerText)));
  check('导入失败后仍显示 6 拍', (await page.$$eval('#traceBody tr', (rs) => rs.length)) === 7);

  // —— 上限规模：96 招 / 240 拍 ——
  const big = {
    keys: [1, 2, 3, 4, 5, 6], bufferLife: 6, idle: 0, start: 1,
    moves: [{ id: 0, length: 1, hitFrame: null, freeze: 0, windows: [] }],
    inputs: new Array(240).fill(null), goal: { move: 1, minHits: 1 },
  };
  let seed = 1;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 1; i <= 95; i++) {
    const len = 1 + Math.floor(rnd() * 64);
    const hitFrame = rnd() < 0.5 ? Math.floor(rnd() * len) : null;
    const windows = [];
    for (let w2 = 0; w2 < 2; w2++) {
      const from = Math.floor(rnd() * len);
      const to = from + Math.floor(rnd() * (len - from));
      windows.push({ key: 1 + Math.floor(rnd() * 6), from, to, hitOnly: rnd() < 0.4,
        target: 1 + Math.floor(rnd() * 95) });
    }
    big.moves.push({ id: i, length: len, hitFrame, freeze: Math.floor(rnd() * 3), windows });
  }
  const bigPath = path.join(TMP, 'big.json');
  fs.writeFileSync(bigPath, JSON.stringify(big));
  await page.setInputFiles('#fileImport', bigPath);
  await page.waitForTimeout(400);
  check('96 招 / 240 拍导入成功',
    /已导入/.test(await page.$eval('#importStatus', (el) => el.innerText)));
  check('大场景逐拍表 241 行',
    (await page.$$eval('#traceBody tr', (rs) => rs.length)) === 241);

  // —— 手机布局无横向溢出 ——
  const p2 = await browser.newPage({ viewport: { width: 400, height: 900 } });
  await p2.goto(PAGE);
  await p2.waitForTimeout(300);
  const scrollW = await p2.evaluate(() => document.documentElement.scrollWidth);
  check('手机宽度无横向溢出', scrollW <= 401, 'scrollWidth=' + scrollW);

  check('无 console / page 错误', errors.length === 0, errors.join(' | '));

  await browser.close();
  console.log(fails ? '\n' + fails + ' FAIL' : '\nALL PASS');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
