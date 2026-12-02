/*
 * e2e-smoke.cjs — 用全局 Playwright + 本机 Chromium 对页面做端到端冒烟。
 * 运行：NODE_PATH=$(npm root -g) node test/e2e-smoke.cjs
 * 前置：在项目根目录起静态服务器于 127.0.0.1:8231（脚本也会尝试自行启动）。
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const BASE = process.env.E2E_BASE || 'http://127.0.0.1:8231';
const CHROME = '/home/wendy/.cache/ms-playwright/chromium-1187/chrome-linux/chrome';

let pass = 0, fail = 0;
function check(cond, name, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra || ''}`); }
}

function makeFullJson(file) {
  const n = 96;
  const names = Array.from({ length: n }, (_, i) => `路点${i}`);
  const edges = [];
  let id = 0;
  const chain = [];
  for (let p = 0; p < 47; p++) { const g = 1 + (p % 6); chain.push(g, -g); }
  chain.push(3);
  chain.forEach((tok, j) => edges.push([`路点${j}`, `路点${j + 1}`, 1 + (j % 7), tok]));
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  while (edges.length < 1600) {
    const u = Math.floor(rnd() * n), v = Math.floor(rnd() * n);
    const r = rnd();
    let tok;
    if (r < 0.2) tok = 0;
    else { const g = 1 + Math.floor(rnd() * 6); tok = rnd() < 0.5 ? g : -g; }
    edges.push([`路点${u}`, `路点${v}`, 1 + Math.floor(rnd() * 50), tok]);
  }
  const data = { nodes: names, edges, start: '路点0', goal: '路点95', word: [3] };
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, acceptDownloads: true });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('PAGEERROR: ' + e.message));

  console.log('A. 首屏与示例自动加载');
  await page.goto(BASE + '/index.html', { waitUntil: 'networkidle', timeout: 15000 });
  await page.waitForFunction(() => window.TetherSolver && document.querySelector('#dataInfo .info-pill'), { timeout: 8000 });
  const info = await page.textContent('#dataInfo');
  check(info.includes('路点') && info.includes('4'), '示例数据自动加载（4 路点）', info);
  check((await page.locator('#edgeList .edge-row').count()) === 4, '渲染 4 条路段开关');
  check((await page.locator('#wordRows .word-row').count()) === 1, '目标绳序预填 1 行');
  check(await page.inputValue('#wordRows .gate-sel') === '2', '预填扣 2');
  check(await page.locator('.face-btn.active').textContent().then((t) => t.includes('正面')), '预填正面');
  await page.screenshot({ path: '/tmp/shot-01-initial.png' });

  console.log('B. 求解示例并校验结果');
  await page.click('#btnSolve');
  await page.waitForFunction(() => document.getElementById('statCost').textContent === '6', { timeout: 8000 });
  check((await page.textContent('#statEdges')) === '3', '路段数显示 3');
  check((await page.getAttribute('#resultStatus', 'class')).includes('badge-ok'), '状态徽章为有解');
  check((await page.textContent('#stepTotal')) === '3', '检视器总段数 3');
  check((await page.locator('#ropeStrip .rope-bead').count()) === 3, '绳珠条 3 颗');
  const detail1 = await page.textContent('#stepDetail');
  check(detail1.includes('#0') && detail1.includes('入口') && detail1.includes('绳柱'), '第 1 段细节含 #0 与走向');
  check(detail1.includes('压入绳栈'), '第 1 段动作为压入');
  await page.screenshot({ path: '/tmp/shot-02-result.png' });

  console.log('C. 逐段导航与消去回放');
  await page.click('#stepNext');
  await page.waitForFunction(() => document.getElementById('stepJump').value === '2');
  const detail2 = await page.textContent('#stepDetail');
  check(detail2.includes('消去') && detail2.includes('第 1 段 · 路段 #0'), '第 2 段显示与 #0 的消去配对');
  check(await page.locator('#stepDetail .pair-link-btn').count() === 1, '消去段提供配对跳转按钮');
  await page.click('#stepDetail .pair-link-btn');
  await page.waitForFunction(() => document.getElementById('stepJump').value === '1');
  check(true, '配对按钮跳回第 1 段');
  // 滑块跳到第 3 段
  await page.$eval('#stepSlider', (el) => { el.value = '3'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForFunction(() => document.getElementById('stepJump').value === '3');
  const detail3 = await page.textContent('#stepDetail');
  check(detail3.includes('#2') && detail3.includes('平台') && detail3.includes('出口') && detail3.includes('压入'), '第 3 段 #2 平台→出口 +2 压入');
  // 按路段编号跳转
  await page.fill('#edgeJump', '1');
  await page.click('#edgeJumpBtn');
  await page.waitForFunction(() => document.getElementById('stepJump').value === '2');
  check(true, '按路段编号 #1 跳到路线第 2 段');
  await page.fill('#edgeJump', '99');
  await page.click('#edgeJumpBtn');
  await page.waitForTimeout(300);
  check((await page.textContent('#toast')).includes('没有经过路段 #99'), '不存在的路段编号给出提示');
  // 消去记录行跳转
  await page.click('#cancelList .cancel-row');
  await page.waitForFunction(() => document.getElementById('stepJump').value === '2');
  check(true, '消去记录行点击跳到对应段');
  await page.locator('#inspectorCard').scrollIntoViewIfNeeded();
  await page.screenshot({ path: '/tmp/shot-03-inspector.png' });

  console.log('D. 绳序填错：指出位置且保留上次结果');
  await page.click('.quick-input > summary');
  await page.fill('#wordText', '[1,-1]');
  await page.click('#btnApplyWordText');
  await page.waitForSelector('#wordErrors:not([hidden])');
  const werr = await page.textContent('#wordErrors');
  check(werr.includes('第 2 项') && werr.includes('消去'), '未约简目标定位到第 2 项', werr.slice(0, 120));
  check((await page.locator('#wordRows .word-row.row-error').count()) >= 2, '相关行标红');
  await page.click('#btnSolve');
  await page.waitForTimeout(300);
  check((await page.textContent('#statCost')) === '6', '填错提交后保留上次有效结果代价 6');
  check(await page.isVisible('#resultPanel'), '结果面板仍在');
  // 修正后重新求解
  await page.fill('#wordText', '[2]');
  await page.click('#btnApplyWordText');
  await page.waitForFunction(() => document.getElementById('wordErrors').hidden);
  await page.click('#btnSolve');
  await page.waitForFunction(() => document.getElementById('statCost').textContent === '6');
  check(true, '修正绳序后重新求解恢复');

  console.log('E. 路段开关与无解');
  await page.uncheck('#edgeList .edge-row[data-id="1"] .edge-check');
  await page.waitForFunction(() => document.querySelector('#edgeList .edge-row[data-id="1"]').classList.contains('is-off'));
  await page.click('#btnSolve');
  await page.waitForSelector('#unsatCard:not([hidden])', { timeout: 8000 });
  check((await page.getAttribute('#resultStatus', 'class')).includes('badge-unsat'), '关闭 #1 后徽章为无解');
  check((await page.textContent('#unsatReason')).includes('不存在'), '无解说明文案');
  await page.screenshot({ path: '/tmp/shot-04-unsat.png' });
  // 导出无解记录也可用
  const [dlUnsat] = await Promise.all([page.waitForEvent('download'), page.click('#btnExportUnsat')]);
  await dlUnsat.saveAs('/tmp/e2e-unsat.json');
  const uexp = JSON.parse(fs.readFileSync('/tmp/e2e-unsat.json', 'utf8'));
  check(uexp.status === 'unsat' && uexp.cost === null, '无解导出 JSON 状态正确');
  // 重新启用并求解
  await page.check('#edgeList .edge-row[data-id="1"] .edge-check');
  await page.click('#btnSolve');
  await page.waitForFunction(() => document.getElementById('statCost').textContent === '6');
  check(true, '重新启用 #1 后恢复有解');

  console.log('F. 导出 JSON 内容');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btnExport2')]);
  await download.saveAs('/tmp/e2e-export.json');
  const exp = JSON.parse(fs.readFileSync('/tmp/e2e-export.json', 'utf8'));
  check(exp.status === 'ok', '导出 status=ok');
  check(exp.cost === 6, '导出精确代价 6（整数）', `cost=${exp.cost} type=${typeof exp.cost}`);
  check(exp.edgeCount === 3, '导出路段数 3');
  check(JSON.stringify(exp.routeEdgeIndices) === '[0,1,2]', '导出可还原路线 [0,1,2]');
  check(Array.isArray(exp.route) && exp.route[0].edgeIndex === 0 && exp.route[2].gate === 2, 'route 明细含编号与扣');
  check(exp.reducedWord.join(',') === '2' && exp.cancellations.length === 1, '导出含约简绳序与消去记录');

  console.log('G. 文件导入：坏文件定位 / 样例文件 / 满额性能');
  fs.writeFileSync('/tmp/e2e-bad.json', '{"nodes":["A"], "edges": [ }');
  await page.setInputFiles('#fileInput', '/tmp/e2e-bad.json');
  await page.waitForSelector('#dataErrors:not([hidden])');
  const derr = await page.textContent('#dataErrors');
  check(/行第 \d+ 列/.test(derr) && derr.includes('JSON 语法错误'), '坏 JSON 报告行/列位置', derr.slice(0, 160));
  check((await page.textContent('#dataInfo')).includes('4'), '坏导入后仍保留当前 4 路点数据');
  await page.setInputFiles('#fileInput', path.join(ROOT, 'samples', 'tether-gates.json'));
  await page.waitForFunction(() => document.getElementById('dataInfo').textContent.includes('tether-gates.json'));
  await page.click('#btnSolve');
  await page.waitForFunction(() => document.getElementById('statCost').textContent === '6');
  check(true, '通过文件选择导入 samples/tether-gates.json 并求解');

  const fullFile = makeFullJson('/tmp/e2e-full.json');
  await page.setInputFiles('#fileInput', fullFile);
  await page.waitForFunction(() => document.getElementById('dataInfo').textContent.includes('e2e-full.json'));
  // 导入新数据后旧样例结果仍保留；必须等待新查询（路点0→路点95）渲染完成
  const t0 = Date.now();
  await page.click('#btnSolve');
  await page.waitForFunction(() => document.getElementById('resultQuery').textContent.includes('路点95'), { timeout: 15000 });
  const ms = Date.now() - t0;
  const fullCost = await page.textContent('#statCost');
  const fullEdges = await page.textContent('#statEdges');
  check(ms < 10000, `满额 96/1600 提交到结果 <10s（E2E 含渲染 ${ms}ms）`);
  check(Number(fullCost) > 0 && Number(fullEdges) > 0, `满额结果展示 cost=${fullCost} edges=${fullEdges}`);
  check((await page.locator('#edgeList .edge-row').count()) === 1600, '路段列表渲染 1600 行');
  // 满额结果导出：BigInt 精确代价 + 可还原路线 + 自校验约简
  const [fullDl] = await Promise.all([page.waitForEvent('download'), page.click('#btnExport2')]);
  await fullDl.saveAs('/tmp/e2e-full-export.json');
  const fexp = JSON.parse(fs.readFileSync('/tmp/e2e-full-export.json', 'utf8'));
  check(fexp.status === 'ok' && fexp.cost === Number(fullCost), `满额导出代价与界面一致 ${fexp.cost}`);
  check(fexp.edgeCount === Number(fullEdges) && fexp.routeEdgeIndices.length === fexp.edgeCount, '满额导出路段数与路线下标长度一致');
  const fstack = [];
  for (const r of fexp.route) { const t = r.token; if (fstack.length && fstack[fstack.length - 1] === -t) fstack.pop(); else fstack.push(t); }
  check(JSON.stringify(fstack) === '[3]', '满额导出路线独立约简等于目标 [3]', JSON.stringify(fstack));
  // 按长路线中的高编号路段跳转（取第 4 段的路段编号）
  const jumpId = fexp.routeEdgeIndices[3];
  await page.fill('#edgeJump', String(jumpId));
  await page.click('#edgeJumpBtn');
  await page.waitForFunction(() => document.getElementById('stepJump').value === '4');
  check((await page.inputValue('#stepJump')) === '4', `按高编号路段 #${jumpId} 跳到第 4 段`);
  await page.screenshot({ path: '/tmp/shot-05-full.png' });

  console.log('H. 移动端视口');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: '/tmp/shot-06-mobile.png', fullPage: true });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
  check(overflow, '390px 宽度无横向页面滚动');

  console.log('I. file:// 直开兜底');
  const page2 = await context.newPage();
  const ferr = [];
  page2.on('pageerror', (e) => ferr.push(e.message));
  await page2.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load', timeout: 10000 });
  await page2.waitForFunction(() => window.TetherSolver && document.querySelector('#dataInfo .info-pill'), { timeout: 8000 });
  await page2.click('#btnSolve');
  await page2.waitForFunction(() => document.getElementById('statCost').textContent === '6', { timeout: 8000 });
  check(true, 'file:// 直接打开时内置示例兜底并可求解');
  check(ferr.length === 0, 'file:// 无页面错误', ferr.join(' | '));

  check(consoleErrors.length === 0, 'HTTP 页面无 console error', consoleErrors.slice(0, 5).join(' | '));

  await browser.close();
  console.log(`\nE2E 结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('E2E 脚本异常:', e); process.exit(2); });
