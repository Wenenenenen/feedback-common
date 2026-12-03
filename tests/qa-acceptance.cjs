'use strict';
/*
 * 幻兽谱系花纹核对台 —— Playwright 端到端验收（真实 Chromium + 自启静态服务器）。
 * 覆盖：
 *  A 自动载入样例、4 只名单、默认总账 Z 与选中檐的 2/3、选中铃的四组约分分数
 *  B 核心联动：给芝加 [第1位=1,第2位=1] 观察 → Z=32212254720，
 *    铃（自身观察未变）后验变为 493/960、299/960、91/960、77/960（跨袋传播）
 *  C 矛盾：铃第2位锁 2 → 无相容谱系 + 定位按钮；点击移除后恢复
 *  D 非法分袋（running intersection 违例 / 未知成员）→ 告警与校验列表、暂停核算；样例恢复
 *  E 文件导入（setInputFiles）、导出 JSON 再导入闭环（Z 不变）
 *  F 主题切换、桌面/手机截图、390px 无横向溢出
 *  G file:// 直开 web/index.html 自动载入
 *  H 31 只长链谱系性能与 33 只超限拒绝
 * 用法: node tests/qa-acceptance.cjs （QA_PORT / PLAYWRIGHT_MODULE 可覆盖）
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.QA_PORT || 26143);
const QA_DIR = path.join(ROOT, '.qa');
fs.mkdirSync(QA_DIR, { recursive: true });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-qa-'));
let server = null;
process.on('exit', () => { try { server && server.close(); } catch (_) {} });

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
    '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'
  ].filter(Boolean);
  let lastErr;
  for (const c of candidates) {
    try { return require(c); } catch (e) { lastErr = e; }
  }
  throw new Error('无法加载 playwright: ' + (lastErr && lastErr.message));
}
const { chromium } = loadPlaywright();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml'
};
function startServer() {
  server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/') p = '/index.html';
    const fp = path.normalize(path.join(ROOT, p));
    if (!fp.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(fp, (err, data) => {
      if (err) { res.writeHead(404); res.end('not found: ' + p); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function shot(page, name, full) {
  const fp = path.join(QA_DIR, name);
  await page.screenshot({ path: fp, fullPage: !!full });
  console.log('  screenshot →', path.relative(ROOT, fp));
}

function chainFixture(extensions) {
  // 初始 A,B 两个创始 + C1（3 只）；每次扩展加入创始 Dk 与幼兽 C(k+1)（+2 只、+1 袋）。
  // extensions=14 → 31 只、15 个三人袋的长链。
  const one = [{ pair: ['000', '000'], weight: 1 }];
  const individuals = [
    { id: 'A', prior: one }, { id: 'B', prior: one },
    { id: 'C1', father: 'A', mother: 'B' }
  ];
  const bags = [{ id: 0, members: ['A', 'B', 'C1'] }];
  const bagEdges = [];
  let prev = 0;
  for (let k = 1; k <= extensions; k++) {
    const D = 'D' + k, C = 'C' + (k + 1);
    individuals.push({ id: D, prior: one });
    individuals.push({ id: C, father: 'C' + k, mother: D });
    const bi = bags.length;
    bags.push({ id: bi, members: ['C' + k, D, C] });
    bagEdges.push([prev, bi]);
    prev = bi;
  }
  return { switchK: [2, 6], individuals, bags, bagEdges };
}

async function main() {
  await startServer();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', colorScheme: 'light' });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push('console.error: ' + msg.text()); });

  const url = 'http://127.0.0.1:' + PORT + '/index.html';
  console.log('A. 样例自动载入与黄金值');
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForSelector('#indList .ind-row', { timeout: 10000 });
  assert.equal(await page.locator('#indList .ind-row').count(), 4);
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('103079215104'));
  assert.equal((await page.locator('.ind-row.active .ind-name').textContent()).trim(), '檐');
  assert.equal((await page.locator('.detail-id .big-id').textContent()).trim(), '檐');
  assert.equal(await page.locator('td.heat[title^="(000, 111)"] .frac').textContent(), '2/3');
  assert.equal(await page.locator('td.heat[title^="(010, 101)"] .frac').textContent(), '1/3');
  await shot(page, 'qa-1-sample-yan.png');

  await page.locator('.ind-row[data-id="铃"]').click();
  await page.waitForSelector('.rank-list .rank-row');
  const lingText = await page.locator('#detailBody').innerText();
  for (const f of ['41/192', '31/192', '47/192', '73/192']) assert.ok(lingText.includes(f), '铃缺少分数 ' + f);
  await shot(page, 'qa-2-ling-posterior.png', true);
  console.log('   铃四组约分分数齐全');

  console.log('B. 双幼兽共享亲本联动（给芝加 [第1位,第2位]=1）');
  await page.locator('.ind-row[data-id="芝"]').click();
  await page.locator('.lock-row').nth(0).locator('button[data-val="1"]').click();
  await page.locator('.lock-row').nth(1).locator('button[data-val="1"]').click();
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('32212254720'), null, { timeout: 5000 });
  await page.locator('.ind-row[data-id="铃"]').click();
  await page.waitForFunction(() => document.querySelector('.rank-list') && document.querySelector('.rank-list').textContent.includes('493/960'));
  const linked = await page.locator('.rank-list').innerText();
  for (const f of ['493/960', '299/960', '91/960', '77/960']) assert.ok(linked.includes(f), '联动后铃缺少分数 ' + f + '\n' + linked);
  await shot(page, 'qa-3-linkage-cross-sibling.png', true);
  console.log('   铃的后验被芝的观察经共享袋分隔符改写 ✓');
  await page.locator('#resetObsBtn').click();
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('103079215104'));

  console.log('C. 矛盾证据 → 无相容谱系 + 定位 + 修复');
  await page.locator('.ind-row[data-id="铃"]').click();
  await page.locator('.lock-row').nth(1).locator('button[data-val="2"]').click();
  await page.waitForSelector('.no-lineage .nl-title', { timeout: 5000 });
  const nl = await page.locator('.no-lineage').innerText();
  assert.ok(nl.includes('无相容谱系'));
  assert.ok(nl.includes('铃 · 第2位 = 2'));
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('无相容谱系'));
  await shot(page, 'qa-4-contradiction.png', true);
  await page.locator('.nl-conflict-btn').click();
  await page.waitForSelector('.rank-list', { timeout: 5000 });
  // 修复按钮把冲突锁定移除（置为不锁）：此时铃无任何观察，Z = 先验总权重 3 × 每个幼兽通道守恒 512² × 2
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('206158430208'), null, { timeout: 5000 });
  await page.locator('#resetObsBtn').click();
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('103079215104'));
  console.log('   矛盾面板与一键移除恢复 ✓');

  console.log('D. 非法分袋诊断（running intersection）');
  const badRI = {
    switchK: [2, 6],
    individuals: [
      { id: 'A', prior: [{ pair: ['000', '000'], weight: 1 }] },
      { id: 'B', prior: [{ pair: ['000', '000'], weight: 1 }] },
      { id: 'C', prior: [{ pair: ['000', '000'], weight: 1 }] }
    ],
    bags: [
      { id: 0, members: ['A', 'B'] }, { id: 1, members: ['B', 'C'] }, { id: 2, members: ['A', 'C'] }
    ],
    bagEdges: [[0, 1], [1, 2]]
  };
  await page.evaluate(d => window.__flApp.loadRaw(d, 'bad-ri.json'), badRI);
  await page.waitForSelector('#alertBox:not([hidden]) .alert-title', { timeout: 5000 });
  assert.ok((await page.locator('#validationBox .issue').count()) >= 1);
  assert.ok((await page.locator('#validationBox').innerText()).includes('running-intersection'));
  assert.ok((await page.locator('#statusBar').innerText()).includes('分袋校验未通过'));
  assert.ok((await page.locator('#detailBody').innerText()).includes('分袋校验未通过'));
  await shot(page, 'qa-5-invalid-bags.png', true);

  console.log('D2. 真实文件导入未知成员袋');
  const badFile = path.join(TMP, 'bad-member.json');
  fs.writeFileSync(badFile, JSON.stringify({
    switchK: [2, 6],
    individuals: [{ id: '檐', prior: [{ pair: ['000', '111'], weight: 1 }] }],
    bags: [{ id: 0, members: ['檐', '幽灵'] }], bagEdges: []
  }), 'utf8');
  await page.setInputFiles('#fileInput', badFile);
  await page.waitForSelector('#alertBox:not([hidden])', { timeout: 5000 });
  assert.ok((await page.locator('#validationBox').innerText()).includes('bag-member-unknown'));
  await page.locator('#sampleBtn').click();
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('103079215104'));
  console.log('   非法配置定位与样例恢复 ✓');

  console.log('E. 导出 → 再导入闭环');
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.locator('#exportBtn').click()
  ]);
  const exportPath = path.join(TMP, 'exported.json');
  await download.saveAs(exportPath);
  const exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
  assert.equal(exported.individuals.length, 4);
  const lingExp = exported.individuals.find(i => i.id === '铃');
  assert.deepEqual(lingExp.count, [null, 1, null]);
  await page.evaluate(obj => window.__flApp.loadRaw(obj, 'exported.json'), exported);
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('103079215104'));
  console.log('   导出配置再导入，Z 不变 ✓');

  console.log('F. 主题切换与截图');
  await page.locator('#themeToggle').click();
  await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'dark');
  await shot(page, 'qa-6-dark.png');
  await page.locator('#themeToggle').click();
  await page.waitForFunction(() => document.documentElement.getAttribute('data-theme') !== 'dark');

  console.log('G. 手机宽度无横向溢出 + 截图');
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', colorScheme: 'light' });
  const mp = await mobile.newPage();
  const mErrors = [];
  mp.on('pageerror', e => mErrors.push(e.message));
  await mp.goto(url, { waitUntil: 'networkidle' });
  await mp.waitForSelector('#indList .ind-row');
  const overflow = await mp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert.ok(overflow.sw <= overflow.iw + 1, '手机宽度横向溢出: ' + JSON.stringify(overflow));
  await mp.locator('.ind-row[data-id="铃"]').click();
  await mp.waitForSelector('.rank-list');
  await sleep(300);
  await mp.screenshot({ path: path.join(QA_DIR, 'qa-7-mobile-ling.png'), fullPage: true });
  await mp.screenshot({ path: path.join(QA_DIR, 'qa-8-mobile-top.png') });
  await mobile.close();

  console.log('H. file:// 直开 web/index.html');
  const fp = await browser.newPage();
  await fp.goto(pathToFileURL(path.join(ROOT, 'web', 'index.html')).href, { waitUntil: 'networkidle' });
  await fp.waitForSelector('#indList .ind-row', { timeout: 10000 });
  await fp.waitForFunction(() => document.getElementById('statusBar').textContent.includes('103079215104'));
  await fp.close();

  console.log('I. 31 只长链性能 + 33 只超限');
  const chain = chainFixture(14); // 3 + 14*2 = 31 只、15 袋
  const timing = await page.evaluate(fx => {
    const t0 = performance.now();
    window.__flApp.loadRaw(fx, 'chain31.json');
    return performance.now() - t0;
  }, chain);
  assert.equal(await page.locator('#indList .ind-row').count(), 31);
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('精确核算完成'), null, { timeout: 15000 });
  console.log('   31 只长链载入+推断+渲染耗时 ' + timing.toFixed(0) + ' ms');
  assert.ok(timing < 15000, '31 只链路耗时过长: ' + timing);
  const tooMany = {
    switchK: [1, 1],
    individuals: Array.from({ length: 33 }, (_, i) => ({ id: 'F' + i, prior: [{ pair: ['000', '000'], weight: 1 }] })),
    bags: [{ id: 0, members: Array.from({ length: 33 }, (_, i) => 'F' + i) }],
    bagEdges: []
  };
  await page.evaluate(d => window.__flApp.loadRaw(d, 'too-many.json'), tooMany);
  await page.waitForSelector('#alertBox:not([hidden])', { timeout: 5000 });
  assert.ok((await page.locator('#alertBody').innerText()).includes('32'));
  await page.locator('#sampleBtn').click();
  await page.waitForFunction(() => document.getElementById('statusBar').textContent.includes('103079215104'));

  assert.equal(errors.length, 0, '桌面页存在 JS 错误:\n' + errors.join('\n'));
  assert.equal(mErrors.length, 0, '手机页存在 JS 错误:\n' + mErrors.join('\n'));

  await context.close();
  await browser.close();
  server.close();
  console.log('\nQA 全部通过 ✓  截图与产物在 .qa/');
}

main().catch(e => {
  console.error('QA 失败:', e);
  process.exit(1);
});
