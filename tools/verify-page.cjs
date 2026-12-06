/*
 * 浏览器端到端验证（Playwright，使用全局安装的 playwright 与缓存 chromium）。
 * 运行：NODE_PATH=$(npm root -g) node tools/verify-page.cjs
 * 覆盖：样例导入/起终点切换/行点击详情与地图标记、验收 3/4 场景、
 *      记录次序无关、满额 30k/120k 性能与 DOM 行数、明暗与手机截图。
 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const assert = require('node:assert/strict');

let chromium;
try { ({ chromium } = require('playwright')); }
catch (_) { ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright')); }

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const { buildStressGraph } = require('./stress-graph.js');

function startStaticServer() {
  const mime = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    const fp = path.normalize(path.join(ROOT, p));
    if (!fp.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
    fs.readFile(fp, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found: ' + p); }
      res.writeHead(200, { 'Content-Type': mime[path.extname(fp)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// ---- 验收场景夹具（与 tests/engine.test.js 同源语义） ----
function graphParallel() {
  return {
    start: 'S', end: 'T',
    nodes: [
      { id: 'S', xy: [0, 0] }, { id: 'A', xy: [2, 0] }, { id: 'T', xy: [4, 0] },
    ],
    roads: [
      { id: 1, a: 'S', b: 'A', cost: 1 },
      { id: 2, a: 'S', b: 'A', cost: 3 },
      { id: 3, a: 'A', b: 'T', cost: 1 },
    ],
  };
}
function graphDetourTie(sxId, saId) {
  return {
    start: 'S', end: 'T',
    nodes: [
      { id: 'S', xy: [0, 0] }, { id: 'A', xy: [2, 0] }, { id: 'B', xy: [4, 0] },
      { id: 'C', xy: [6, 0] }, { id: 'T', xy: [8, 0] },
      { id: 'X', xy: [3, 2.6] }, { id: 'Y', xy: [4, -2.6] },
    ],
    roads: [
      { id: saId, a: 'S', b: 'A', cost: 1 },
      { id: 11, a: 'A', b: 'B', cost: 1 },
      { id: 12, a: 'B', b: 'C', cost: 1 },
      { id: 13, a: 'C', b: 'T', cost: 1 },
      { id: sxId, a: 'S', b: 'X', cost: 1 },
      { id: 14, a: 'X', b: 'C', cost: 4 },
      { id: 15, a: 'A', b: 'Y', cost: 2 },
      { id: 16, a: 'Y', b: 'C', cost: 2 },
    ],
  };
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  const server = await startStaticServer();
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/index.html`;
  const browser = await chromium.launch({
    headless: true,
    executablePath: fs.existsSync('/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome')
      ? '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome' : undefined,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  const check = (name, fn) => Promise.resolve()
    .then(fn)
    .then(() => console.log('  PASS', name))
    .catch((e) => { console.error('  FAIL', name, '\n   ', e.message); errors.push(name + ': ' + e.message); });

  console.log('打开页面（自动载入内置样例）...');
  await page.goto(url, { waitUntil: 'load', timeout: 30000 });
  await page.waitForFunction(() => window.TrailApp && window.TrailApp.getResult(), null, { timeout: 15000 });
  await sleep(400); // 等首帧绘制
  await page.screenshot({ path: path.join(SHOTS, '01-sample.png') });

  await check('自动载入样例：基线 [1,2] 费用4、2 行表', async () => {
    const r = await page.evaluate(() => {
      const a = window.TrailApp.getResult();
      return { cost: a.baseline.cost, ids: a.baseline.roadIds, rows: a.rows.length, dom: document.querySelectorAll('#rowTbody tr[data-rid]').length };
    });
    assert.equal(r.cost, 4); assert.deepEqual(r.ids, [1, 2]); assert.equal(r.rows, 2); assert.equal(r.dom, 2);
  });

  await check('点击表格行 #1：改道 [5,2] 费用5，离开营地/回接溪边，地图有标记', async () => {
    await page.click('tr[data-id="1"]');
    await page.waitForSelector('#detailBody:not([hidden])', { timeout: 5000 });
    await sleep(250);
    const d = await page.evaluate(() => {
      const d = window.TrailApp.getDetour();
      return { ids: d.roadIds, cost: d.cost, leave: d.leave.nodeId, rejoin: d.rejoin.nodeId,
        markers: document.querySelectorAll('#screenLayer .marker-leave-svg, #screenLayer .marker-rejoin-svg').length,
        closedX: !!document.querySelector('#screenLayer .closed-x') };
    });
    assert.deepEqual(d.ids, [5, 2]); assert.equal(d.cost, 5);
    assert.equal(d.leave, '营地'); assert.equal(d.rejoin, '溪边');
    assert.equal(d.markers, 2); assert.ok(d.closedX);
    await page.screenshot({ path: path.join(SHOTS, '02-row-close1-detour.png') });
  });

  await check('点击表格行 #2：改道 [3,4] 费用6，离开营地/回接灯台', async () => {
    await page.click('tr[data-id="2"]');
    await sleep(200);
    const d = await page.evaluate(() => {
      const d = window.TrailApp.getDetour();
      return { ids: d.roadIds, cost: d.cost, leave: d.leave.nodeId, rejoin: d.rejoin.nodeId,
        detail: document.getElementById('dCost').textContent };
    });
    assert.deepEqual(d.ids, [3, 4]); assert.equal(d.cost, 6);
    assert.equal(d.leave, '营地'); assert.equal(d.rejoin, '灯台');
    assert.ok(d.detail.includes('6'));
    await page.screenshot({ path: path.join(SHOTS, '03-row-close2.png') });
  });

  await check('真实文件导入 samples/trail-closure-detours.json', async () => {
    await page.setInputFiles('#fileInput', path.join(ROOT, 'samples', 'trail-closure-detours.json'));
    await page.waitForFunction(() => document.getElementById('intakeNote').textContent.includes('trail-closure-detours.json'), null, { timeout: 5000 });
    await page.waitForSelector('#rowTbody tr[data-rid]', { timeout: 5000 });
    const n = await page.locator('#rowTbody tr[data-rid]').count();
    assert.equal(n, 2);
  });

  await check('切换起终点：终点改山嘴 → 基线 [3] 费用3；起点改溪边到灯台 → [2]', async () => {
    await page.selectOption('#endSelect', '2'); // 节点下标 2 = 山嘴
    await page.waitForFunction(() => window.TrailApp.getResult().endId === '山嘴');
    let r = await page.evaluate(() => ({ ids: window.TrailApp.getResult().baseline.roadIds, cost: window.TrailApp.getResult().baseline.cost }));
    assert.deepEqual(r.ids, [3]); assert.equal(r.cost, 3);
    await page.selectOption('#startSelect', '1'); // 溪边
    await page.selectOption('#endSelect', '3');   // 灯台
    await page.waitForFunction(() => window.TrailApp.getResult().startId === '溪边' && window.TrailApp.getResult().endId === '灯台');
    r = await page.evaluate(() => ({ ids: window.TrailApp.getResult().baseline.roadIds, cost: window.TrailApp.getResult().baseline.cost }));
    assert.deepEqual(r.ids, [2]); assert.equal(r.cost, 2);
    // 恢复样例默认
    await page.evaluate(() => window.TrailApp.loadSample());
    await page.waitForFunction(() => window.TrailApp.getResult().baseline.roadIds.join() === '1,2');
  });

  await check('验收3 场景：封便宜平行路费用4；封 A-T 不可达且详情显示不可达', async () => {
    await page.evaluate((g) => window.TrailApp.loadData(g), graphParallel());
    const r = await page.evaluate(() => {
      const a = window.TrailApp.getResult();
      return { base: a.baseline.roadIds, rows: a.rows.map((x) => ({ id: String(x.closureId), cost: x.cost, reach: x.reachable })) };
    });
    assert.deepEqual(r.base, [1, 3]);
    assert.deepEqual(r.rows.find((x) => x.id === '1'), { id: '1', cost: 4, reach: true });
    assert.deepEqual(r.rows.find((x) => x.id === '3'), { id: '3', cost: null, reach: false });
    await page.evaluate(() => window.TrailApp.selectRowById(3));
    await sleep(200);
    const d = await page.evaluate(() => ({ reach: window.TrailApp.getDetour().reachable,
      note: document.getElementById('dNote').textContent, badge: document.getElementById('detailBadge').textContent }));
    assert.equal(d.reach, false);
    assert.ok(d.note.includes('不可达'));
    assert.ok(d.badge.includes('不可达'));
    await page.screenshot({ path: path.join(SHOTS, '04-parallel-unreachable.png') });
  });

  await check('验收4a：SX 编号更小 → 封 B-C 选 S 出 C 回 [1,14,13]', async () => {
    await page.evaluate((g) => window.TrailApp.loadData(g), graphDetourTie(1, 10));
    const d = await page.evaluate(() => {
      window.TrailApp.selectRowById(12);
      const d = window.TrailApp.getDetour();
      return { ids: d.roadIds, leave: d.leave.nodeId, rejoin: d.rejoin.nodeId, cost: d.cost };
    });
    assert.equal(d.cost, 6); assert.deepEqual(d.ids, [1, 14, 13]);
    assert.equal(d.leave, 'S'); assert.equal(d.rejoin, 'C');
    await sleep(200);
    await page.screenshot({ path: path.join(SHOTS, '05-tie-s-leave.png') });
  });

  await check('验收4b：反转编号 → 选 A 出 C 回 [1,15,16,13]', async () => {
    await page.evaluate((g) => window.TrailApp.loadData(g), graphDetourTie(10, 1));
    const d = await page.evaluate(() => {
      window.TrailApp.selectRowById(12);
      const d = window.TrailApp.getDetour();
      return { ids: d.roadIds, leave: d.leave.nodeId, rejoin: d.rejoin.nodeId };
    });
    assert.deepEqual(d.ids, [1, 15, 16, 13]);
    assert.equal(d.leave, 'A'); assert.equal(d.rejoin, 'C');
    await sleep(200);
    await page.screenshot({ path: path.join(SHOTS, '06-tie-a-leave.png') });
  });

  await check('满额图 30000/120000：29999 行全为 30000，引擎<8s；虚拟表窗口渲染、远端行可定位', async () => {
    const big = buildStressGraph();
    const perf = await page.evaluate((g) => {
      const t0 = performance.now();
      const res = window.TrailApp.loadData(g);
      const loadWall = performance.now() - t0;
      return {
        engineMs: res.meta.totalMs, normalizeMs: res.meta.normalizeMs, analyzeMs: res.meta.analyzeMs,
        loadWallMs: loadWall,
        baseLen: res.baseline.rids.length, baseCost: res.baseline.cost, rows: res.rows.length,
        bad: res.rows.filter((r) => !r.reachable || r.cost !== 30000).length,
      };
    }, big);
    const tDom0 = Date.now();
    await page.waitForFunction(() => document.querySelectorAll('#rowTbody tr[data-rid]').length > 0, null, { timeout: 8000 });
    const firstRowMs = Date.now() - tDom0;
    const windowRows = await page.locator('#rowTbody tr[data-rid]').count();
    console.log('    perf:', JSON.stringify(perf), 'firstRowWaitMs:', firstRowMs, 'virtualWindowRows:', windowRows);
    assert.equal(perf.baseLen, 29999); assert.equal(perf.baseCost, 29999);
    assert.equal(perf.rows, 29999); assert.equal(perf.bad, 0);
    assert.ok(windowRows > 0 && windowRows < 120, '虚拟窗口行数异常: ' + windowRows);
    assert.ok(perf.engineMs < 8000, 'engine ' + perf.engineMs + 'ms');
    assert.ok(perf.loadWallMs < 8000, 'load wall ' + perf.loadWallMs + 'ms');
    // 选中中间行（按该行真实内部 rid）：虚拟表应滚动并渲染出选中行，地图局部缩放
    const midRid = await page.evaluate(() => window.TrailApp.getResult().rows[14999].closureRid);
    const dd = await page.evaluate((rid) => window.TrailApp.selectRowByRid(rid), midRid);
    assert.equal(dd.cost, 30000); assert.ok(!dd.rids.includes(midRid));
    const focusK = await page.evaluate(() => window.TrailApp.state.view.k);
    assert.ok(focusK > 30, '选中远端行后应局部放大，k=' + focusK);
    await page.waitForSelector(`#rowTbody tr.selected[data-rid="${midRid}"]`, { timeout: 5000 });
    await sleep(700);
    await page.screenshot({ path: path.join(SHOTS, '07-stress-mid-row.png') });
  });

  await check('暗色主题截图（样例 + 选中行）', async () => {
    await page.evaluate(() => window.TrailApp.loadSample());
    await page.waitForFunction(() => window.TrailApp.getResult().baseline.roadIds.join() === '1,2');
    await page.evaluate(() => window.TrailApp.selectRowById(1));
    await page.evaluate(() => window.TrailApp.setTheme('dark'));
    await sleep(500);
    await page.screenshot({ path: path.join(SHOTS, '08-dark.png') });
    const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--page').trim());
    assert.equal(bg, '#0b0e13');
  });

  await check('手机视口布局截图', async () => {
    const mp = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const merr = [];
    mp.on('pageerror', (e) => merr.push(e.message));
    await mp.goto(url, { waitUntil: 'load', timeout: 30000 });
    await mp.waitForFunction(() => window.TrailApp && window.TrailApp.getResult());
    await mp.evaluate(() => window.TrailApp.selectRowById(1));
    await sleep(600);
    await mp.screenshot({ path: path.join(SHOTS, '09-phone.png'), fullPage: true });
    assert.equal(merr.length, 0, merr.join('; '));
    await mp.close();
  });

  await sleep(200);
  await browser.close();
  server.close();

  if (errors.length) {
    console.error('\n页面错误/失败项：\n - ' + errors.join('\n - '));
    process.exit(1);
  }
  console.log('\nPAGE VERIFY ALL PASS');
}

main().catch((e) => { console.error(e); process.exit(1); });
