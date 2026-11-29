/*
 * tools/e2e.js — 无头浏览器端到端测试
 * 用法：node tools/e2e.js
 * 静态服务仓库根目录，用 Playwright 加载页面，验证求解/编辑失效/导出。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const file = path.join(ROOT, url === '/' ? 'index.html' : url);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const TITLE = '漏印加桥工作台';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.error('  ✗ ' + m); } };

server.listen(0, async () => {
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/`;
  const { chromium } = require(path.join(process.env.NPM_CONFIG_GLOBAL_PREFIX ||
    require('child_process').execSync('npm root -g').toString().trim(), 'playwright'));
  const exe = '/home/wendy/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell';
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  try {
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.title && document.getElementById('stSize').textContent !== '—');
    ok((await page.title()).includes(TITLE), '页面加载且自动载入样例');
    ok(errors.length === 0, '无控制台错误: ' + errors.join(' | '));

    // 求解
    await page.click('#btnSolve');
    await page.waitForFunction(() => {
      const s = document.getElementById('solveStatus').textContent;
      return s.includes('精确最优解') || s.includes('无法接框');
    }, { timeout: 20000 });
    const status = await page.textContent('#solveStatus');
    ok(status.includes('精确最优解'), '样例求得精确最优解: ' + status);
    const cost = await page.textContent('#stCost');
    ok(cost === '8', '样例最小代价为 8，实际 ' + cost);
    const p4Disabled = await page.$eval('#btnP4', (b) => b.disabled);
    ok(!p4Disabled, '有解后 P4 导出可用');

    // 路径列表
    const pathCount = await page.$$eval('.path-item', (els) => els.length);
    ok(pathCount === 2, '列出 2 条岛路径，实际 ' + pathCount);

    // 编辑导致失效：选中样例可填格 (3,3) 改价（改价不破坏可解性，但会使旧解失效）
    await page.click('.seg button[data-tool="select"]');
    const box0 = await page.$('#grid').then((c) => c.boundingBox());
    const coord = { r: 3, c: 3 };
    const cellPx = box0.width / 9;
    await page.mouse.click(box0.x + (coord.c + .5) * cellPx, box0.y + (coord.r + .5) * cellPx);
    await page.waitForSelector('#editBar:not([hidden])');
    await page.fill('#editCost', '7');
    await page.dispatchEvent('#editCost', 'change');
    await page.waitForFunction(() => document.getElementById('dirtyBanner').hidden === false);
    const dirtyShown = await page.$eval('#dirtyBanner', (b) => !b.hidden);
    ok(dirtyShown, '编辑后显示失效横幅');
    const p4DisabledAfter = await page.$eval('#btnP4', (b) => b.disabled);
    ok(p4DisabledAfter, '编辑后导出按钮锁定，旧解不能当新解导出');

    // 重新求解后恢复
    await page.click('#btnSolve');
    await page.waitForFunction(() => document.getElementById('solveStatus').textContent.includes('精确最优解')
      || document.getElementById('solveStatus').textContent.includes('无法接框'), { timeout: 20000 });
    const p4ReEnabled = await page.$eval('#btnP4', (b) => !b.disabled);
    ok(p4ReEnabled, '重新求解后导出恢复');

    // 导出按钮点击不抛错，并校验 P4 字节内容
    const [dlP4] = await Promise.all([
      page.waitForEvent('download', { timeout: 5000 }),
      page.click('#btnP4'),
    ]);
    ok(!!dlP4, '触发 P4 文件下载');
    const p4Path = path.join(require('os').tmpdir(), 'e2e-out.pbm');
    await dlP4.saveAs(p4Path);
    const p4Text = fs.readFileSync(p4Path, 'latin1');
    ok(/^P4\n9 8\n/.test(p4Text), 'P4 头为 P4 + 宽9 高8');
    const p4Bytes = fs.readFileSync(p4Path);
    const headerLen = Buffer.byteLength('P4\n9 8\n');
    ok(p4Bytes.length === headerLen + Math.ceil(72 / 8), 'P4 像素字节数正确');

    const [dlJson] = await Promise.all([
      page.waitForEvent('download', { timeout: 5000 }),
      page.click('#btnJson'),
    ]);
    const jsonPath = path.join(require('os').tmpdir(), 'e2e-aug.json');
    await dlJson.saveAs(jsonPath);
    const aug = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const shownCost = parseInt(await page.textContent('#stCost'), 10);
    ok(aug.solvable === true && aug.totalCost === shownCost, `增补 JSON 代价 ${aug.totalCost} 与界面 ${shownCost} 一致`);
    ok(aug.totalCost >= 8, '改价后最优代价不低于原始代价 8，实际 ' + aug.totalCost);
    ok(Array.isArray(aug.added) && aug.added.length === 4, '增补 JSON 含 4 个新增格');
    ok(typeof aug.inputSignature === 'string' && aug.addedBitmap.length === 4, 'JSON 含输入签名与位图');
    if (process.env.SHOT) await page.screenshot({ path: path.join(ROOT, 'tools', 'e2e-solved.png') });

    // 无解场景：构造被禁填孔包围的岛，走真实文件导入通道
    await page.evaluate(async () => {
      const data = { rows: ['#######', '#.....#', '#..#..#', '#..#..#', '#.....#', '#######'] };
      const file = new File([JSON.stringify(data)], 'unsolv.json', { type: 'application/json' });
      const dt = new DataTransfer(); dt.items.add(file);
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.waitForFunction(() => document.getElementById('stSize').textContent === '6×7');
    await page.click('#btnSolve');
    await page.waitForFunction(() => document.getElementById('solveStatus').textContent.includes('无法接框'), { timeout: 20000 });
    const unsolvShown = await page.$eval('#unsolvBanner', (b) => !b.hidden);
    ok(unsolvShown, '无解时标出不可达岛并禁用导出');
    const p4Blocked = await page.$eval('#btnP4', (b) => b.disabled);
    ok(p4Blocked, '无解时 P4 导出锁定');

    // 深色主题切换无报错
    await page.click('#themeToggle');
    await page.waitForTimeout(100);
    ok(errors.length === 0, '全程无控制台错误: ' + errors.join(' | '));

    if (process.env.SHOT) await page.screenshot({ path: path.join(ROOT, 'tools', 'e2e-screenshot.png') });
  } catch (e) {
    fail++;
    console.error('测试异常:', e);
  } finally {
    await browser.close();
    server.close();
    console.log(`\n端到端结果: ${pass} 通过, ${fail} 失败`);
    process.exit(fail ? 1 : 0);
  }
});
