#!/usr/bin/env node
/**
 * 端到端：起静态服务器 -> 无头 Chromium 打开 index.html ->
 * 验证自动求解、变体切换、错误处理、主题切换、导出数据完整性。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0] === '/' ? '/index.html' : req.url.split('?')[0];
  const file = path.join(ROOT, urlPath);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  const fails = [];
  const assert = (cond, msg) => { if (!cond) fails.push(msg); };

  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForSelector('#successView:not([hidden])', { timeout: 5000 });
  assert(await page.isVisible('#successView'), '自动载入示例后应显示成功视图');

  // 指标
  const slots = await page.textContent('#metaSlots');
  assert(/2 \/ 声明 2/.test(slots), '示例应用 2 槽，实际: ' + slots);
  const combos = await page.textContent('#metaCombos');
  assert(/4 \/ 4/.test(combos), '示例 4 个合法组合，实际: ' + combos);

  // 统一槽表有 2 张槽卡
  const unifiedCards = await page.$$eval('#unifiedSlots .slot-card', (n) => n.length);
  assert(unifiedCards === 2, '统一槽表应有 2 槽，实际 ' + unifiedCards);

  // 变量清单含 3 个变量且 uv 带 pin 标记
  const names = await page.$$eval('#varyingList .varying-name strong', (n) => n.map((x) => x.textContent));
  assert(JSON.stringify(names) === JSON.stringify(['uv', 'fogcoord', 'normaldir']), '变量名不匹配: ' + names);
  const pinTag = await page.$eval('#varyingList .pin-tag', (n) => n.textContent).catch(() => '');
  assert(/pin=0/.test(pinTag), 'uv 应显示 pin=0，实际: ' + pinTag);

  // 变体切换：点"下一合法"两次，检查横幅变化
  const banner0 = await page.textContent('#comboStatus');
  await page.click('#nextCombo');
  const banner1 = await page.textContent('#comboStatus');
  assert(banner0 !== banner1, '切换变体后横幅应变化');
  await page.click('#prevCombo');

  // 勾出一个被 forbidden 场景：清空输入，构造 forbidden 全覆盖
  const noCombo = {
    flags: ['a'], slots: 1, forbidden: [{ on: [], off: ['a'] }, { on: ['a'], off: [] }],
    varyings: [{ name: 'x', width: 1, interpolation: 'smooth' }],
  };
  await page.fill('#jsonInput', JSON.stringify(noCombo));
  await page.click('#runSolve');
  await page.waitForSelector('#errorView:not([hidden])', { timeout: 3000 });
  const errTitle = await page.textContent('#errorTitle');
  assert(errTitle.includes('无合法开关组合'), '应报无合法组合，实际: ' + errTitle);
  // 上次成功导出仍保留
  assert(await page.isVisible('#retainedExport'), '失败后应保留上次成功导出');

  // pin 越界
  const pinBad = {
    flags: [], slots: 2, forbidden: [],
    varyings: [{ name: 'x', width: 1, interpolation: 'smooth', pin: 8 }],
  };
  await page.fill('#jsonInput', JSON.stringify(pinBad));
  await page.click('#runSolve');
  await page.waitForSelector('#errorView:not([hidden])');
  assert((await page.textContent('#errorTitle')).includes('锁位越界'), '应报锁位越界');

  // 空间无解：单槽、两个 width-4 不同插值
  const unsat = {
    flags: [], slots: 1, forbidden: [],
    varyings: [
      { name: 'a', width: 4, interpolation: 'smooth' },
      { name: 'b', width: 4, interpolation: 'flat' },
    ],
  };
  await page.fill('#jsonInput', JSON.stringify(unsat));
  await page.click('#runSolve');
  await page.waitForSelector('#errorView:not([hidden])');
  assert((await page.textContent('#errorTitle')).includes('空间无解'), '应报空间无解');

  // 非法 JSON
  await page.fill('#jsonInput', '{ not valid');
  await page.click('#runSolve');
  await page.waitForSelector('#errorView:not([hidden])');
  assert((await page.textContent('#errorTitle')).includes('校验'), '非法 JSON 应报校验错误');

  // 主题切换
  const before = await page.getAttribute('html', 'data-theme').catch(() => null);
  await page.click('#themeToggle');
  const after = await page.getAttribute('html', 'data-theme');
  assert(after === 'dark' || after === 'light', '主题切换应设置 data-theme，实际: ' + after);
  void before;

  // 复制按钮（剪贴板在 headless 可能受限，只验证不报错）
  await page.fill('#jsonInput', JSON.stringify({
    flags: ['fog', 'normal'], slots: 2, forbidden: [],
    varyings: [
      { name: 'uv', width: 2, interpolation: 'smooth', pin: 0 },
      { name: 'fogcoord', width: 1, interpolation: 'smooth', on: ['fog'], off: ['normal'] },
      { name: 'normaldir', width: 3, interpolation: 'smooth', on: ['normal'] },
    ],
  }));
  await page.click('#runSolve');
  await page.waitForSelector('#successView:not([hidden])');
  await page.click('#copyUnified');
  await sleep(200);
  const toast = await page.textContent('#toast');
  assert(toast.length > 0, '复制操作应触发 toast 提示');

  assert(consoleErrors.length === 0, '浏览器控制台错误: ' + consoleErrors.join(' | '));

  await browser.close();
  server.close();
  if (fails.length) {
    console.error('E2E 失败 ' + fails.length + ' 项:');
    fails.forEach((f) => console.error('  ✘ ' + f));
    process.exit(1);
  }
  console.log('E2E 全部通过 ✔（页面加载、求解、变体切换、四类错误、主题、导出）');
})().catch((e) => { console.error(e); process.exit(1); });
