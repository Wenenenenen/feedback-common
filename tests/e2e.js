/*
 * 端到端浏览器测试（Playwright + 无头 Chromium）：
 * 静态服务 dist/，验证自动索引、点块查询、旋转/亮度差、过期锁定与导出。
 * 运行：node tests/e2e.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const DIST = path.join(__dirname, '..', 'dist');
const PORT = 8931;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.pgm': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
};

const server = http.createServer(function (req, res) {
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  let file = path.join(DIST, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(DIST)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, function (err, data) {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const results = [];
function check(name, cond, extra) {
  results.push({ name: name, ok: !!cond, extra: extra || '' });
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (extra ? ' :: ' + extra : ''));
}

(async function () {
  await new Promise(function (r) { server.listen(PORT, r); });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const consoleErrors = [];
  page.on('console', function (m) { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', function (e) { consoleErrors.push(String(e)); });

  await page.goto('http://127.0.0.1:' + PORT + '/', { waitUntil: 'networkidle' });

  // 等待自动索引完成
  await page.waitForFunction(function () {
    return document.getElementById('tileDup').textContent !== '–';
  }, { timeout: 15000 });
  const stats = await page.evaluate(function () {
    return {
      valid: document.getElementById('tileValid').textContent,
      groups: document.getElementById('tileGroups').textContent,
      dup: document.getElementById('tileDup').textContent,
      members: document.getElementById('tileMembers').textContent,
      status: document.getElementById('statusText').textContent,
    };
  });
  check('样图自动索引完成，统计块已填充', stats.dup !== '–' && stats.groups !== '–', JSON.stringify(stats));
  check('控制台无错误', consoleErrors.length === 0, consoleErrors.join(' | '));

  // 切到 s=4（样图在该边长下有 9 个重复组），等索引完成
  await page.fill('#sizeInput', '4');
  await page.dispatchEvent('#sizeInput', 'change');
  await page.waitForFunction(function () {
    return document.getElementById('staleBanner').hidden === true &&
      document.getElementById('tileDup').textContent !== '0' &&
      document.getElementById('tileDup').textContent !== '–';
  }, { timeout: 15000 });
  const dupAt4 = await page.textContent('#tileDup');
  check('s=4 下检出重复组', dupAt4 === '9', 'dup=' + dupAt4);

  // 总览表有行
  const ovRows = await page.locator('#ovTableBody tr').count();
  check('总览表渲染重复组行', ovRows > 0, ovRows + ' 行');

  // 从总览第一行进入一个重复组的首块，再在详情里找一个不重叠匹配。
  // 用合成 click：该布局下 Playwright 物理点击未派发到 table-row
  await page.$eval('#ovTableBody tr:first-child', function (tr) { tr.click(); });
  await page.waitForSelector('#detailBody:not([hidden])', { timeout: 5000 });
  const detail = await page.evaluate(function () {
    return {
      title: document.getElementById('detailTitle').textContent,
      cards: document.querySelectorAll('.match-card').length,
      badges: Array.from(document.querySelectorAll('.rot-badge')).map(function (b) { return b.textContent; }),
      deltas: Array.from(document.querySelectorAll('.match-card .delta'))
        .map(function (d) { return d.textContent; }),
      meta: Array.from(document.querySelectorAll('.meta-item .v')).map(function (v) { return v.textContent; }),
    };
  });
  check('块详情显示组号与元数据', /组 #/.test(detail.title), detail.title);
  check('详情含旋转角度徽章（0/90/180/270）', detail.badges.length > 0,
    Array.from(new Set(detail.badges)).join(','));
  check('亮度差 Δ 已计算', detail.deltas.length > 0, detail.deltas.slice(0, 4).join(' '));

  // 导出（在 s=4、存在重复组时进行；先切到导出标签，面板隐藏时表单不可操作）
  await page.$eval('.tabs button[data-tab="export"]', function (b) { b.click(); });
  await page.waitForFunction(function () {
    return document.getElementById('tab-export').classList.contains('active');
  });
  await page.selectOption('#exportFmt', 'txt');
  await page.evaluate(function () { document.getElementById('exportPreview').value = ''; });
  await page.$eval('#exportRun', function (b) { b.click(); });
  await page.waitForFunction(function () {
    return document.getElementById('exportPreview').value.indexOf('[组 ') >= 0;
  }, { timeout: 8000 });
  const exportTxt = await page.inputValue('#exportPreview');
  const groupHeaders = (exportTxt.match(/\[组 /g) || []).length;
  const coordLines = (exportTxt.match(/^\(\d+,\s*\d+\)$/gm) || []).length;
  const uniqueCoords = new Set(exportTxt.match(/^\(\d+,\s*\d+\)$/gm) || []).size;
  check('TXT 导出含组头与成员坐标', groupHeaders > 0 && coordLines > 0,
    groupHeaders + ' 组 / ' + coordLines + ' 成员行');
  check('成员坐标无重复（每组只列一次）', coordLines === uniqueCoords,
    coordLines + ' vs unique ' + uniqueCoords);

  // CSV
  await page.selectOption('#exportFmt', 'csv');
  await page.evaluate(function () { document.getElementById('exportPreview').value = ''; });
  await page.$eval('#exportRun', function (b) { b.click(); });
  await page.waitForFunction(function () {
    return document.getElementById('exportPreview').value.startsWith('group_id,');
  }, { timeout: 8000 });
  const exportCsv = await page.inputValue('#exportPreview');
  check('CSV 导出带表头', exportCsv.startsWith('group_id,members,x,y,'));

  // 改边长 -> 过期锁定（自动重建很快，轮询捕获至少一次出现）
  await page.fill('#sizeInput', '12');
  await page.dispatchEvent('#sizeInput', 'change');
  let staleSeen = false;
  for (let i = 0; i < 50; i++) {
    if (await page.locator('#staleBanner').isVisible()) { staleSeen = true; break; }
    await page.waitForTimeout(20);
  }
  check('改边长后出现过期锁定横幅', staleSeen);

  // 等新索引自动完成
  await page.waitForFunction(function () {
    return document.getElementById('staleBanner').hidden === true &&
      document.getElementById('tileGroups').textContent !== '–';
  }, { timeout: 15000 });
  const stats2 = await page.evaluate(function () {
    return document.getElementById('tileGroups').textContent;
  });
  check('重新索引后横幅解除、统计刷新', /\d/.test(stats2), 'groups=' + stats2);

  // 窄屏不横向溢出
  await page.setViewportSize({ width: 400, height: 900 });
  const overflow = await page.evaluate(function () {
    return document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
  });
  check('400px 窄屏无横向滚动', !overflow,
    'scrollW=' + await page.evaluate(function () { return document.documentElement.scrollWidth; }));

  // 掩膜：生成同尺寸 8 位 P5，左上角一片置 0（无效），其余 255
  const maskBytes = await page.evaluate(function () {
    const w = 48, h = 32;
    const head = new TextEncoder().encode('P5\n' + w + ' ' + h + '\n255\n');
    const body = new Uint8Array(w * h).fill(255);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) body[y * w + x] = 0;
    const out = new Uint8Array(head.length + body.length);
    out.set(head, 0); out.set(body, head.length);
    return Array.from(out);
  });
  const maskPath = path.join(require('os').tmpdir(), 'e2e-mask.pgm');
  fs.writeFileSync(maskPath, Buffer.from(maskBytes));
  const validBefore = await page.textContent('#tileValid');
  await page.setInputFiles('#maskInput', maskPath);
  await page.waitForFunction(function (before) {
    const v = document.getElementById('tileValid').textContent;
    return v !== '–' && v !== before && document.getElementById('staleBanner').hidden === true;
  }, validBefore, { timeout: 15000 });
  const validAfter = await page.textContent('#tileValid');
  check('载入掩膜后有效候选块数下降', validAfter !== validBefore,
    'before=' + validBefore + ' after=' + validAfter);
  const maskLabel = await page.textContent('#maskName');
  check('掩膜文件名已记录', /e2e-mask/.test(maskLabel), maskLabel);

  // 点击落在无效区的块 (0,0)，应提示未参与索引
  await page.$eval('.tabs button[data-tab="detail"]', function (b) { b.click(); });
  await page.fill('#coordX', '0');
  await page.fill('#coordY', '0');
  await page.$eval('#jumpBtn', function (b) { b.click(); });
  await page.waitForFunction(function () {
    return document.getElementById('detailEmpty').textContent.indexOf('无效像素') >= 0;
  }, { timeout: 5000 });
  const invalidNote = await page.textContent('#detailEmpty');
  check('无效块查询提示被掩膜剔除', /无效像素/.test(invalidNote), invalidNote);

  check('全程无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));

  await browser.close();
  server.close();
  const failed = results.filter(function (r) { return !r.ok; });
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' 通过');
  process.exit(failed.length ? 1 : 0);
})().catch(function (e) {
  console.error(e);
  server.close();
  process.exit(1);
});
