// 浏览器冒烟：加载页面、样例切换、h 联动、选择、导出、编辑拦截、撤销；截图存 work/shots
const http = require('http');
const fs = require('fs');
const path = require('path');

let playwright;
try { playwright = require('playwright'); }
catch { playwright = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'); }

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'work', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const fp = path.join(ROOT, p);
  if (!fp.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    res.end(data);
  });
});

const errors = [];
function assert(cond, msg) { if (!cond) { errors.push(msg); console.error('  ✗', msg); } else console.log('  ✓', msg); }

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const PORT = server.address().port;
  const browser = await playwright.chromium.launch({
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'],
  });
  const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
  page.on('console', m => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));

  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__roofApp && window.__roofApp.result, { timeout: 15000 });
  await page.waitForTimeout(800); // 等 Three 首帧
  const init = await page.evaluate(() => {
    const r = window.__roofApp.result;
    return {
      name: r.name, watertight: r.stats.is_watertight, areaErr: r.stats.area_error,
      nodes: r.nodes.length, edges: r.gedges.filter(g => !g.eave).length,
      tableRows: document.querySelectorAll('#edgeTable tbody tr').length,
      nodeRows: document.querySelectorAll('#nodeTable tbody tr').length,
      webgl: (() => { const c = document.getElementById('canvas3d'); const gl = c.getContext('webgl2') || c.getContext('webgl'); return !!gl; })(),
      statsText: document.getElementById('statsGrid').textContent,
    };
  });
  console.log('initial:', JSON.stringify(init, null, 1));
  assert(init.name.includes('l_shape'), '默认加载 L 样例');
  assert(init.watertight === true, 'L 水密');
  assert(init.areaErr < 1e-5, 'L 面积误差 ' + init.areaErr);
  assert(init.tableRows === init.edges, '边表行数=' + init.edges);
  assert(init.nodeRows >= 4, '事件节点表行数 ' + init.nodeRows);
  assert(init.webgl, 'WebGL 上下文可用（SwiftShader）');
  await page.screenshot({ path: path.join(SHOTS, '01-l-shape.png') });

  // 切换四合院
  await page.selectOption('#sampleSelect', 'courtyard_mansion');
  await page.waitForFunction(() => window.__roofApp.result.name.includes('courtyard'), { timeout: 5000 });
  await page.waitForTimeout(500);
  const cy = await page.evaluate(() => {
    const r = window.__roofApp.result;
    window.__roofApp.setH(r.stats.max_height * 0.5);
    return { areaErr: r.stats.area_error, watertight: r.stats.is_watertight, h: window.__roofApp.h, rings: window.RoofEngine.sliceWavefront(r, window.__roofApp.h).length };
  });
  assert(cy.areaErr < 1e-5 && cy.watertight, '四合院不变量');
  assert(cy.rings >= 1, 'h 中点有波前环');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, '02-courtyard-half.png') });

  // 十字
  await page.selectOption('#sampleSelect', 'symmetric_cross');
  await page.waitForFunction(() => window.__roofApp.result.name.includes('cross'), { timeout: 5000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(SHOTS, '03-cross.png') });

  // 选择表格行联动
  await page.click('#edgeTable tbody tr:first-child');
  await page.waitForTimeout(150);
  const selSkel = await page.evaluate(() => document.getElementById('selectionBody').textContent);
  assert(selSkel.includes('骨架边'), '点击边表 → 检查器显示骨架边');
  await page.click('#nodeTable tbody tr:first-child');
  await page.waitForTimeout(150);
  const selNode = await page.evaluate(() => document.getElementById('selectionBody').textContent);
  assert(selNode.includes('事件节点'), '点击节点表 → 检查器显示事件节点');
  await page.screenshot({ path: path.join(SHOTS, '04-selection.png') });

  // 导出 OBJ / JSON（顺序点击并等待下载，避免事件竞争）
  const objPath = path.join(SHOTS, 'export.obj');
  const jsonPath = path.join(SHOTS, 'export.json');
  const [objD] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#btnOBJ'),
  ]);
  await objD.saveAs(objPath);
  const [jsonD] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#btnJSON'),
  ]);
  await jsonD.saveAs(jsonPath);
  const objTxt = fs.readFileSync(objPath, 'utf8');
  const jsonObj = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert(objTxt.includes('v ') && objTxt.includes('vt ') && objTxt.includes('vn ') && /^f /m.test(objTxt), 'OBJ 含 v/vt/vn/f');
  assert(Array.isArray(jsonObj.nodes) && Array.isArray(jsonObj.skeleton_edges) && Array.isArray(jsonObj.faces), '骨架 JSON schema');
  assert(jsonObj.stats.is_watertight === true, 'JSON stats 水密');
  // OBJ 顶点数与引擎 mesh 一致
  const engineObj = await page.evaluate(() => window.__roofApp.exportOBJ());
  const objV = objTxt.split('\n').filter(l => l.startsWith('v ')).length;
  const engV = engineObj.split('\n').filter(l => l.startsWith('v ')).length;
  assert(objV === engV && objV > 0, `OBJ 顶点一致 ${objV}`);

  // 回到 L，测试非法相邻双山墙被 UI 拦截且保留原结果
  await page.selectOption('#sampleSelect', 'l_shape_asymmetric');
  await page.waitForFunction(() => window.__roofApp.result.name.includes('l_shape'), { timeout: 5000 });
  await page.evaluate(() => window.__roofApp.select({ kind: 'source', id: 0 })); // 边0（其邻边1已是山墙）
  await page.waitForTimeout(100);
  await page.check('#editGable');
  await page.click('#editApply');
  await page.waitForTimeout(300);
  const blocked = await page.evaluate(() => ({
    banner: document.getElementById('banner').textContent,
    edge0gable: window.__roofApp.doc.outer.edges[0].gable,
    stillL: window.__roofApp.result.name.includes('l_shape'),
  }));
  assert(blocked.banner.includes('相邻') && blocked.banner.includes('边'), '相邻双山墙拦截并指出边号: ' + blocked.banner.slice(0, 80));
  assert(blocked.edge0gable !== true, '被拦截后文档未被修改');
  assert(blocked.stillL, '保留原结果');
  await page.screenshot({ path: path.join(SHOTS, '05-invalid-gable.png') });

  // 合法顶点拖拽（钩子模拟）+ 撤销
  const before = await page.evaluate(() => window.__roofApp.doc.outer.vertices[0].slice());
  await page.evaluate(() => window.__roofApp.moveVertex(0, 0, 0.7, 0.6));
  await page.waitForTimeout(200);
  const moved = await page.evaluate(() => ({ v: window.__roofApp.doc.outer.vertices[0], ok: window.__roofApp.result.ok }));
  assert(Math.abs(moved.v[0] - 0.7) < 1e-9 && moved.ok, '合法改点提交并重算');
  await page.evaluate(() => window.__roofApp.undo());
  await page.waitForTimeout(200);
  const undone = await page.evaluate(() => window.__roofApp.doc.outer.vertices[0]);
  assert(Math.abs(undone[0] - before[0]) < 1e-9 && Math.abs(undone[1] - before[1]) < 1e-9, '撤销恢复顶点');

  // 真实鼠标拖拽二维画布顶点 0（验证 pointer 坐标映射 / 拖拽提交链路）
  const vp = await page.evaluate(() => window.__roofApp.vertexScreen(0, 0));
  await page.mouse.move(vp.x, vp.y);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) await page.mouse.move(vp.x + 30 * i / 6, vp.y + 20 * i / 6, { steps: 2 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  const dragRes = await page.evaluate(() => ({
    v: window.__roofApp.doc.outer.vertices[0],
    ok: window.__roofApp.result.ok,
    banner: document.getElementById('banner').textContent.slice(0, 60),
  }));
  const dragMoved = Math.hypot(dragRes.v[0] - before[0], dragRes.v[1] - before[1]) > 0.5;
  assert(dragMoved && dragRes.ok, '真实拖拽顶点已提交并重算: v0=' + JSON.stringify(dragRes.v));
  await page.evaluate(() => window.__roofApp.undo());
  await page.waitForTimeout(200);

  // 高度滑块联动
  const hExpected = await page.evaluate(() => {
    const r = window.__roofApp.result;
    const target = r.stats.max_height * 0.3;
    const s = document.getElementById('hSlider');
    s.value = String(target); s.dispatchEvent(new Event('input', { bubbles: true }));
    return target;
  });
  await page.waitForTimeout(200);
  const hShown = await page.evaluate(() => ({ badge: document.getElementById('hBadge').textContent, h: window.__roofApp.h }));
  assert(Math.abs(hShown.h - hExpected) < 1e-6 && hShown.badge.includes(hExpected.toFixed(3)), '高度滑块联动: ' + hShown.badge);
  await page.screenshot({ path: path.join(SHOTS, '06-final.png') });

  await browser.close();
  server.close();
  console.log('\n' + '='.repeat(50));
  if (errors.length) { console.log('BROWSER SMOKE FAILURES:', errors.length); errors.forEach(e => console.log(' -', e)); process.exit(1); }
  console.log('BROWSER SMOKE ALL PASSED; screenshots in', SHOTS);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
