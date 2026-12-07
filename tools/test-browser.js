#!/usr/bin/env node
/*
 * test-browser.js — Playwright 浏览器端到端：
 * 起无依赖静态服务 → 打开 index.html → 校验自动载入 samples zip、
 * contain/cover 导出、真实鼠标拖拽、输入框置空、导出下载、2 万角标压力、
 * file:// 内嵌样例回退、控制台无错误；并截图到 work/out 供人工核验。
 *
 * 运行：node tools/test-browser.js   （需全局或本地 playwright + chromium）
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'work', 'out');
fs.mkdirSync(OUT, { recursive: true });

function loadPlaywright() {
  try { return require('playwright'); }
  catch (_) {
    const gp = '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright';
    return require(gp);
  }
}
const pw = loadPlaywright();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.ppm': 'application/octet-stream', '.zip': 'application/zip', '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      try {
        let urlPath = decodeURIComponent(req.url.split('?')[0]);
        let fp = path.normalize(path.join(ROOT, urlPath));
        if (!fp.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
        if (urlPath === '/') fp = path.join(ROOT, 'index.html');
        fs.readFile(fp, (err, data) => {
          if (err) { res.writeHead(404); res.end('not found: ' + urlPath); return; }
          res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream' });
          res.end(data);
        });
      } catch (e) { res.writeHead(500); res.end(String(e)); }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const failures = [];
function check(name, cond, extra) {
  if (cond) { console.log('  ✓ ' + name); }
  else { console.error('  ✗ ' + name + (extra ? ' :: ' + extra : '')); failures.push(name); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = await startServer();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const browser = await pw.chromium.launch({ headless: true });
  const errors = [];
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text())) errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  try {
    console.log('\n[B1] http 服务 + 自动载入仓库 zip');
    await page.goto(base + '/index.html', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.body.dataset.ready === '1' && window.__APP__ && window.__APP__.state.pipe, null, { timeout: 15000 });
    await sleep(300);
    const app0 = await page.evaluate(() => ({
      caseName: window.__APP__.state.caseName,
      export: window.__APP__.currentExport(),
      total: window.__APP__.state.marks.length,
      fit: window.__APP__.state.fit,
    }));
    check('案例来自 samples zip（fetch+zipio 路径）', app0.caseName.includes('clean-window-cases.zip'), app0.caseName);
    check('初始角标数=2', app0.total === 2, String(app0.total));
    check('contain 导出等于预言机', JSON.stringify(app0.export) === JSON.stringify({ '1': [14, 24, 28, 58], '2': [60, 4, 86, 34] }), JSON.stringify(app0.export));
    check('默认 fit=contain', app0.fit === 'contain');
    await page.screenshot({ path: path.join(OUT, 'shot-http-contain.png') });
    await page.locator('#mon-canvas').screenshot({ path: path.join(OUT, 'shot-mon-contain.png') });
    await page.locator('#src-canvas').screenshot({ path: path.join(OUT, 'shot-src-contain.png') });

    console.log('\n[B1b] 虚拟列表行点击选择');
    await page.click('#mark-list .mark-row[data-id="2"]');
    await sleep(100);
    const listSel = await page.evaluate(() => ({
      sel: window.__APP__.state.selectedId,
      selText: document.getElementById('sel-id').textContent,
      activeRow: !!document.querySelector('.mark-row.sel[data-id="2"]'),
    }));
    check('点击列表 #2 行 → 选中 #2', String(listSel.sel) === '2' && listSel.selText === '#2' && listSel.activeRow, JSON.stringify(listSel));
    await page.click('#mark-list .mark-row[data-id="1"]');
    await sleep(100);

    console.log('\n[B2] 切换 cover');
    await page.click('#fit-seg button[data-fit="cover"]');
    await sleep(200);
    const cov = await page.evaluate(() => window.__APP__.currentExport());
    check('cover 导出等于预言机', JSON.stringify(cov) === JSON.stringify({ '1': [34, 30, 38, 42], '2': [54, 20, 64, 32] }), JSON.stringify(cov));
    await page.screenshot({ path: path.join(OUT, 'shot-http-cover.png') });
    await page.locator('#mon-canvas').screenshot({ path: path.join(OUT, 'shot-mon-cover.png') });
    await page.click('#fit-seg button[data-fit="contain"]');
    await sleep(200);

    console.log('\n[B3] 真实鼠标拖拽角标 #1');
    const mon = page.locator('#mon-canvas');
    const bb = await mon.boundingBox();
    const startX = bb.x + (56 / 128) * bb.width;   // mark1 中心 M=(56,24)
    const startY = bb.y + (24 / 112) * bb.height;
    const before = await page.evaluate(() => JSON.parse(JSON.stringify(window.__APP__.state.marks.find(m => String(m.id) === '1').box.map(v => Number(v.n) / Number(v.d)))));
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 26, startY + 14, { steps: 12 });
    await page.mouse.up();
    await sleep(200);
    const drag = await page.evaluate(() => {
      const m = window.__APP__.state.marks.find(m => String(m.id) === '1');
      const e = window.__APP__.currentExport();
      return { box: m.box.map(v => Number(v.n) / Number(v.d)), exp: e['1'], rowSelected: !!document.querySelector('.mark-row.sel') };
    });
    check('拖拽后监看框发生移动', Math.abs(drag.box[0] - before[0]) > 1, `before=${before.join(',')} after=${drag.box.join(',')}`);
    check('拖拽后导出仍为偶整数半开矩形', Array.isArray(drag.exp) && drag.exp.length === 4 && drag.exp.every(v => Number.isInteger(v) && v % 2 === 0) && drag.exp[0] < drag.exp[2] && drag.exp[1] < drag.exp[3], JSON.stringify(drag.exp));
    check('列表选中行存在', drag.rowSelected);
    await page.screenshot({ path: path.join(OUT, 'shot-after-drag.png') });

    console.log('\n[B3b] 选中框手柄缩放（se 手柄）');
    await page.evaluate(() => window.__APP__.applyConfig(window.__APP__.state.rawConfig, '重置'));
    await sleep(150);
    const bb2 = await mon.boundingBox();
    const hx = bb2.x + (72 / 128) * bb2.width;  // #1 se 手柄 M=(72,33)
    const hy = bb2.y + (33 / 112) * bb2.height;
    await page.mouse.move(hx, hy);
    await page.mouse.down();
    await page.mouse.move(hx + 18, hy + 12, { steps: 10 });
    await page.mouse.up();
    await sleep(150);
    const resize = await page.evaluate(() => {
      const m = window.__APP__.state.marks.find(m => String(m.id) === '1');
      const e = window.__APP__.currentExport()['1'];
      return { box: m.box.map(v => Number(v.n) / Number(v.d)), exp: e };
    });
    check('se 手柄拖动使右/下边增大', resize.box[2] > 72.5 && resize.box[3] > 33.5, JSON.stringify(resize.box));
    check('手柄缩放后导出仍合法偶矩形', Array.isArray(resize.exp) && resize.exp.every(v => Number.isInteger(v) && v % 2 === 0), JSON.stringify(resize.exp));

    console.log('\n[B4] 输入框把 #2 移到监看外 → 空框 null');
    await page.evaluate(() => window.__APP__.selectId(2));
    await page.evaluate(() => {
      const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
      set('in-l', '-120'); set('in-t', '-120'); set('in-r', '-80'); set('in-b', '-80');
    });
    await sleep(150);
    const empty = await page.evaluate(() => ({
      exp2: window.__APP__.currentExport()['2'],
      emptyStat: document.getElementById('stat-empty').textContent,
      inspector: document.getElementById('inspect').textContent,
    }));
    check('#2 导出为 null', empty.exp2 === null, String(empty.exp2));
    check('空框计数=1', empty.emptyStat === '1', empty.emptyStat);
    check('检查器显示无交区', /无交区|空框/.test(empty.inspector), empty.inspector.slice(0, 80));

    console.log('\n[B5] 导出下载');
    // 先恢复样例配置，得到标准导出再测下载
    await page.evaluate(() => window.__APP__.applyConfig(window.__APP__.state.rawConfig, '恢复样例'));
    await sleep(200);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 8000 }),
      page.click('#btn-export'),
    ]);
    const dlPath = path.join(OUT, 'browser-download.json');
    await download.saveAs(dlPath);
    const dlJson = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
    check('下载文件是编号映射且内容正确', JSON.stringify(dlJson) === JSON.stringify({ '1': [14, 24, 28, 58], '2': [60, 4, 86, 34] }), JSON.stringify(dlJson));

    console.log('\n[B6] 2 万角标压力（浏览器内）');
    const stress = await page.evaluate(() => {
      const cfg = JSON.parse(JSON.stringify(window.__APP__.state.rawConfig));
      const marks = [];
      let seed = 987654321;
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
      const t0 = performance.now();
      for (let i = 1; i <= 20000; i++) {
        const x = rnd() * 120, y = rnd() * 104, w = 2 + rnd() * 30, h = 2 + rnd() * 24;
        marks.push({ id: i, box: [x.toFixed(3), y.toFixed(3), (x + w).toFixed(3), (y + h).toFixed(3)] });
      }
      cfg.marks = marks;
      window.__APP__.applyConfig(cfg, '20k-stress');
      const ms = performance.now() - t0;
      const exp = window.__APP__.currentExport();
      return { ms, keys: Object.keys(exp).length, total: document.getElementById('stat-total').textContent, domRows: document.querySelectorAll('.mark-row').length };
    });
    check('20000 角标全部进入导出映射', stress.keys === 20000, String(stress.keys));
    check('统计总数=20000', stress.total === '20000', stress.total);
    check('虚拟列表只渲染窗口行（≤60 DOM）', stress.domRows <= 60, String(stress.domRows));
    check('applyConfig+全量计算 < 2000ms', stress.ms < 2000, stress.ms.toFixed(0) + 'ms');
    await sleep(1200); // 等两帧大批量渲染
    await page.screenshot({ path: path.join(OUT, 'shot-20k.png') });
    const canvasOk = await page.evaluate(() => {
      const c = document.getElementById('mon-canvas');
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let nonBg = 0;
      for (let i = 0; i < d.length; i += 4 * 97) if (d[i] > 20 || d[i + 1] > 24 || d[i + 2] > 30) nonBg++;
      return nonBg;
    });
    check('20k 时监看画布仍有绘制内容', canvasOk > 50, String(canvasOk));

    console.log('\n[B7] file:// 直接打开 → 内嵌样例回退');
    const filePage = await context.newPage();
    const fileErrors = [];
    filePage.on('pageerror', (e) => fileErrors.push(e.message));
    await filePage.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
    await filePage.waitForFunction(() => document.body.dataset.ready === '1' && window.__APP__ && window.__APP__.state.pipe, null, { timeout: 15000 });
    await sleep(300);
    const fileApp = await filePage.evaluate(() => ({ name: window.__APP__.state.caseName, exp: window.__APP__.currentExport() }));
    check('file:// 使用内嵌样例', /内置样例/.test(fileApp.name), fileApp.name);
    check('file:// 导出正确', JSON.stringify(fileApp.exp) === JSON.stringify({ '1': [14, 24, 28, 58], '2': [60, 4, 86, 34] }), JSON.stringify(fileApp.exp));
    await filePage.screenshot({ path: path.join(OUT, 'shot-file.png') });
    check('file:// 无页面脚本错误', fileErrors.length === 0, fileErrors.join(' | '));
    await filePage.close();

    check('http 会话无控制台/页面错误', errors.length === 0, errors.slice(0, 5).join(' | '));
  } catch (e) {
    console.error('浏览器测试异常：', e);
    failures.push('exception: ' + e.message);
  } finally {
    await browser.close();
    server.close();
  }

  console.log(`\n浏览器测试：${failures.length ? '失败 ' + failures.length + ' 项 — ' + failures.join('; ') : '全部通过'}`);
  process.exit(failures.length ? 1 : 0);
})();
