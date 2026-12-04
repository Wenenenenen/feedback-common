/* 浏览器端到端校验：node test/ui-check.js
 * 依赖全局 Playwright（运行时用 NODE_PATH=$(npm root -g)）。
 * 会自行在 127.0.0.1:8123 启动 python 静态服务器。
 */
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');

let chromium;
try { ({ chromium } = require('playwright')); }
catch (e) {
  try { ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright')); }
  catch (e2) { console.error('无法加载 playwright:', e2.message); process.exit(2); }
}

const REPO = path.join(__dirname, '..');
const SHOT_DIR = '/tmp/tide-shots';
fs.mkdirSync(SHOT_DIR, { recursive: true });
const PORT = 8123;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log(`  ✓ ${name}`); }
  else { failures++; console.error(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}

function waitForServer() {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const req = http.get(`${BASE}/index.html`, (res) => { res.resume(); resolve(); });
      req.on('error', () => { if (Date.now() - t0 > 15000) reject(new Error('server timeout')); else setTimeout(tick, 200); });
    };
    tick();
  });
}

(async () => {
  const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: REPO, stdio: 'ignore' });
  server.on('error', (e) => { console.error('server spawn failed', e); process.exit(2); });
  await waitForServer();

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--force-color-profile=srgb'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => consoleErrors.push('PAGEERROR: ' + err.message));

  try {
    console.log('\n[1] 加载样例页面');
    await page.goto(`${BASE}/index.html`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.TideApp && window.TideApp.ready === true, null, { timeout: 15000 });
    await page.waitForTimeout(300);
    let st = await page.evaluate(() => window.TideApp.getState());
    check('自动读取 samples/tide-map.json（3×3）', st.width === 3 && st.height === 3, JSON.stringify({ w: st.width, h: st.height, src: st.source }));
    check('E 矩阵正确', JSON.stringify(st.inflow) === JSON.stringify([0, 1, 3, 1, 1, 4, 2, 2, 5]), JSON.stringify(st.inflow));
    check('初始选中第一个海口 (0,0)', st.selected && st.selected.r === 0 && st.selected.c === 0);
    await page.screenshot({ path: path.join(SHOT_DIR, '01-initial.png') });

    console.log('\n[2] 点击格子 (2,1) 查看裁决路线');
    let pt = await page.evaluate(() => window.TideApp.cellClientCenter(2, 1));
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction(() => {
      const el = document.querySelector('#cell-content [data-metric="inflow"]');
      return el && el.textContent === '2';
    }, null, { timeout: 5000 });
    st = await page.evaluate(() => window.TideApp.getState());
    check('选中态为 (2,1)', st.selected.r === 2 && st.selected.c === 1);
    check('路线为 00→10→11→21（3 步）',
      JSON.stringify(st.route.cells) === JSON.stringify([[0, 0], [1, 0], [1, 1], [2, 1]]),
      JSON.stringify(st.route.cells));
    check('路线所需水位 = 2', st.route.requiredLevel === 2);
    const panelText = await page.textContent('#cell-content');
    check('面板含裁决规则说明', panelText.includes('从所选格起逐格比较') && panelText.includes('字典序'));
    check('面板列出 4 个路线格', await page.locator('.route-row').count() === 4);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-route--2-1.png') });

    console.log('\n[3] 点击 (1,2)：平局应选穿堤顶 4 的顶路');
    pt = await page.evaluate(() => window.TideApp.cellClientCenter(1, 2));
    await page.mouse.click(pt.x, pt.y);
    await page.waitForFunction(() => document.querySelector('#cell-content [data-metric="inflow"]')?.textContent === '4', null, { timeout: 5000 });
    st = await page.evaluate(() => window.TideApp.getState());
    check('路线为 00→01→02→12', JSON.stringify(st.route.cells) === JSON.stringify([[0, 0], [0, 1], [0, 2], [1, 2]]),
      JSON.stringify(st.route.cells));
    check('路线经过 crest=4 堤', st.route.cells.length === 4);
    const dikeBadge = await page.locator('.route-row .badge.dike').first().textContent();
    check('路线行显示堤顶徽章', dikeBadge.includes('4'), dikeBadge);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-route-1-2.png') });

    console.log('\n[4] 点击堤线并编辑堤顶标高（真实 DOM 输入）');
    const bkey = st.barriers[0].key;
    const bp = await page.evaluate((k) => window.TideApp.barrierClientMidpoint(k), bkey);
    await page.mouse.click(bp.x, bp.y);
    await page.waitForSelector('#barrier-panel:not([hidden]) #crest-input', { timeout: 5000 });
    const crestVal = await page.inputValue('#crest-input');
    check('堤线点击选中且编辑器显示 crest=4', crestVal === '4', crestVal);
    await page.locator('#crest-input').fill('1');
    await page.waitForTimeout(150);
    st = await page.evaluate(() => window.TideApp.getState());
    check('堤顶已改为 1 并写回状态', st.barriers[0].crest === 1);
    // 列表中的同名输入应同步
    const listVal = await page.inputValue(`input[data-list-key="${bkey}"]`);
    check('挡水边列表输入同步为 1', listVal === '1', listVal);
    await page.locator('#crest-input').fill('4');
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(SHOT_DIR, '04-barrier-edit.png') });

    console.log('\n[5] 真实文件导入 samples/tide-map.json');
    await page.setInputFiles('#file-input', path.join(REPO, 'samples', 'tide-map.json'));
    await page.waitForFunction(() => window.TideApp.getState().source.includes('tide-map.json'), null, { timeout: 5000 });
    st = await page.evaluate(() => window.TideApp.getState());
    check('导入后回到 3×3 样例', st.width === 3 && st.height === 3 && st.selected.r === 0 && st.selected.c === 0);

    console.log('\n[6] 导出当前路线 JSON（真实下载）');
    await page.evaluate(() => window.TideApp.selectCell(1, 2));
    const [routeDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-export-route'),
    ]);
    const routePath = await routeDownload.path();
    const routeJson = JSON.parse(fs.readFileSync(routePath, 'utf8'));
    check('路线导出文件名含 r1-c2', /tide-route-r1-c2\.json/.test(routeDownload.suggestedFilename()), routeDownload.suggestedFilename());
    check('导出 JSON selectedCell=[1,2] 且 3 步',
      JSON.stringify(routeJson.selectedCell) === '[1,2]' && routeJson.steps === 3,
      JSON.stringify({ sel: routeJson.selectedCell, steps: routeJson.steps }));
    check('导出 JSON 含裁决规则与跨堤记录',
      Array.isArray(routeJson.tieBreak) && routeJson.crossedBarriers.some((b) => b.crest === 4));

    console.log('\n[7] 导出整张标高图 JSON + PNG');
    const [inflowDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-export-inflow'),
    ]);
    const inflowJson = JSON.parse(fs.readFileSync(await inflowDownload.path(), 'utf8'));
    check('标高图导出含 3×3 inflow 矩阵',
      JSON.stringify(inflowJson.inflow) === JSON.stringify([[0, 1, 3], [1, 1, 4], [2, 2, 5]]));
    check('标高图导出含 flooded/depth/barriers',
      Array.isArray(inflowJson.flooded) && Array.isArray(inflowJson.depth) && inflowJson.barriers.length === 1);
    const [pngDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-export-png'),
    ]);
    const pngPath = await pngDownload.path();
    const pngBuf = fs.readFileSync(pngPath);
    check('PNG 导出是合法 PNG（魔数）', pngBuf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${pngBuf.length} bytes`);

    console.log('\n[8] 1×3 单线堤：改水位 + 改堤顶验证淹没法则');
    const custom = {
      height: [[0, 0, 0]],
      inlets: [[0, 0]],
      barriers: [{ a: [0, 0], b: [0, 1], crest: 5 }],
      level: 3,
    };
    await page.evaluate((d) => window.TideApp.loadData(d, 'custom-1x3.json'), custom);
    st = await page.evaluate(() => window.TideApp.getState());
    check('1×3 初始 E=[0,5,5]，level3 仅海口淹',
      JSON.stringify(st.inflow) === JSON.stringify([0, 5, 5]) && st.floodedCount === 1,
      JSON.stringify({ e: st.inflow, f: st.floodedCount }));
    await page.evaluate(() => window.TideApp.setBarrierCrest(1, 2));
    st = await page.evaluate(() => window.TideApp.getState());
    check('堤顶降到 2 后 E=[0,2,2]，level3 三格全淹（等号/超过）',
      JSON.stringify(st.inflow) === JSON.stringify([0, 2, 2]) && st.floodedCount === 3,
      JSON.stringify({ e: st.inflow, f: st.floodedCount }));
    // 真实滑块事件
    await page.$eval('#level-range', (el) => { el.value = '1'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    st = await page.evaluate(() => window.TideApp.getState());
    check('滑块把水位降到 1：E=[0,2,2] 时仅海口（E=0）淹', st.level === 1 && st.floodedCount === 1, `level=${st.level} f=${st.floodedCount}`);
    await page.screenshot({ path: path.join(SHOT_DIR, '05-custom-1x3.png') });

    console.log('\n[9] 512×512 压力：装载 + 计算 + 渲染无错误');
    const stress = await page.evaluate(() => {
      const W = 512, H = 512;
      const height = [];
      for (let r = 0; r < H; r++) {
        const row = [];
        for (let c = 0; c < W; c++) row.push((r * 7 + c * 13 + ((r * c) % 5)) % 12);
        height.push(row);
      }
      const barriers = [];
      for (let r = 0; r < H; r++) if (r !== 256) barriers.push({ a: [r, 255], b: [r, 256], crest: 6 + (r % 3) });
      const t0 = performance.now();
      const res = window.TideApp.loadData({ height, inlets: [[0, 0], [511, 511]], barriers, level: 4 }, 'stress-512.json');
      const ms = Math.round(performance.now() - t0);
      window.TideApp.selectCell(300, 400);
      const st2 = window.TideApp.getState();
      return { ok: res.ok, ms, n: st2.width * st2.height, flooded: st2.floodedCount, routeSteps: st2.route && st2.route.steps, e: st2.inflow[300 * 512 + 400] };
    });
    check('512 装载成功且 262144 格', stress.ok && stress.n === 262144, JSON.stringify(stress));
    check('512 装载+全量计算 < 2000ms', stress.ms < 2000, `${stress.ms}ms`);
    check('512 选路成功', stress.routeSteps > 0 && Number.isFinite(stress.e), JSON.stringify(stress));
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-stress-512.png') });

    console.log('\n[10] 移动端 390×844 布局');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.TideApp.loadData({
      height: [[0, 1, 3], [1, 0, 4], [2, 2, 5]],
      inlets: [[0, 0]],
      barriers: [{ a: [0, 0], b: [0, 1], crest: 4 }],
      level: 2,
    }, 'samples/tide-map.json'));
    await page.evaluate(() => window.TideApp.selectCell(1, 2));
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, '07-mobile.png'), fullPage: false });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
    check('移动端无横向页面溢出', overflow);

    console.log('\n[11] 控制台错误检查');
    const realErrors = consoleErrors.filter((t) => !/favicon|Failed to load resource.*favicon/i.test(t));
    check('无页面 JS 错误 / console.error', realErrors.length === 0, realErrors.slice(0, 5).join(' | '));
  } catch (e) {
    failures++;
    console.error('  ✗ UI 校验脚本异常:', e.stack || e);
    await page.screenshot({ path: path.join(SHOT_DIR, 'error.png') }).catch(() => {});
  } finally {
    await browser.close();
    server.kill();
  }

  console.log(`\n截图目录: ${SHOT_DIR}`);
  if (failures) { console.error(`\n${failures} 项检查失败`); process.exit(1); }
  console.log('\n全部 UI 检查通过');
})();
