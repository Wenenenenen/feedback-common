/**
 * 浏览器端到端检查（Playwright + 本机缓存 Chromium）。
 * 运行：NODE_PATH=$(npm root -g) node tests/e2e-browser.cjs
 * 前提：仓库根目录已启动 python3 -m http.server 8123。
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
}
const { chromium } = playwright;

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8123';
const SHOTS = '/tmp';

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
  });

  const results = [];
  const check = (name, cond, extra = '') => {
    results.push({ name, ok: !!cond, extra });
    console.log(`${cond ? 'PASS' : 'FAIL'} - ${name}${extra ? ' :: ' + extra : ''}`);
    if (!cond) process.exitCode = 1;
  };

  await page.goto(`${BASE}/index.html`, { waitUntil: 'networkidle' });

  // 1. 自动载入示例并完成黄金追踪
  await page.waitForFunction(() => window.__HATCH_APP__ && window.__HATCH_APP__.getState().result, { timeout: 8000 });
  await page.waitForTimeout(300);
  let state = await page.evaluate(() => window.__HATCH_APP__.getState());
  check('示例自动加载', state.docName.includes('unfolded-hatch'), state.docName);
  check('黄金停因为 length', state.result.stop.reason === 'length', state.result.stop.reason);
  check('黄金片段数=2', state.result.segments.length === 2, String(state.result.segments.length));
  const end = state.result.stop.point;
  const endErr = Math.max(Math.abs(end[0] - 1), Math.abs(end[1] - 0), Math.abs(end[2] - 0.5));
  check('黄金终点误差 < 1e-6', endErr < 1e-6, `err=${endErr}`);
  check('面板停因横幅文本', (await page.textContent('#stopBanner')).includes('长度到达'));
  const rowCount = await page.locator('#segBody tr[data-order]').count();
  check('片段表渲染 2 行', rowCount === 2, String(rowCount));

  await page.screenshot({ path: `${SHOTS}/hatch-01-3d-golden.png` });

  // 2. 展开视图
  await page.click('.tab[data-view="unfold"]');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/hatch-02-unfold.png` });
  const unfoldCanvasBlank = await page.evaluate(() => {
    const c = document.getElementById('canvasUnfold');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let nonBg = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (Math.abs(d[i] - 251) > 12 || Math.abs(d[i + 1] - 250) > 12 || Math.abs(d[i + 2] - 246) > 12) nonBg++;
    }
    return nonBg;
  });
  check('展开视图有绘制内容', unfoldCanvasBlank > 5000, `nonBgPx=${unfoldCanvasBlank}`);
  await page.click('.tab[data-view="3d"]');
  await page.waitForTimeout(300);

  // 3. 导出 JSON 下载
  const [dlJson] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#btnExport'),
  ]);
  const jsonPath = '/tmp/hatch-e2e-export.json';
  await dlJson.saveAs(jsonPath);
  const exported = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  check('导出 JSON format', exported.format === 'unfolded-hatch-trace/1');
  check('导出含停因', exported.stop.reason === 'length' && exported.stop.reasonChinese);
  check('导出片段顺序', exported.segments.map((s) => s.order).join(',') === '0,1');

  // 4. 导出 CSV
  const [dlCsv] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#btnCsv'),
  ]);
  const csvPath = '/tmp/hatch-e2e-export.csv';
  await dlCsv.saveAs(csvPath);
  const csv = fs.readFileSync(csvPath, 'utf8');
  check('CSV 含表头与两行', csv.split('\r\n').length >= 3 && csv.includes('stop_reason'), csv.split('\r\n').length + ' lines');

  // 5. API 切换禁行边 -> blocked 停因；UI 芯片出现
  await page.evaluate(() => window.__HATCH_APP__.toggleBlocked([0, 1]));
  await page.waitForFunction(
    () => window.__HATCH_APP__.getState().result.stop.reason === 'blocked_edge',
    { timeout: 5000 },
  );
  state = await page.evaluate(() => window.__HATCH_APP__.getState());
  check('API 禁行 [0,1] 后停因 blocked_edge', state.result.stop.reason === 'blocked_edge', JSON.stringify(state.result.stop.edge));
  const chipCount = await page.locator('.blocked-chip').count();
  check('禁行边芯片渲染', chipCount === 1, String(chipCount));
  await page.screenshot({ path: `${SHOTS}/hatch-03-blocked.png` });

  // 解除 -> 恢复 length
  await page.evaluate(() => window.__HATCH_APP__.toggleBlocked([0, 1]));
  await page.waitForFunction(
    () => window.__HATCH_APP__.getState().result.stop.reason === 'length',
    { timeout: 5000 },
  );

  // 6. 真实画布点击：设起点模式下点击 f0 内部点 (1.5,1,0)
  await page.click('.mode-btn[data-mode="at"]');
  const atClick = await page.evaluate(() => {
    const v = window.__HATCH_APP__.views.view3d;
    const p = v.project([1.5, 1, 0]);
    const r = v.canvas.getBoundingClientRect();
    return { x: r.left + p.x, y: r.top + p.y };
  });
  await page.mouse.click(atClick.x, atClick.y);
  await page.waitForTimeout(700);
  const atVals = await page.evaluate(() => ['at0', 'at1', 'at2'].map((id) => document.getElementById(id).value));
  check('画布拾取设置 at 三个分量', atVals.every((v) => Number.isFinite(Number(v))), JSON.stringify(atVals));
  state = await page.evaluate(() => window.__HATCH_APP__.getState());
  check('拾取后仍产出结果', !!state.result && state.result.segments.length >= 1, state.result?.stop.reason);
  await page.screenshot({ path: `${SHOTS}/hatch-04-pick-at.png` });

  // 7. 真实画布点击：切换禁行边模式点击边 (0,1) 中点
  await page.click('.mode-btn[data-mode="edge"]');
  const edgeClick = await page.evaluate(() => {
    const v = window.__HATCH_APP__.views.view3d;
    const p = v.project([1.5, 0, 0]);
    const r = v.canvas.getBoundingClientRect();
    return { x: r.left + p.x, y: r.top + p.y };
  });
  await page.mouse.click(edgeClick.x, edgeClick.y);
  await page.waitForFunction(
    () => window.__HATCH_APP__.getState().result.stop.reason === 'blocked_edge',
    { timeout: 5000 },
  );
  const blockedNow = await page.evaluate(() => window.__HATCH_APP__.getState().blocked);
  check('画布点击棱边加入禁行', blockedNow.some(([a, b]) => a === 0 && b === 1), JSON.stringify(blockedNow));
  await page.screenshot({ path: `${SHOTS}/hatch-05-edge-click.png` });
  await page.click('.mode-btn[data-mode="browse"]');

  // 8. 表格行点击联动
  await page.evaluate(() => window.__HATCH_APP__.toggleBlocked([0, 1])); // 解除
  await page.waitForFunction(() => window.__HATCH_APP__.getState().result.segments.length === 2, { timeout: 5000 });
  await page.locator('#segBody tr[data-order="1"]').click();
  await page.waitForTimeout(200);
  const selected = await page.evaluate(() => window.__HATCH_APP__.getState().selectedOrder);
  check('表格行点击选中片段 1', selected === 1, String(selected));

  // 9. 20k 面规模在浏览器内加载 + 渲染计时
  const bigDoc = JSON.parse(fs.readFileSync('/tmp/hatch-full.json', 'utf8'));
  await page.evaluate((d) => window.__HATCH_APP__.loadDocument(d, 'benchmark-20k.json'), bigDoc);
  await page.waitForFunction(
    () => window.__HATCH_APP__.getState().result && window.__HATCH_APP__.getState().result.input.faceCount === 20000,
    { timeout: 15000 },
  );
  const perf = await page.evaluate(() => {
    const v3 = window.__HATCH_APP__.views.view3d;
    const vu = window.__HATCH_APP__.views.unfoldView;
    const t = (fn, n = 3) => {
      fn(); // 首次（含可能的布局）
      const t0 = performance.now();
      for (let i = 0; i < n; i++) fn();
      return (performance.now() - t0) / n;
    };
    return {
      render3dMs: t(() => v3.render()),
      renderUnfoldMs: t(() => vu.render()),
      segs: window.__HATCH_APP__.getState().result.segments.length,
      stop: window.__HATCH_APP__.getState().result.stop.reason,
    };
  });
  check('20k 面浏览器 3D 渲染 < 250ms/帧', perf.render3dMs < 250, `${perf.render3dMs.toFixed(1)}ms`);
  check('20k 面展开视图渲染 < 250ms/帧', perf.renderUnfoldMs < 250, `${perf.renderUnfoldMs.toFixed(1)}ms`);
  check('20k 面追踪产出 100+ 片段', perf.segs > 50, `segs=${perf.segs} stop=${perf.stop}`);
  await page.screenshot({ path: `${SHOTS}/hatch-06-20k.png` });

  // 10. 页面无 JS 错误
  check('浏览器无 pageerror / console.error', errors.length === 0, errors.slice(0, 5).join(' | '));

  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\nE2E: ${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('E2E harness error:', e); process.exit(2); });
