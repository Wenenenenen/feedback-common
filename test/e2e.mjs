/*
 * e2e.mjs — 真实浏览器端到端 + 浏览器内满额性能（Playwright，零项目依赖）
 * 运行：node test/e2e.mjs
 *
 * 覆盖：
 *  - 静态服务器加载 index.html，自动 fetch samples/tutorial-route.json
 *  - 样例初始状态；筛选并点击 5 号通道开关；规则行状态联动；
 *    点开可绕过规则看到 [4, 5] 路线；CSV / JSON 导出内容与页面一致；
 *    再次关闭 5 号通道恢复必经；#fileInput 重新导入样例
 *  - 验收点 3 的零边路线、验收点 4 的 [3, 11] 字典序证据（经页面 API 装载）
 *  - 验收点 5：浏览器内装载 180000 条数据，点击「按编号开关」捷径，
 *    从点击到 20000 行全部可绕过 < 8s；关闭后全部恢复必经
 *  - 收集 console / pageerror
 */
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const { buildStressData } = require(path.join(ROOT, 'tools', 'stress-gen.cjs'));

let passed = 0, failed = 0;
function check(cond, name, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
}

/* ---------- 解析 Playwright（优先全局安装，其次项目 node_modules） ---------- */
function loadPlaywright() {
  try { return require('playwright'); } catch (_) { /* fall through */ }
  const globalPath = '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright';
  return require(globalPath);
}
const { chromium } = loadPlaywright();

/* ---------- 极简静态服务器 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
};
const server = http.createServer((req, res) => {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';
  const file = path.normalize(path.join(ROOT, urlPath));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found: ' + urlPath); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

function launchBrowser() {
  const args = ['--no-sandbox', '--disable-setuid-sandbox'];
  return chromium.launch({ headless: true, args }).catch(async () => {
    const cacheDir = path.join(os.homedir(), '.cache', 'ms-playwright');
    const shells = fs.existsSync(cacheDir)
      ? fs.readdirSync(cacheDir).filter((d) => d.startsWith('chromium_headless_shell-')).sort()
      : [];
    for (const d of shells.reverse()) {
      const exe = path.join(cacheDir, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (fs.existsSync(exe)) {
        console.log('  使用缓存 headless shell：' + exe);
        return chromium.launch({ headless: true, executablePath: exe, args });
      }
    }
    throw new Error('无法启动 Chromium，请先 npx playwright install chromium');
  });
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = 'http://127.0.0.1:' + port;
  console.log('静态服务器 ' + BASE);

  // 预备满额数据文件供页面 fetch
  const tmpDir = path.join(ROOT, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const stressPath = path.join(tmpDir, 'stress-180k.json');
  const stress = buildStressData();
  fs.writeFileSync(stressPath, JSON.stringify(stress));
  console.log('满额数据已生成 ' + (fs.statSync(stressPath).size / 1048576).toFixed(1) + ' MB，shortcutId=' + stress.meta.shortcutId);

  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + String(e)));

  try {
    await page.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.TutorialRoute && window.TutorialRoute.isReady &&
      document.querySelectorAll('#ruleBody tr.rule-row').length === 2, { timeout: 10000 });
    console.log('\n[E2E-1] 样例自动加载（fetch samples/tutorial-route.json）');
    const meta = await page.textContent('#datasetMeta');
    check(/tutorial-route\.json/.test(meta), '数据源为仓库样例文件', meta);
    const initialBadges = await page.$$eval('#ruleBody tr.rule-row .badge', (bs) => bs.map((b) => b.textContent.trim()));
    check(JSON.stringify(initialBadges) === JSON.stringify(['必经', '不可达']), '两行初始状态 [必经, 不可达]', initialBadges);
    check((await page.textContent('#statMandatory')).trim() === '1', '计数 必经=1');
    check((await page.textContent('#statUnreachable')).trim() === '1', '计数 不可达=1');
    check((await page.textContent('#statBypass')).trim() === '0', '计数 可绕过=0');

    console.log('\n[E2E-2] UI 开关 5 号通道 -> 规则联动 + 路线详情');
    await page.fill('#edgeFilter', '5');
    await page.waitForSelector('#edgeList .edge-row[data-edge-id="5"]', { timeout: 5000 });
    const edgeRows = await page.$$eval('#edgeList .edge-row', (rs) => rs.map((r) => r.dataset.edgeId));
    check(JSON.stringify(edgeRows) === JSON.stringify(['5']), '筛选「5」只剩 5 号通道', edgeRows);
    const cb5 = '#edgeList .edge-checkbox[data-edge-id="5"]';
    check(await page.isChecked(cb5) === false, '5 号通道初始为关闭（checkbox 未勾选）');
    await page.click(cb5);
    await page.waitForFunction(() => {
      const b = document.querySelector('#ruleBody tr.rule-row[data-rule-index="0"] .badge');
      return b && b.textContent.includes('可绕过');
    }, { timeout: 5000 });
    check((await page.textContent('#statBypass')).trim() === '1', '打开 5 号后 可绕过计数=1');
    const row0Status = await page.getAttribute('#ruleBody tr.rule-row[data-rule-index="0"]', 'data-status');
    check(row0Status === 'bypass', '首行 data-status=bypass');

    await page.click('#ruleBody tr.rule-row[data-rule-index="0"] .btn-mini');
    await page.waitForSelector('#detailOverlay:not(.hidden) #routeSequence', { timeout: 5000 });
    const seqText = (await page.textContent('#routeSequence')).replace(/\s+/g, '');
    check(seqText === '[4,5]', '详情给出最短绕路序列 [4,5]', seqText);
    const chainNodes = await page.$$eval('.detail-card .chain-node', (ns) => ns.map((n) => n.textContent.trim()));
    check(JSON.stringify(chainNodes) === JSON.stringify(['0', '4', '3']), '路线节点链 0->4->3', chainNodes);
    const chainEdges = await page.$$eval('.detail-card .chain-edge', (es) => es.map((e) => e.textContent.replace(/\s+/g, '')));
    check(JSON.stringify(chainEdges) === JSON.stringify(['通道#4', '通道#5']), '路线通道 chips #4 #5', chainEdges);
    await page.screenshot({ path: path.join(ROOT, 'test', 'e2e-detail-bypass.png') });
    await page.click('#detailClose');
    await page.waitForFunction(() => document.getElementById('detailOverlay').classList.contains('hidden'), { timeout: 3000 });

    console.log('\n[E2E-3] 导出 CSV / JSON 与页面一致');
    const csvDownloadPromise = page.waitForEvent('download', { timeout: 8000 });
    await page.click('#exportBtn');
    const csvDownload = await csvDownloadPromise;
    const csvPath = await csvDownload.path();
    const csvContent = fs.readFileSync(csvPath, 'utf8');
    check(csvDownload.suggestedFilename().endsWith('.csv'), 'CSV 下载文件名', csvDownload.suggestedFilename());
    check(csvContent.charCodeAt(0) === 0xFEFF, 'CSV 带 UTF-8 BOM（Excel 中文）');
    check(csvContent.includes('可绕过'), 'CSV 含页面状态「可绕过」');
    const csvRule0Line = csvContent.replace(/^﻿/, '').split(/\r?\n/)[1];
    check(/,可绕过,/.test(csvRule0Line) && /(^|,)4 5(,|$)/.test(csvRule0Line), 'CSV 首条规则状态与序列 4 5 与页面一致', csvRule0Line);

    const jsonDownloadPromise = page.waitForEvent('download', { timeout: 8000 });
    await page.click('#exportJsonBtn');
    const jsonDownload = await jsonDownloadPromise;
    const jsonPath = await jsonDownload.path();
    const exported = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    check(exported.rules[0].statusLabel === '可绕过' &&
      JSON.stringify(exported.rules[0].bypass.edgeIds) === '[4,5]', 'JSON 导出状态/绕路与页面一致');
    check(exported.counts.bypass === 1 && exported.counts.unreachable === 1, 'JSON 计数一致', exported.counts);

    console.log('\n[E2E-4] 关闭 5 号恢复必经 + 文件输入重新导入');
    await page.click(cb5); // 再次点击取消勾选
    await page.waitForFunction(() => {
      const b = document.querySelector('#ruleBody tr.rule-row[data-rule-index="0"] .badge');
      return b && b.textContent.includes('必经');
    }, { timeout: 5000 });
    check((await page.textContent('#statMandatory')).trim() === '1', '关闭 5 号后 必经计数恢复 1');

    await page.setInputFiles('#fileInput', path.join(ROOT, 'samples', 'tutorial-route.json'));
    await page.waitForFunction(() => /tutorial-route\.json/.test(document.getElementById('datasetMeta').textContent) &&
      document.getElementById('statMandatory').textContent.trim() === '1' &&
      document.getElementById('statBypass').textContent.trim() === '0', { timeout: 5000 });
    check(true, '#fileInput 导入 samples/tutorial-route.json 成功并复位判定');

    console.log('\n[E2E-5] 验收点4 字典序 [3,11]（页面 API 装载）');
    const lexData = {
      nodes: [1, 2, 6, 7, 8, 9], spawns: [1, 2],
      edges: [
        { id: 1, from: 1, to: 9, on: true }, { id: 2, from: 9, to: 8, on: true },
        { id: 3, from: 2, to: 6, on: true }, { id: 11, from: 6, to: 8, on: true },
        { id: 4, from: 1, to: 7, on: true }, { id: 5, from: 7, to: 8, on: true }
      ],
      checks: [{ need: 9, target: 8 }]
    };
    const lexState = await page.evaluate((d) => window.TutorialRoute.loadJSON(d, 'lex-scenario'), lexData);
    check(lexState.ok, 'API loadJSON 成功');
    check((await page.textContent('#statBypass')).trim() === '1', '字典序场景：1 条可绕过');
    const lexRoute = await page.evaluate(() => window.TutorialRoute.getBypassRoute(0));
    check(JSON.stringify(lexRoute.edgeIds) === '[3,11]', '浏览器内选路证据 [3,11]', lexRoute.edgeIds);
    await page.evaluate(() => window.TutorialRoute.openDetail(0));
    await page.waitForSelector('#detailOverlay:not(.hidden) #routeSequence', { timeout: 3000 });
    const lexSeqDom = (await page.textContent('#routeSequence')).replace(/\s+/g, '');
    check(lexSeqDom === '[3,11]', '详情 DOM 序列 [3,11]', lexSeqDom);
    await page.click('#detailClose');

    console.log('\n[E2E-6] 验收点3 零边路线（出生点即目标点）');
    const zeroData = {
      nodes: [0, 2], spawns: [0, 2],
      edges: [{ id: 1, from: 0, to: 2, on: true }],
      checks: [{ need: 0, target: 2 }, { need: 2, target: 2 }]
    };
    await page.evaluate((d) => window.TutorialRoute.loadJSON(d, 'zero-scenario'), zeroData);
    const zeroRoute = await page.evaluate(() => window.TutorialRoute.getBypassRoute(0));
    check(zeroRoute.found && zeroRoute.length === 0 &&
      JSON.stringify(zeroRoute.edgeIds) === '[]' && JSON.stringify(zeroRoute.nodeIds) === '[2]',
      '零边路线：序列 []、节点 [2]', zeroRoute);
    await page.evaluate(() => window.TutorialRoute.openDetail(0));
    await page.waitForSelector('#detailOverlay:not(.hidden) .callout-zero', { timeout: 3000 });
    check(await page.textContent('.callout-zero').then((t) => t.includes('零条通道路线')), '详情展示零边路线说明');
    await page.click('#detailClose');

    console.log('\n[E2E-7] 验收点5 浏览器内满额 180000 条 + 点击切换 < 8s');
    await page.evaluate(async (url) => {
      const r = await fetch(url);
      const data = await r.json();
      window.TutorialRoute.loadJSON(data, 'stress-180k.json');
    }, 'tmp/stress-180k.json');
    await page.waitForFunction(() => document.getElementById('statTotal').textContent.trim() === '20000', { timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll('#ruleBody tr.rule-row').length > 0, { timeout: 10000 });
    const stateOff = await page.evaluate(() => window.TutorialRoute.getState());
    check(stateOff.counts.mandatory === 20000, '捷径关：API 状态 20000 条全部必经', stateOff.counts);
    check((await page.textContent('#statMandatory')).trim() === '20000', '捷径关：页面计数 必经=20000');
    const visibleOff = await page.$$eval('#ruleBody tr.rule-row', (rs) => rs.map((r) => r.dataset.status));
    check(visibleOff.length > 5 && visibleOff.every((s) => s === 'mandatory'),
      '虚拟窗口可见行均为必经（挂载 ' + visibleOff.length + ' 行）');
    await page.screenshot({ path: path.join(ROOT, 'test', 'e2e-stress-off.png') });

    // 虚拟滚动到底部：最后一条规则（index 19999）也应按同一判定渲染
    await page.evaluate(() => { const s = document.getElementById('ruleScroll'); s.scrollTop = s.scrollHeight; });
    await page.waitForFunction(() => {
      const tr = document.querySelector('#ruleBody tr.rule-row[data-rule-index="19999"]');
      return tr && tr.dataset.status === 'mandatory';
    }, { timeout: 5000 });
    check(true, '滚动到表底：第 19999 行（最后一条）为必经');
    await page.evaluate(() => { document.getElementById('ruleScroll').scrollTop = 0; });
    await page.waitForFunction(() => document.querySelector('#ruleBody tr.rule-row[data-rule-index="0"]'), { timeout: 5000 });

    // 模拟用户在「按通道编号快速开关」输入编号并点击按钮（从点击开始计时）
    await page.fill('#edgeJumpId', String(stress.meta.shortcutId));
    let t0 = Date.now();
    await page.click('#edgeJumpToggle');
    await page.waitForFunction(() => document.getElementById('statBypass').textContent.trim() === '20000', { timeout: 8000 });
    const openWallMs = Date.now() - t0;
    const stateOn = await page.evaluate(() => window.TutorialRoute.getState());
    const appMsOpen = await page.evaluate(() => window.TutorialRoute.lastUpdateMs);
    check(openWallMs < 8000, '点击捷径 -> 计数 20000 条全部可绕过 用时 ' + openWallMs + ' ms（预算 8000）');
    check(stateOn.counts.bypass === 20000, '打开捷径后 API 状态 20000 条全部 bypass');
    check(appMsOpen < 8000, '页面记录的引擎重算耗时 ' + appMsOpen + ' ms');
    const visibleOn = await page.$$eval('#ruleBody tr.rule-row', (rs) => rs.map((r) => r.dataset.status));
    check(visibleOn.every((s) => s === 'bypass'), '打开捷径后虚拟窗口可见行均为可绕过（' + visibleOn.length + ' 行）');
    console.log('    打开捷径端到端（点击→计数齐）：' + openWallMs + ' ms；引擎重算：' + appMsOpen + ' ms');
    await page.screenshot({ path: path.join(ROOT, 'test', 'e2e-stress-on.png') });

    // 滚动到底部确认末行同步变可绕过
    await page.evaluate(() => { const s = document.getElementById('ruleScroll'); s.scrollTop = s.scrollHeight; });
    await page.waitForFunction(() => {
      const tr = document.querySelector('#ruleBody tr.rule-row[data-rule-index="19999"]');
      return tr && tr.dataset.status === 'bypass';
    }, { timeout: 5000 });
    check(true, '打开捷径后滚动到表底：第 19999 行同步为可绕过');
    await page.evaluate(() => { document.getElementById('ruleScroll').scrollTop = 0; });

    // 再点一次（按钮按当前状态翻转 -> 关闭捷径）
    t0 = Date.now();
    await page.click('#edgeJumpToggle');
    await page.waitForFunction(() => document.getElementById('statMandatory').textContent.trim() === '20000', { timeout: 8000 });
    const closeWallMs = Date.now() - t0;
    check(closeWallMs < 8000, '关闭捷径 -> 20000 条全部恢复必经 用时 ' + closeWallMs + ' ms');
    const appMsClose = await page.evaluate(() => window.TutorialRoute.lastUpdateMs);
    console.log('    关闭捷径端到端：' + closeWallMs + ' ms；引擎重算：' + appMsClose + ' ms');

    // API 侧再连切两轮确认稳定（耗时含虚拟 DOM 刷新）
    const apiTimes = await page.evaluate((sid) => {
      const out = [];
      for (let i = 0; i < 2; i++) {
        let t = performance.now();
        window.TutorialRoute.toggleEdge(sid, true);
        out.push(+((performance.now() - t).toFixed(1)));
        window.TutorialRoute.toggleEdge(sid, false);
      }
      return out;
    }, stress.meta.shortcutId);
    check(apiTimes.every((x) => x < 8000), 'API 连切两轮均 < 8s：' + JSON.stringify(apiTimes) + ' ms');

    // 控制台错误检查（忽略 favicon / 无）
    const realErrors = consoleErrors.filter((m) => !/favicon|Failed to load resource.*favicon/i.test(m));
    check(realErrors.length === 0, '浏览器控制台无错误', realErrors.slice(0, 5));
  } catch (e) {
    failed++;
    console.error('\n[E2E 异常]', e && e.stack ? e.stack : e);
    try { await page.screenshot({ path: path.join(ROOT, 'test', 'e2e-error.png'), fullPage: true }); } catch (_) {}
  } finally {
    await browser.close();
    server.close();
  }

  console.log('\n========================================');
  console.log('E2E 通过 ' + passed + ' 项，失败 ' + failed + ' 项');
  if (failed) process.exit(1);
  console.log('浏览器端到端全部通过 ✅');
})().catch((e) => { console.error(e); process.exit(1); });
