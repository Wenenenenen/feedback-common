/* 端到端验证：启动静态服务器 + Playwright/Chromium 跑完整用户流程。
 * 运行: NODE_PATH=$(npm root -g) node test/e2e.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const TMP = path.join(__dirname, 'tmp');
fs.mkdirSync(TMP, { recursive: true });

let failures = 0;
function check(cond, msg) {
  console.log((cond ? '  ✓ ' : '  ✗ FAIL: ') + msg);
  if (!cond) failures++;
}

// 仓库内静态服务器（随机端口，避免与环境中其他任务的服务冲突）
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml',
};
const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.normalize(path.join(ROOT, urlPath));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found: ' + urlPath); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});
server.listen(0, '127.0.0.1', () => {
  const PORT = server.address().port;
  run(`http://127.0.0.1:${PORT}/index.html`);
});

async function run(URL) {
  const consoleErrors = [];
  let browser;
  try {
    browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const t = msg.text();
        if (!/favicon|Failed to load resource.*404/.test(t)) consoleErrors.push(t);
      }
    });
    page.on('pageerror', (err) => consoleErrors.push('PAGEERROR: ' + err.message));

    console.log('== 启动与自动求解 ==');
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__BS_APP__ && window.__BS_APP__.state.solution, null, { timeout: 15000 });
    await page.waitForTimeout(2800); // 等首帧绘制/图表与成功 toast 消退

    const statC = await page.textContent('#stat-c');
    const statS = await page.textContent('#stat-s');
    check(statC.replace(/[,\s]/g, '') === '0', `样片最优 C=0（实际 ${statC.trim()}）`);
    check(statS.trim() === '7', `样片最优 S=7（实际 ${statS.trim()}）`);
    const badge = await page.textContent('#feas-badge');
    check(/全局最优/.test(badge), `可行性徽章显示最优（${badge.trim()}）`);

    // 内置样片与 samples 文件一致
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const embedded = html.match(/<script type="application\/json" id="builtin-sample">([\s\S]*?)<\/script>/)[1];
    const sampleFile = fs.readFileSync(path.join(ROOT, 'samples', 'backlight-slew.json'), 'utf8').trim();
    check(JSON.stringify(JSON.parse(embedded)) === JSON.stringify(JSON.parse(sampleFile)), 'index.html 内置样片与 samples/backlight-slew.json 一致');

    // 表格档位
    const rowLevels = await page.$$eval('#frame-tbody tr', (rows) => rows.map((tr) => tr.children[6].textContent.trim()));
    check(JSON.stringify(rowLevels) === JSON.stringify(['1 0 0 0', '2 1 0 0', '1 2 0 0']),
      '表格逐帧档位为样片最优轨迹: ' + JSON.stringify(rowLevels));
    const rowErrs = await page.$$eval('#frame-tbody tr', (rows) => rows.map((tr) => tr.children[7].textContent.trim()));
    check(rowErrs.every((e) => e === '0'), '表格逐帧加权误差全 0: ' + JSON.stringify(rowErrs));

    await page.screenshot({ path: path.join(TMP, 'shot-desktop-light.png'), fullPage: false });

    console.log('== 点像素查贡献 ==');
    const targetBox = await page.locator('#cv-target').boundingBox();
    // p0 = 第0行第0列（3列2行），取单元格中心
    await page.mouse.click(targetBox.x + targetBox.width * (0.5 / 3), targetBox.y + targetBox.height * (0.5 / 2));
    await page.waitForTimeout(120);
    const pLabel = await page.textContent('#pixel-label');
    check(/p0 · \(0,\s*0\)/.test(pLabel), `选中 p0（${pLabel.trim()}）`);
    let metrics = await page.$$eval('#inspector-body .metric', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
    check(metrics.some((m) => /背光量 B/.test(m) && /16/.test(m)), 'p0 f0 背光量 B=16: ' + metrics[0]);
    check(metrics.some((m) => /实际显示码 c/.test(m) && m.endsWith('16')), 'p0 f0 实际码 c=16');
    const formula = await page.textContent('.pi-formula');
    check(/clamp\(y=16, lo=2, B=16\) = 16/.test(formula), 'p0 公式 clamp(16,2,16)=16（' + formula.trim() + '）');

    // p1（行0列1）：profile[1]=[8,8,0,0]，f0 L=[1,0,0,0] -> B=8, lo=1, y=8 -> c=8
    await page.mouse.click(targetBox.x + targetBox.width * (1.5 / 3), targetBox.y + targetBox.height * (0.5 / 2));
    await page.waitForTimeout(120);
    metrics = await page.$$eval('#inspector-body .metric', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
    const pLabel1 = await page.textContent('#pixel-label');
    check(/p1 · \(1,\s*0\)/.test(pLabel1), `选中 p1（${pLabel1.trim()}）`);
    check(metrics.some((m) => /背光量 B/.test(m) && /^[^0-9]*8\b/.test(m)), 'p1 f0 B=8');
    check(metrics.some((m) => /黑位下限/.test(m) && /1$/.test(m.replace(/\s/g, ''))), 'p1 f0 黑位下限 ceil(8/8)=1');

    console.log('== 帧切换 ==');
    await page.click('#btn-next');
    await page.waitForTimeout(120);
    const readout = await page.textContent('#frame-readout');
    check(/第 2 \/ 3 帧/.test(readout), `下一帧按钮 -> ${readout.trim()}`);
    await page.click('#btn-next');
    await page.waitForTimeout(120);
    check(/第 3 \/ 3 帧/.test(await page.textContent('#frame-readout')), '到末帧');
    // 图表点击跳转（levels 图右侧 ~95%）
    const lvBox = await page.locator('#cv-levels').boundingBox();
    await page.mouse.click(lvBox.x + lvBox.width * 0.95, lvBox.y + lvBox.height * 0.5);
    await page.waitForTimeout(150);
    check(/第 3 \/ 3 帧/.test(await page.textContent('#frame-readout')), '点击档位图跳到第 3 帧');
    await page.click('#btn-first');
    await page.waitForTimeout(100);

    console.log('== 改锁档制造冲突 ==');
    await page.selectOption('#lock-z0', '5'); // 首帧锁区0=5，与“从0起步+slew1”冲突
    await page.waitForSelector('#conflict-banner:not([hidden])', { timeout: 4000 });
    const conflictTitle = await page.textContent('#conflict-title');
    check(/第 1 帧/.test(conflictTitle), `冲突横幅指出首个不可达帧（${conflictTitle.trim()}）`);
    const badgeCrit = await page.textContent('#feas-badge');
    check(/不可达/.test(badgeCrit), `徽章变不可达（${badgeCrit.trim()}）`);
    check(await page.isDisabled('#btn-dl-levels'), '冲突/作废时档位导出禁用');
    check(await page.isDisabled('#btn-dl-errors'), '冲突/作废时误差导出禁用');
    await page.click('#btn-solve');
    await page.waitForTimeout(600);
    check(await page.isDisabled('#btn-dl-levels'), '求解确认不可达后导出仍禁用（不沿用旧结果）');
    const optBadge = await page.textContent('#opt-badge');
    check(/不可达/.test(optBadge), `结果徽章显示不可达（${optBadge.trim()}）`);

    console.log('== 解除冲突并重新求解、导出 ==');
    await page.selectOption('#lock-z0', '');
    await page.waitForFunction(() => {
      const b = document.getElementById('feas-badge').textContent;
      return /待重新求解|可行/.test(b);
    }, null, { timeout: 4000 });
    check(await page.isDisabled('#btn-dl-levels'), '修改后旧解作废、导出禁用');
    await page.click('#btn-solve');
    await page.waitForFunction(() => window.__BS_APP__.state.solution, null, { timeout: 15000 });
    await page.waitForTimeout(300);
    check(!(await page.isDisabled('#btn-dl-levels')), '重新求解后导出启用');

    const [dlLevels] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-dl-levels'),
    ]);
    const levelsPath = await dlLevels.path();
    const levelsJson = JSON.parse(fs.readFileSync(levelsPath, 'utf8'));
    check(levelsJson.schema === 'backlight-levels/v1', '档位导出 schema 正确');
    check(JSON.stringify(levelsJson.levels) === JSON.stringify([[1, 0, 0, 0], [2, 1, 0, 0], [1, 2, 0, 0]]),
      '导出档位为最优轨迹');
    check(levelsJson.objective.weightedAbsCodeError === 0 && levelsJson.objective.levelSum === 7,
      '导出目标值 C=0 S=7');
    check(Object.keys(levelsJson.constraints.locks[0]).length === 0, '导出约束快照为首帧无锁（冲突锁已解除）');

    const [dlErr] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      page.click('#btn-dl-errors'),
    ]);
    const errPath = await dlErr.path();
    const errJson = JSON.parse(fs.readFileSync(errPath, 'utf8'));
    check(errJson.schema === 'backlight-frame-errors/v1' && errJson.frames.length === 3, '逐帧误差导出 3 帧');
    check(errJson.frames.every((fr) => fr.pixelErrors.length === 6 && fr.weightedError === 0),
      '每帧含 6 个逐点误差且样片全 0');

    console.log('== 文件导入路径 ==');
    await page.setInputFiles('#file-input', path.join(ROOT, 'samples', 'backlight-slew.json'));
    await page.waitForFunction(() => window.__BS_APP__.state.solution &&
      window.__BS_APP__.state.sourceName.includes('backlight-slew'), null, { timeout: 15000 });
    await page.waitForTimeout(300);
    check((await page.textContent('#stat-c')).replace(/[,\s]/g, '') === '0', '通过文件选择器导入样片并自动求解 C=0');

    console.log('== 主题与移动端 ==');
    await page.click('#btn-theme');
    await page.waitForTimeout(300);
    check(await page.evaluate(() => document.documentElement.getAttribute('data-theme') === 'dark'), '主题切换到深色');
    await page.waitForTimeout(2400); // 等文件导入的 toast 消退
    await page.screenshot({ path: path.join(TMP, 'shot-desktop-dark.png') });
    await page.evaluate(() => localStorage.removeItem('bs-theme'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__BS_APP__ && window.__BS_APP__.state.solution, null, { timeout: 15000 });
    await page.waitForTimeout(2600);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 1, `390px 宽无横向溢出（scrollWidth-innerWidth=${overflow}）`);
    await page.screenshot({ path: path.join(TMP, 'shot-mobile.png'), fullPage: true });

    console.log('== 浏览器内 900 帧性能 ==');
    const perf = await page.evaluate(async () => {
      const BS = window.__BS_APP__.BS;
      const F = 900, G = 8;
      const profiles = [[16,0,0,0],[8,8,0,0],[0,16,0,0],[0,0,8,8],[4,4,4,4],[2,6,4,4],[0,0,16,0],[1,2,5,8]];
      let seed = 12345;
      const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      const n = 6;
      const raw = { width: 3, height: 2, profiles, profile_map: [0,1,2,1,2,3], weights: [1,2,1,1,1,1],
        frames: Array.from({ length: F }, () => ({ y: Array.from({ length: n }, () => Math.floor(rnd()*81)), power: 20, locks: {} })) };
      const model = BS.normalizeRaw(raw).model;
      const t0 = performance.now();
      const res = await BS.solve(model, { yieldEvery: 100000 });
      return { ms: performance.now() - t0, ok: res.ok };
    });
    check(perf.ok && perf.ms < 12000, `Chromium 内 900 帧最坏求解 ${perf.ms.toFixed(0)}ms < 12000ms`);

    console.log('\n== 控制台错误 ==');
    if (consoleErrors.length) {
      consoleErrors.slice(0, 15).forEach((e) => console.log('  console:', e.slice(0, 300)));
      check(false, `存在 ${consoleErrors.length} 条控制台错误`);
    } else check(true, '无未捕获的页面/脚本错误');

    await browser.close();
  } catch (e) {
    console.error('E2E 异常:', e);
    failures++;
    if (browser) await browser.close().catch(() => {});
  } finally {
    server.close();
  }
  console.log(`\n== E2E 结果: ${failures === 0 ? '全部通过' : failures + ' 项失败'} ==`);
  process.exit(failures === 0 ? 0 : 1);
}
