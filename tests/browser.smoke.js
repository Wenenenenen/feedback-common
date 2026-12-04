// browser.smoke.js — Playwright 端到端冒烟（node tests/browser.smoke.js）
// 覆盖：页面加载无控制台错误、内置样例自动计算、canvas 实际绘制、
// #fileInput 注入 AP2 闸门夹具并经页面管线计算、JSON/CSV 下载导出、
// 真实鼠标点选三维查询点、仓库样例导入、dist 单文件 file:// 可开。
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = process.env.PORT || '8131';

function loadPlaywright() {
  try { return require('playwright'); }
  catch (e) {
    const globalPw = '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright';
    return require(globalPw);
  }
}
function findChromiumExecutable() {
  const home = process.env.HOME || '/home/wendy';
  const base = path.join(home, '.cache', 'ms-playwright');
  const candidates = [];
  if (fs.existsSync(base)) {
    for (const name of fs.readdirSync(base)) {
      if (name.startsWith('chromium_headless_shell-')) {
        candidates.push(path.join(base, name, 'chrome-headless-shell-linux64', 'chrome-headless-shell'));
      }
      if (name.startsWith('chromium-')) {
        candidates.push(path.join(base, name, 'chrome-linux', 'chrome'));
      }
    }
  }
  return candidates.find((p) => fs.existsSync(p)) || undefined;
}

// 验收点 2 的页面级夹具（与 tests/acceptance.test.js AP2 同构）
function ap2Fixture() {
  return {
    format: 'ap2-browser',
    sources: [
      { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
        triangles: [{ id: 10, v: [0, 1, 2], material: 1, rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }],
        transform: [[-1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] },
      { vertices: [[-2, -2, 0], [2, -2, 0], [-2, 2, 0]],
        triangles: [{ id: 11, v: [0, 1, 2], material: 2, rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }],
        transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] },
      { vertices: [[0, 0, 0], [1, 0, 0], [1, 0, 0]],
        triangles: [{ id: 12, v: [0, 1, 2], material: 1, rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }],
        transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] },
      { vertices: [[-10, -10, -1], [10, -10, -1], [-10, 10, -1]],
        triangles: [{ id: 13, v: [0, 1, 2], material: 1, rgb: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }],
        transform: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] },
    ],
    queries: [
      { id: 100, p: ['-1/4', '1/4', 1], n: [0, 0, 1], materials: [1], maxD2: 4 },
      { id: 101, p: ['-1/4', '1/4', 1], n: [1, 0, 0], materials: [1], maxD2: 4 },
      { id: 102, p: [0.5, 0.5, 5], n: [0, 0, 1], materials: [1], maxD2: 1 },
    ],
  };
}

(async () => {
  const { chromium } = loadPlaywright();
  const exe = findChromiumExecutable();
  const browser = await chromium.launch({ headless: true, executablePath: exe, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));

  // 启动静态服务器
  const server = spawn(process.execPath, [path.join(ROOT, 'tests', 'serve.js')], {
    cwd: ROOT, env: Object.assign({}, process.env, { PORT }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d.toString(); });
  server.stderr.on('data', (d) => { serverLog += d.toString(); });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('服务器启动超时：' + serverLog)), 8000);
    server.stdout.on('data', function wait(d) {
      if (d.toString().includes('已启动')) { clearTimeout(t); server.stdout.off('data', wait); resolve(); }
    });
  });

  try {
    // 1) 页面加载 + 内置样例自动计算
    await page.goto('http://127.0.0.1:' + PORT + '/index.html', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.SurfaceProof && window.ProofView && window.SurfaceTransfer, null, { timeout: 8000 });
    await page.waitForFunction(() => {
      const s = window.SurfaceProof.state;
      return s.stats && s.stats.queries === 2 && s.results.length === 2;
    }, null, { timeout: 8000 });
    const sampleState = await page.evaluate(() => {
      const s = window.SurfaceProof.state;
      return { r1: s.results[0], r2: s.results[1], status: document.getElementById('status').textContent };
    });
    if (sampleState.r1.faceId !== 4 || Math.abs(sampleState.r1.color[0] - 0.5) > 1e-9) throw new Error('内置样例 q1 错误：' + JSON.stringify(sampleState.r1));
    if (sampleState.r2.faceId !== 7 || Math.abs(sampleState.r2.color[2] - 0.25) > 1e-9) throw new Error('内置样例 q2 错误：' + JSON.stringify(sampleState.r2));
    console.log('✓ 页面加载，内置样例自动计算正确（面 4 / 面 7）');

    // 2) canvas 实际绘制（非全透明）
    const painted = await page.evaluate(() => {
      const c = document.getElementById('view3d');
      const ctx = c.getContext('2d');
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let nonEmpty = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) nonEmpty++;
      return nonEmpty;
    });
    if (painted < 2000) throw new Error('三维 canvas 绘制像素过少：' + painted);
    console.log('✓ 三维 canvas 已绘制，非透明像素', painted);
    await page.screenshot({ path: path.join(__dirname, 'browser-sample.png') });

    // 3) 注入 AP2 夹具（文件输入），页面管线自动计算
    const fixturePath = path.join(__dirname, 'fixtures', 'browser-ap2.json');
    fs.writeFileSync(fixturePath, JSON.stringify(ap2Fixture()));
    await page.setInputFiles('#fileInput', fixturePath);
    await page.waitForFunction(() => {
      const s = window.SurfaceProof.state;
      return s.results.length === 3 && s.stats && s.stats.triangles === 4;
    }, null, { timeout: 10000 });
    const ap2 = await page.evaluate(() => window.SurfaceProof.getResult(100));
    if (!ap2.hit || ap2.faceId !== 13 || Math.abs(ap2.d2 - 4) > 1e-9) {
      throw new Error('AP2 页面计算错误：' + JSON.stringify(ap2));
    }
    const ap2MissOrth = await page.evaluate(() => window.SurfaceProof.getResult(101));
    const ap2MissFar = await page.evaluate(() => window.SurfaceProof.getResult(102));
    if (ap2MissOrth.hit || ap2MissFar.hit) throw new Error('AP2 两个应未命中查询被命中');
    const rowCount = await page.$$eval('#resultBody tr', (trs) => trs.length);
    if (rowCount !== 3) throw new Error('结果表应有 3 行，实际 ' + rowCount);
    console.log('✓ 文件导入 AP2 夹具：#13 d2=4 胜出，正交/超距查询未命中，表格 3 行');
    await page.screenshot({ path: path.join(__dirname, 'browser-ap2.png') });

    // 4) 导出 JSON 下载并回读
    const [jsonDl] = await Promise.all([
      page.waitForEvent('download', { timeout: 8000 }),
      page.click('#exportJsonBtn'),
    ]);
    const jsonPath = path.join(__dirname, 'browser-export.json');
    await jsonDl.saveAs(jsonPath);
    const exported = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    if (exported.results.length !== 3 || exported.results[0].faceId !== 13) throw new Error('导出 JSON 内容错误');
    console.log('✓ JSON 导出下载：', jsonDl.suggestedFilename(), exported.results.length, '条');

    // 5) 导出 CSV
    const [csvDl] = await Promise.all([
      page.waitForEvent('download', { timeout: 8000 }),
      page.click('#exportCsvBtn'),
    ]);
    const csvPath = path.join(__dirname, 'browser-export.csv');
    await csvDl.saveAs(csvPath);
    const csv = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
    if (csv.length !== 4 || !csv[1].startsWith('100,1,13,')) throw new Error('CSV 内容错误：' + csv.slice(0, 2));
    console.log('✓ CSV 导出下载：', csvDl.suggestedFilename(), csv.length - 1, '数据行');

    // 6) 重新导入仓库真实样例，真实鼠标点选三维查询点 #2
    await page.setInputFiles('#fileInput', path.join(ROOT, 'samples', 'surface-transfer.json'));
    await page.waitForFunction(() => window.SurfaceProof.state.results.length === 2 &&
      window.SurfaceProof.getResult(1) && window.SurfaceProof.getResult(1).faceId === 4, null, { timeout: 8000 });
    // 等待查看器完成新场景的一帧绘制（_qScreen 刷新为样例的 1/2 两个点）
    await page.waitForFunction(() => {
      const qs = window.SurfaceProof.view._qScreen;
      return Array.isArray(qs) && qs.length === 2 && qs.some((q) => q.id === 2);
    }, null, { timeout: 8000 });
    const screenPos = await page.evaluate(() => {
      const v = window.SurfaceProof.view;
      const q = v._qScreen.find((q) => q.id === 2);
      const rect = v.canvas.getBoundingClientRect();
      return { x: rect.left + q.x, y: rect.top + q.y };
    });
    await page.mouse.click(screenPos.x, screenPos.y);
    await page.waitForFunction(() => window.SurfaceProof.state.activeQueryId === 2, null, { timeout: 3000 });
    const detailFace = await page.textContent('#detailBody');
    if (!detailFace.includes('#7')) throw new Error('点选查询 #2 后详情未显示面 #7');
    console.log('✓ 真实鼠标点选 canvas 查询点 #2 → 联动详情显示胜出面 #7');
    await page.screenshot({ path: path.join(__dirname, 'browser-pick.png') });

    // 7) 控件：隐藏连线后重绘不报错；主题切换
    await page.check('#tgLinks'); // 先确保勾选（初始已勾，check 幂等）
    await page.uncheck('#tgLinks');
    await page.waitForTimeout(150);
    await page.click('#themeBtn');
    await page.waitForTimeout(100);
    console.log('✓ 视图开关与主题切换无异常');

    // 8) dist 单文件 file:// 直接打开
    const distHtml = path.join(ROOT, 'dist', 'surface-transfer-proof.html');
    if (fs.existsSync(distHtml)) {
      const page2 = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      const errs2 = [];
      page2.on('pageerror', (e) => errs2.push(String(e)));
      await page2.goto('file://' + distHtml, { waitUntil: 'load' });
      await page2.waitForFunction(() => window.SurfaceProof && window.SurfaceProof.state.stats && window.SurfaceProof.state.stats.queries === 2, null, { timeout: 8000 });
      const dp = await page2.evaluate(() => {
        const c = document.getElementById('view3d');
        const ctx = c.getContext('2d');
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
        return n;
      });
      if (errs2.length) throw new Error('dist 页面错误：' + errs2.join('; '));
      if (dp < 2000) throw new Error('dist canvas 未绘制：' + dp);
      await page2.screenshot({ path: path.join(__dirname, 'browser-dist.png') });
      await page2.close();
      console.log('✓ dist 单文件 file:// 打开并自动计算、绘制正常');
    } else {
      console.log('— 跳过 dist 检查（未运行 npm run build:dist）');
    }

    if (errors.length) throw new Error('浏览器控制台错误：\n' + errors.join('\n'));
    console.log('\n浏览器冒烟测试全部通过（无控制台错误）');
  } finally {
    await browser.close();
    server.kill();
  }
})().catch((e) => { console.error('\n浏览器冒烟失败：', e); process.exit(1); });
