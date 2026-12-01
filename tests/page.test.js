#!/usr/bin/env node
'use strict';
/*
 * 浏览器级页面测试（需要 playwright + chromium）。
 * 运行：node tests/page.test.js   （或 npm run test:page）
 * 直接打开构建后的单文件 index.html（file://），验证无控制台错误与关键交互。
 */
const path = require('path');
const fs = require('fs');

function loadPlaywright() {
  try { return require('playwright'); } catch (e) {
    try {
      const { createRequire } = require('module');
      const globalRoot = require('child_process').execSync('npm root -g', { encoding: 'utf8' }).trim();
      const req = createRequire(path.join(globalRoot, 'noop.js'));
      return req('playwright');
    } catch (e2) {
      console.log('SKIP: 未找到 playwright（' + e.message + ' / ' + e2.message + '）');
      process.exit(0);
    }
  }
}
const { chromium } = loadPlaywright();

let pass = 0, fail = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  ok   ' + name); })
    .catch((err) => { fail++; console.log('  FAIL ' + name + '\n       ' + (err && err.message ? err.message : err)); });
}
function assert(c, m) { if (!c) throw new Error(m); }

(async () => {
  const pageUrl = 'file://' + path.join(__dirname, '..', 'index.html');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(pageUrl, { waitUntil: 'load' });
  await page.waitForTimeout(800);
  console.log('page tests — ' + pageUrl);

  await check('首屏载入布局风险样例：2 条风险、连线与卡片渲染、无控制台错误', async () => {
    await page.waitForSelector('.cmd-chip[data-cmd="graphics#0#3"]');
    assert((await page.textContent('#stat-risk')).trim() === '2', 'stat-risk 应为 2');
    assert(await page.locator('.issue-card').count() === 2, '应有 2 张风险卡');
    assert(await page.locator('#link-layer path.rlink').count() >= 2, '应有风险连线路径');
    assert((await page.textContent('#findings-list')).includes('LAYOUT_MISMATCH'), '列表含 LAYOUT_MISMATCH');
    assert(errors.length === 0, '控制台错误：' + errors.join(' | '));
  });

  await check('合法链式样例显示零风险空态', async () => {
    await page.selectOption('#sample-select', 'valid_chained_frame');
    await page.click('#btn-sample-load');
    await page.waitForTimeout(600);
    assert((await page.textContent('#stat-risk')).trim() === '0', '风险数应为 0');
    assert((await page.textContent('#findings-list')).includes('未发现风险'), '应显示零风险空态');
    assert(await page.evaluate(() => window.BHV.getReport().counts.coveredChains >= 2), '存在已覆盖链');
  });

  await check('乱序时间线样例零风险（等待先于发信）', async () => {
    await page.selectOption('#sample-select', 'out_of_order_timeline');
    await page.click('#btn-sample-load');
    await page.waitForTimeout(500);
    const ok = await page.evaluate(() => window.BHV.getReport().ok);
    assert(ok === true, 'out_of_order_timeline 应通过');
  });

  await check('死锁演示展示三环与环路横幅', async () => {
    await page.selectOption('#sample-select', 'demo_deadlock');
    await page.click('#btn-sample-load');
    await page.waitForTimeout(600);
    const cycle = await page.evaluate(() => window.BHV.getReport().semaphoreGraph.cycles[0].ids.join('>'));
    assert(cycle === 'sub_A_gfx>sub_B_compute>sub_C_transfer', '环 id 不符：' + cycle);
    await page.click('[data-tab="resources"]');
    await page.waitForTimeout(300);
    assert(await page.locator('.cycle-banner').count() === 1, '应有死锁横幅');
    assert((await page.textContent('.cycle-banner')).includes('sub_C_transfer'), '横幅含完整环');
  });

  await check('UI 一键修补：插入 1 条屏障后零风险；导出文件再导入零风险', async () => {
    await page.selectOption('#sample-select', 'layout_and_raw_hazards');
    await page.click('#btn-sample-load');
    await page.waitForTimeout(600);
    await page.click('#btn-repair');
    await page.waitForFunction(() => document.querySelector('#stat-risk').textContent === '0', { timeout: 8000 });
    const toast = await page.textContent('#toast');
    assert(toast.includes('已插入 1 条'), 'toast：' + toast);
    const repairedBarriers = await page.evaluate(() =>
      window.BHV.getDoc().submissions.reduce((n, s) => n + s.commands.filter((c) => c.type === 'barrier').length, 0));
    assert(repairedBarriers === 2, '修补后应有 2 条屏障（原 op1 + 新插入）');
    // 导出修补后的 JSON
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-export')
    ]);
    const dlPath = await download.path();
    const imported = path.join(require('os').tmpdir(), 'bhv-page-import.json');
    fs.copyFileSync(dlPath, imported);
    // 撤销回原始风险文档后，再导入刚导出的修补文件
    await page.click('#btn-undo');
    await page.waitForFunction(() => document.querySelector('#stat-risk').textContent === '2', { timeout: 8000 });
    await page.setInputFiles('#file-input', imported);
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('已导入'), { timeout: 5000 });
    await page.waitForTimeout(600);
    assert((await page.textContent('#stat-risk')).trim() === '0', '导入修补 JSON 后应零风险');
    assert(await page.evaluate(() => window.BHV.getReport().ok) === true);
  });

  await check('屏障编辑：选中 op1 修改掩码并应用，撤销可还原', async () => {
    // 当前是导入的修补文档；重新载入原始风险样例以便操作 op1
    await page.selectOption('#sample-select', 'layout_and_raw_hazards');
    await page.click('#btn-sample-load');
    await page.waitForTimeout(600);
    await page.click('.cmd-chip[data-cmd="graphics#0#1"]');
    await page.waitForTimeout(200);
    assert(await page.$('#barrier-id') !== null, '编辑器出现 id 输入');
    assert((await page.inputValue('#barrier-id')) === 'op1', '选中屏障 id 应为 op1');
    // 给 srcStageMask 增加 FRAGMENT_SHADER
    await page.click('#barrier-editor [data-act="toggle-stage"][data-side="src"][data-token="FRAGMENT_SHADER"]');
    await page.waitForTimeout(150);
    const chipOn = await page.getAttribute('#barrier-editor [data-act="toggle-stage"][data-side="src"][data-token="FRAGMENT_SHADER"]', 'class');
    assert(chipOn.includes('on'), '阶段芯片应变为选中');
    await page.click('#barrier-editor [data-act="apply-existing"]');
    await page.waitForTimeout(600);
    const edited = await page.evaluate(() => {
      const c = window.BHV.getDoc().submissions[0].commands[1];
      return c.srcStageMask.includes('FRAGMENT_SHADER');
    });
    assert(edited, '修改应写入文档');
    await page.click('#btn-undo');
    await page.waitForTimeout(600);
    const restored = await page.evaluate(() =>
      window.BHV.getDoc().submissions[0].commands[1].srcStageMask.includes('FRAGMENT_SHADER'));
    assert(!restored, '撤销应还原掩码');
  });

  await check('新增屏障流程：点命令 ＋ 打开表单，保存后命令数 +1 且可撤销', async () => {
    const before = await page.evaluate(() => window.BHV.getDoc().submissions[0].commands.length);
    await page.click('[data-insert-before="graphics#0#3"]');
    await page.waitForTimeout(200);
    assert(await page.locator('#barrier-editor [data-act="save-new"]').count() === 1, '出现新屏障保存按钮');
    await page.click('#barrier-editor [data-act="save-new"]');
    await page.waitForTimeout(700);
    const after = await page.evaluate(() => window.BHV.getDoc().submissions[0].commands.length);
    assert(after === before + 1, '应插入一条命令');
    await page.click('#btn-undo');
    await page.waitForTimeout(600);
    const back = await page.evaluate(() => window.BHV.getDoc().submissions[0].commands.length);
    assert(back === before, '撤销后命令数还原');
  });

  await check('4000 命令压力样例可加载且分析在预算内完成、页面无错误', async () => {
    const t0 = Date.now();
    await page.selectOption('#sample-select', 'stress');
    await page.click('#btn-sample-load');
    await page.waitForFunction(() => {
      const r = window.BHV.getReport();
      const m = document.querySelector('#lane-loading');
      return r && r.counts && r.counts.commands === 4000 && m && m.hidden === true;
    }, { timeout: 30000 });
    const ms = Date.now() - t0;
    const info = await page.evaluate(() => ({
      cmds: document.querySelectorAll('.cmd-chip').length,
      dots: document.querySelectorAll('.acc-dot').length,
      reportMs: window.BHV.getReport().durationMs
    }));
    console.log('       stress UI load ~' + ms + 'ms, chips=' + info.cmds + ' dots=' + info.dots + ' engine=' + info.reportMs + 'ms');
    assert(info.cmds === 4000, '应渲染 4000 个命令芯片');
    assert(info.dots === 10000, '应渲染 10000 个访存点');
    assert(info.reportMs < 1500, '引擎分析 ' + info.reportMs + 'ms < 1500');
    assert(errors.length === 0, '控制台错误：' + errors.join(' | '));
  });

  await check('420px 手机宽度页面无横向溢出', async () => {
    await page.setViewportSize({ width: 420, height: 900 });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(overflow <= 1, '横向溢出 ' + overflow + 'px');
  });

  await browser.close();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exit(1);
})().catch((e) => { console.error(e); process.exit(2); });
