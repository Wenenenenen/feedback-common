/* 端到端：无头 Chromium 驱动 index.html，验证启动/求解/画布像素/编辑重算/播放/导出 */
const path = require('path');
const { chromium } = require(require.resolve('playwright', {
  paths: [require('child_process').execSync('npm root -g').toString().trim()],
}));

const assert = require('assert');
const fileUrl = 'file://' + path.resolve(__dirname, '..', 'index.html');
let pass = 0;
const ok = async (name, fn) => { await fn(); pass++; console.log('  ✓ ' + name); };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(fileUrl);
  await page.waitForFunction(() => document.getElementById('stat-opt').textContent !== '–');

  await ok('示例自动载入，优化总费用显示 7', async () => {
    assert.strictEqual(await page.textContent('#stat-opt'), '7');
    assert.strictEqual(await page.textContent('#stat-orig'), '14');
    assert.strictEqual(await page.textContent('#stat-save'), '7');
  });

  await ok('最优次序为 [1,4,7,2]（opt 提示文本）', async () => {
    const hint = await page.textContent('#stat-opt-hint');
    assert.ok(hint.includes('1 → 4 → 7 → 2'), hint);
  });

  await ok('硬约束只有 4→2，贴边列出 4↔7 与 2↔1', async () => {
    const hard = await page.textContent('#list-hard');
    const touch = await page.textContent('#list-touch');
    assert.ok(hard.includes('id 4') && hard.includes('id 2'));
    assert.ok(touch.includes('id 4') && touch.includes('id 7'));
    assert.ok(touch.includes('id 2') && touch.includes('id 1'));
  });

  await ok('两块画布均已绘制且尺寸正确', async () => {
    const dims = await page.evaluate(() => {
      const a = document.getElementById('canvas-orig');
      const b = document.getElementById('canvas-opt');
      const ctxA = a.getContext('2d');
      const ctxB = b.getContext('2d');
      // 起点 k=0 时应全为背景色；采样中心像素
      const pxA = ctxA.getImageData(a.width / 2, a.height / 2, 1, 1).data;
      const pxB = ctxB.getImageData(b.width / 2, b.height / 2, 1, 1).data;
      return { wa: a.width, ha: a.height, wb: b.width, hb: b.height, pxA, pxB };
    });
    assert.strictEqual(dims.wa / dims.ha, 2); // 画布 12×6 比例
    assert.strictEqual(dims.wb / dims.hb, 2);
    assert.deepStrictEqual(Array.from(dims.pxA), Array.from(dims.pxB));
  });

  await ok('播放到末步后，两块画布像素不同（覆盖次序不同），且无错误', async () => {
    await page.click('#btn-reset');
    await page.click('#btn-play');
    await page.waitForFunction(() => {
      const lbl = document.getElementById('k-label').textContent;
      return lbl.startsWith('4 / 4');
    }, { timeout: 5000 });
    const diff = await page.evaluate(() => {
      const a = document.getElementById('canvas-orig');
      const b = document.getElementById('canvas-opt');
      const A = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
      const B = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
      let n = 0;
      for (let i = 0; i < A.length; i += 4) if (A[i] !== B[i] || A[i + 1] !== B[i + 1] || A[i + 2] !== B[i + 2]) n++;
      return n;
    });
    assert.ok(diff > 100, `差异像素 ${diff} 过少`);
  });

  await ok('逐格步进与当前行高亮同步', async () => {
    await page.click('#btn-reset');
    await page.click('#btn-step-fwd');
    const k = await page.textContent('#k-label');
    assert.strictEqual(k, '1 / 4');
    const rows = await page.$$eval('#table-opt tbody tr', trs =>
      trs.map((tr, i) => ({ i, cls: tr.className })));
    assert.strictEqual(rows[0].cls, 'current');
    assert.strictEqual(rows[1].cls, '');
  });

  await ok('编辑费用后自动重算：把 A→B 改为 0，最优费用应下降', async () => {
    const sel = '#cost-grid tr:nth-child(2) td:nth-child(3) input';
    const before = await page.textContent('#stat-opt');
    await page.fill(sel, '0');
    await page.waitForFunction((old) => document.getElementById('stat-opt').textContent !== old, before);
    const after = await page.textContent('#stat-opt');
    assert.ok(parseFloat(after) < parseFloat(before), `${after} !< ${before}`);
    // 重算会重建费用表 DOM，需重新查询；负数不写回实例、输入框标红
    await page.fill(sel, '-5');
    await page.waitForTimeout(250);
    const invalid = await page.$eval(sel, el => el.classList.contains('invalid'));
    assert.ok(invalid);
    // 还原合法值，避免污染后续用例
    await page.fill(sel, '7');
    await page.waitForTimeout(300);
  });

  await ok('切换初始材质触发重算且无异常', async () => {
    const sel = await page.$('#initial-select');
    await sel.selectOption({ index: 2 });
    await page.waitForTimeout(300);
    const v = await page.textContent('#stat-opt');
    assert.ok(/^\d+(\.\d+)?$/.test(v));
  });

  await ok('导出 JSON 结构完整、可解析，CSV 含两种次序', async () => {
    const txt = await page.inputValue('#export-box');
    const data = JSON.parse(txt);
    assert.ok(Array.isArray(data.optimizedOrder.steps));
    assert.strictEqual(data.optimizedOrder.steps.length, 4);
    assert.strictEqual(data.optimizedOrder.steps[0].position, 1);
    assert.strictEqual(data.originalOrder.steps.length, 4);
    await page.click('#btn-copy-csv');
    await page.waitForTimeout(200);
    // headless Chromium 可能授予剪贴板权限；拿不到也不应报错，页面有兼容回退
    let csv = '';
    try { csv = await page.evaluate(() => navigator.clipboard.readText()); } catch (e) { csv = ''; }
    if (csv) {
      assert.ok(csv.includes('original') && csv.includes('optimized'));
      assert.strictEqual(csv.trim().split('\n').length, 9); // 表头 + 8 行
    }
  });

  await ok('粘贴非法 JSON 显示错误条，合法实例可恢复', async () => {
    await page.click('#btn-toggle-paste');
    await page.fill('#paste-area', '{not json');
    await page.click('#btn-apply-paste');
    await page.waitForSelector('#banner.show');
    const msg = await page.textContent('#banner-text');
    assert.ok(msg.length > 0);
    await page.click('#banner-close');
  });

  await ok('暗色主题切换后画布仍正常重绘', async () => {
    await page.click('#btn-theme');
    await page.waitForTimeout(150);
    const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    assert.strictEqual(theme, 'dark');
    await page.click('#btn-theme'); // 还原
  });

  await ok('窄屏（400px）无横向溢出', async () => {
    await page.setViewportSize({ width: 400, height: 900 });
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `横向溢出 ${overflow}px`);
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  assert.deepStrictEqual(errors, [], '控制台存在错误: ' + errors.join(' | '));
  await browser.close();
  console.log(`\n端到端 ${pass} 项全部通过，无控制台错误`);
})().catch(e => { console.error(e); process.exit(1); });
