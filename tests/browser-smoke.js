/* 浏览器端冒烟测试：node tests/browser-smoke.js
 * 用全局 Playwright 启静态服务器，验证页面核心交互。 */
const { createServer } = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const WEB = path.join(__dirname, '..', 'web');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };

const server = createServer((req, res) => {
  const url = req.url.split('?')[0];
  const file = path.join(WEB, url === '/' ? 'index.html' : url);
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});

function rngFactory(seed) {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}

function bigCase() {
  const rng = rngFactory(99);
  const ri = (n) => Math.floor(rng() * n);
  const nx = 141, ny = 140;
  const vertices = [];
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) vertices.push([x, y, 0]);
  const faces = [];
  let id = 1;
  const pick = () => {
    const r = rng();
    if (r < 0.08) return [null, null];
    if (r < 0.2) return [ri(1e6), null];
    if (r < 0.32) return [null, ri(1e6)];
    return [ri(1e6), ri(1e6)];
  };
  for (let y = 0; y < ny - 1; y++) for (let x = 0; x < nx - 1; x++) {
    const a = y * nx + x, b = y * nx + x + 1, d = (y + 1) * nx + x, c = (y + 1) * nx + x + 1;
    faces.push({ id: id++, v: [a, b, c], cost: pick() });
    faces.push({ id: id++, v: [a, c, d], cost: pick() });
  }
  const V = vertices.length;
  const seams = [];
  const used = new Set();
  for (const f of faces) for (let k = 0; k < 3; k++) {
    const u = Math.min(f.v[k], f.v[(k + 1) % 3]), v = Math.max(f.v[k], f.v[(k + 1) % 3]);
    const key = u * V + v;
    if (used.has(key)) continue;
    used.add(key);
    seams.push([u, v, ri(1000), ri(1000)]);
  }
  return { vertices, faces, seams, locks: [] };
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exitCode = 1; } else console.log('ok  -', msg); };

  await page.goto(`http://localhost:${port}/`);
  await page.waitForFunction(() => document.querySelectorAll('#faceRows tr').length > 0, { timeout: 8000 });
  assert((await page.textContent('#stTotal')).trim() !== '–', '样例自动载入并求解');
  const totalText = await page.textContent('#stTotal');
  assert(/\d/.test(totalText), '总代价已渲染: ' + totalText.trim());

  // 统计瓦片
  const aCount = await page.textContent('#stA');
  const bCount = await page.textContent('#stB');
  assert(/\d/.test(aCount) && /\d/.test(bCount), 'A/B 计数渲染');

  // 点选第一行
  await page.click('#faceRows tr:first-child');
  await page.waitForSelector('#detailPanel:not([hidden])');
  const detailId = await page.textContent('#faceDetail .row .val');
  assert(detailId !== '', '选中面详情出现');

  // 锁 A（若可用）
  const lockADisabled = await page.$eval('#lockA', (el) => el.disabled);
  if (!lockADisabled) {
    await page.click('#lockA');
    await page.waitForTimeout(150);
    const isLocked = await page.$eval('#lockA', (el) => el.classList.contains('locked'));
    assert(isLocked === true, '锁 A 后按钮进入 locked 状态');
    // 详情里出现锁记录
    const detail = await page.textContent('#faceDetail');
    assert(/A/.test(detail), '选中面详情记录锁 A');
    // 导出仍可用
    const expDisabled = await page.$eval('#copyExport', (el) => el.disabled);
    assert(expDisabled === false, '无冲突时导出可用');
    await page.click('#unlockFace');
    const unlocked = await page.$eval('#lockA', (el) => !el.classList.contains('locked'));
    assert(unlocked === true, '解除锁定生效');
  }

  // 导出 JSON 结构（小样例预览不会被截断，直接解析）
  const exportText = await page.textContent('#exportPreview');
  const exp = JSON.parse(exportText);
  assert(typeof exp.totalCost === 'number' && Array.isArray(exp.faces), '导出含 totalCost 与 faces 数组');
  assert(exp.faces.every((r) => r.camera === null ? r.canSwitch === false : true), '留空面 canSwitch=false');
  const ids = exp.faces.map((r) => r.id);
  assert(ids.every((v, k) => k === 0 || ids[k - 1] <= v), '导出按面号升序');
  assert(exp.faces.every((r) => r.camera === null || r.camera === 'A' || r.camera === 'B'), 'camera 取值合法');

  // 冲突拦截：注入一个锁到不可见机位的用例
  await page.evaluate(() => {
    const bad = {
      vertices: [[0, 0], [1, 0], [1, 1], [0, 1]],
      faces: [
        { id: 1, v: [0, 1, 2], cost: [null, 5] },
        { id: 2, v: [0, 2, 3], cost: [4, 6] },
      ],
      seams: [[0, 2, 3, 4]], locks: [[1, 'A']],
    };
    window.__bad = bad;
  });
  await page.evaluate(() => {
    // 复用页面内 loadData（通过文件输入不可行，直接调内部不可达）；改用动态构造 File + drop
    const text = JSON.stringify(window.__bad);
    const file = new File([text], 'bad.json', { type: 'application/json' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('fileInput');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForSelector('#conflictBanner:not([hidden])', { timeout: 5000 });
  const conflictVisible = await page.$eval('#conflictBanner', (el) => !el.hidden);
  assert(conflictVisible, '锁到不可见机位显示冲突并停止导出');
  const exportBlocked = await page.$eval('#copyExport', (el) => el.disabled);
  assert(exportBlocked === true, '冲突时导出按钮禁用');
  const bannerText = await page.textContent('#conflictBanner');
  assert(/\b1\b/.test(bannerText) && /A/.test(bannerText), '冲突面号与机位被指出');

  // 大文件 4 万面性能
  const big = bigCase();
  assert(big.faces.length <= 40000, `大文件面数 ${big.faces.length} 不超限`);
  const t0 = Date.now();
  await page.evaluate((data) => {
    const text = JSON.stringify(data);
    const file = new File([text], 'big.json', { type: 'application/json' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.getElementById('fileInput');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, big);
  await page.waitForFunction(() => {
    const t = document.getElementById('stTotal').textContent;
    return /\d/.test(t);
  }, { timeout: 15000 });
  const elapsed = Date.now() - t0;
  const rows = await page.$$eval('#faceRows tr', (trs) => trs.length);
  assert(rows > 0, '4 万面载入后表格渲染');
  const bigTotal = await page.textContent('#stTotal');
  assert(/\d/.test(bigTotal), '4 万面求解完成，总代价 ' + bigTotal.trim());
  console.log(`     4万面端到端耗时(含解析/渲染) ${elapsed}ms`);

  // 过滤（随机大网可换面可能为 0，改用必然非空的 A 过滤）
  await page.selectOption('#filterCam', 'A');
  await page.waitForTimeout(100);
  const filterCount = await page.textContent('#filterCount');
  const aRows = await page.$$eval('#faceRows tr', (trs) => trs.length);
  assert(aRows > 0 && /\d/.test(filterCount), 'A 过滤生效: ' + filterCount.trim());
  await page.selectOption('#filterCam', 'all');

  assert(errors.length === 0, '无 JS 错误' + (errors.length ? ' → ' + errors.join(' | ') : ''));

  await browser.close();
  server.close();
  console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
