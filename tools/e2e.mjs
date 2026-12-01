// e2e.mjs — Playwright 端到端：自动样例 → 下载 → 坏包字节定位/旧预览保留 → 重开 →
// 真实点骨/时间轴锁帧 → 满额 1200x48 改参数 12 秒性能 → 截图。
// 运行：node tools/e2e.mjs   （使用全局 playwright 与缓存的 Chromium）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
const K = require(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'kfr-engine.js'));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = '/tmp/kfrtest';
const BAD = path.join(TMP, 'bad');
const SHOTS = path.join(TMP, 'shots');
fs.mkdirSync(BAD, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });
const PORT = 8137;
const BASE = `http://127.0.0.1:${PORT}/index.html`;

const failures = [];
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
  if (!cond) failures.push(name + (extra ? ' :: ' + extra : ''));
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- 启动静态服务器 ---
const server = spawn('python3', ['-I', '-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => { /* 服务器日志静默 */ });
async function waitServer() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/index.html`); if (r.ok) return; } catch { /* retry */ }
    await sleep(100);
  }
  throw new Error('静态服务器未启动');
}

// --- 构造坏包 ---
const sampleObj = JSON.parse(fs.readFileSync(path.join(ROOT, 'samples/pose-key-budget.json'), 'utf8'));
const sampleDs = K.parsePoseInput(sampleObj);
const samplePlan = K.solvePlan(sampleDs, sampleObj.tolerance, sampleObj.locked);
const goodBytes = Buffer.from(samplePlan.bytes);
fs.writeFileSync(path.join(TMP, 'e2e-sample-ref.kfr1'), goodBytes);

const badFiles = {};
badFiles.trunc = path.join(BAD, 'bad-trunc.kfr1');
fs.writeFileSync(badFiles.trunc, goodBytes.subarray(0, 24));
badFiles.magic = path.join(BAD, 'bad-magic.kfr1');
const magicBad = Buffer.from(goodBytes); magicBad[0] = 0x58; magicBad[1] = 0x58;
fs.writeFileSync(badFiles.magic, magicBad);
badFiles.tail = path.join(BAD, 'bad-tail.kfr1');
fs.writeFileSync(badFiles.tail, Buffer.concat([goodBytes, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04])]));
badFiles.leb = path.join(BAD, 'bad-leb.kfr1');
// N=2 B=1 parent=-1; 旋转 2 字节; 首帧 x 用非规范 ULEB(0)=80 00（偏移 10）
fs.writeFileSync(badFiles.leb, Buffer.from([
  0x4b, 0x46, 0x52, 0x31, 0x02, 0x00, 0x01, 0xff,
  0x00, 0x00,
  0x80, 0x00,  // 非规范 ULEB128
  0x00,        // 首帧 y
  0x00,        // 段模式 保持
  0x01,        // 段长 1
  0x00, 0x00,  // 横纵差
]));

let browser, page;
try {
  await waitServer();
  browser = await chromium.launch({
    headless: true,
    executablePath: '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
  });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  page = await ctx.newPage();
  page.on('pageerror', (e) => failures.push('页面未捕获异常: ' + e.message));
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  // 1. 打开页面并等待样例自动求解
  const tLoad0 = Date.now();
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.PoseApp && window.PoseApp.getState().plan, null, { timeout: 20000 });
  const loadMs = Date.now() - tLoad0;
  let st = await page.evaluate(() => window.PoseApp.getState());
  check('样例自动载入并求出方案', !!st.plan, `load+first solve ${loadMs}ms, plan=${JSON.stringify(st.plan && { size: st.plan.size, keys: st.plan.keys })}`);
  check('样例最优为 48 字节单线性段 [0,7)m1', st.plan && st.plan.size === 48 &&
    JSON.stringify(st.plan.keys) === JSON.stringify([[7, 1]]), JSON.stringify(st.plan && st.plan.keys));
  check('样例锁帧 [3] 被带入', JSON.stringify(st.locks) === '[3]', JSON.stringify(st.locks));
  await page.screenshot({ path: path.join(SHOTS, '01-sample-overlay.png') });

  // 2. 真实下载按钮
  const dlPromise = page.waitForEvent('download', { timeout: 8000 });
  await page.click('#btnDownload');
  const dl = await dlPromise;
  const dlPath = path.join(TMP, 'e2e-sample.kfr1');
  await dl.saveAs(dlPath);
  const dlBuf = fs.readFileSync(dlPath);
  check('下载的 .kfr1 与引擎字节一致', dlBuf.equals(goodBytes), `${dlBuf.length}B`);

  // 3. 坏包：每种都要报字节偏移且保留旧预览
  for (const [kind, file] of Object.entries(badFiles)) {
    await page.locator('#kfrFile').setInputFiles(file);
    await page.waitForSelector('#errorBanner:not([hidden])', { timeout: 6000 });
    const msg = await page.locator('#errorMsg').textContent();
    const est = await page.evaluate(() => window.PoseApp.getState());
    const m = msg.match(/字节偏移 (\d+)（文件第 (\d+) 字节）/);
    check(`坏包[${kind}] 指出字节位置`, !!m, m ? `offset=${m[1]}` : msg.slice(0, 80));
    check(`坏包[${kind}] 保留旧预览(plan 仍在且 48B)`, est.previewIntact === true && est.activeSource === 'plan' && est.plan.size === 48,
      `source=${est.activeSource}, planSize=${est.plan && est.plan.size}`);
    check(`坏包[${kind}] 记录结构化错误偏移`, !!est.lastPackageError && typeof est.lastPackageError.offset === 'number',
      JSON.stringify(est.lastPackageError && est.lastPackageError.error || est.lastPackageError).slice(0, 120));
    await page.click('#btnDismissError');
    await page.waitForFunction(() => document.getElementById('errorBanner').hidden === true, null, { timeout: 3000 });
  }

  // 4. 重新打开好包
  await page.locator('#kfrFile').setInputFiles(dlPath);
  await page.waitForSelector('#noticeBanner:not([hidden])', { timeout: 6000 });
  st = await page.evaluate(() => window.PoseApp.getState());
  check('重开下载的压包成功', st.activeSource === 'package' && st.package && st.package.segments === 1, JSON.stringify(st.package));
  check('重开后无错误横幅', (await page.locator('#errorBanner').isHidden()));
  await page.screenshot({ path: path.join(SHOTS, '02-reopened.png') });

  // 5. 真实鼠标点骨头
  const boxStage = await page.locator('#stageCanvas').boundingBox();
  const pos2 = await page.evaluate(() => window.PoseApp.boneScreenPos(2));
  check('点骨坐标可计算', !!pos2 && pos2.x > 0 && pos2.y > 0, JSON.stringify(pos2));
  await page.mouse.click(boxStage.x + pos2.x, boxStage.y + pos2.y);
  await page.waitForFunction(() => {
    const p = document.getElementById('bonePanel');
    return p && p.textContent.includes('骨 #2');
  }, null, { timeout: 5000 });
  st = await page.evaluate(() => window.PoseApp.getState());
  check('真实点击画布选中骨 #2 且面板更新', st.selectedBone === 2, `selected=${st.selectedBone}`);

  // 5b. 相机缩放按钮 + 复位
  const cam0 = await page.evaluate(() => window.PoseApp.camState());
  await page.click('#camZoomIn');
  await page.click('#camZoomIn');
  const cam1 = await page.evaluate(() => window.PoseApp.camState());
  check('相机放大按钮生效', cam1.zoom > cam0.zoom * 1.5, `zoom ${cam0.zoom} -> ${cam1.zoom}`);
  await page.click('#camReset');
  const cam2 = await page.evaluate(() => window.PoseApp.camState());
  check('相机复位', cam2.zoom === 1 && cam2.ox === 0 && cam2.oy === 0, JSON.stringify(cam2));
  // 滚动到底部卡片并截图（骨面板/误差曲线/分段表）
  await page.evaluate(() => document.querySelector('.bottom-grid').scrollIntoView({ behavior: 'instant', block: 'start' }));
  await sleep(300);
  await page.screenshot({ path: path.join(SHOTS, '06-bottom-panels.png') });
  await page.evaluate(() => window.scrollTo(0, 0));

  // 6. 真实点击时间轴锁泳道切换锁帧
  const boxTl = await page.locator('#timelineCanvas').boundingBox();
  const tx = await page.evaluate(() => window.PoseApp.timelineX(2));
  const ty = await page.evaluate(() => window.PoseApp.timelineLockY());
  await page.mouse.click(boxTl.x + tx, boxTl.y + ty);
  await page.waitForFunction(() => window.PoseApp.getState().locks.includes(2), null, { timeout: 8000 });
  st = await page.evaluate(() => window.PoseApp.getState());
  check('点击锁泳道为帧 2 加锁', st.locks.includes(2) && st.locks.includes(3), JSON.stringify(st.locks));
  await page.evaluate(() => window.PoseApp.setLocks([3]));
  await page.evaluate(() => window.PoseApp.waitForPlan(8000));

  // 7. 满额输入 1200x48（等待新数据集的首个方案，避免读到旧样例 plan）
  const fullPath = path.join(TMP, 'full.json');
  check('满额数据存在', fs.existsSync(fullPath), fullPath);
  const tFull0 = Date.now();
  await page.locator('#jsonFile').setInputFiles(fullPath);
  await page.waitForFunction(() => {
    const s = window.PoseApp.getState();
    return s.N === 1200 && s.B === 48 && s.plan && s.plan.size === 231843 && s.plan.segments === 1199;
  }, null, { timeout: 40000 });
  const fullLoadMs = Date.now() - tFull0;
  st = await page.evaluate(() => window.PoseApp.getState());
  check('满额 1200x48 首次求解完成', st.N === 1200 && st.B === 48 && st.plan.size === 231843 && st.plan.segments === 1199,
    `import+profile+first solve wall ${fullLoadMs}ms, size=${st.plan && st.plan.size}, segs=${st.plan && st.plan.segments}`);
  await page.screenshot({ path: path.join(SHOTS, '03-full-default.png') });

  // 8. 改误差（API 路径，计时）
  let t0 = Date.now();
  st = await page.evaluate(async () => await window.PoseApp.setTolerance(100000));
  const tolMs = Date.now() - t0;
  check('满额改误差后 12s 内出方案', tolMs < 12000, `wall ${tolMs}ms`);
  check('大容差最优为 64435B / 35 段（与 Node 基准一致）', st.plan.size === 64435 && st.plan.segments === 35,
    `size=${st.plan.size} segs=${st.plan.segments} solveMs=${st.plan.solveMs}`);
  const looseB64 = await page.evaluate(() => {
    const b = window.PoseApp.getBytes(); let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
  });
  fs.writeFileSync(path.join(TMP, 'e2e-full-loose.kfr1'), Buffer.from(looseB64, 'base64'));
  await page.screenshot({ path: path.join(SHOTS, '04-full-loose-tol.png') });

  // 9. 改锁帧（锁全部，计时）
  const allFrames = Array.from({ length: 1200 }, (_, i) => i);
  t0 = Date.now();
  st = await page.evaluate((arr) => window.PoseApp.setLocks(arr), allFrames);
  const lockMs = Date.now() - t0;
  check('满额锁全部帧后 12s 内出方案', lockMs < 12000, `wall ${lockMs}ms`);
  check('锁全部帧 -> 逐帧关键 1199 段 / 231843B', st.plan.segments === 1199 && st.plan.size === 231843,
    `segs=${st.plan.segments} size=${st.plan.size}`);

  // 10. UI 输入框路径改回默认参数（debounce）
  await page.fill('#tolInput', '2');
  await page.fill('#lockedInput', '120, 600, 1199');
  await page.waitForFunction(() => {
    const s = window.PoseApp.getState();
    return s.tol === 2 && JSON.stringify(s.locks) === JSON.stringify([120, 600, 1199]) && s.plan && s.plan.size === 231843;
  }, null, { timeout: 10000 });
  st = await page.evaluate(() => window.PoseApp.getState());
  check('UI 输入改误差/锁帧收敛到默认最优', st.tol === 2 && st.plan.size === 231843, JSON.stringify(st.locks));
  const defB64 = await page.evaluate(() => {
    const b = window.PoseApp.getBytes(); let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s);
  });
  fs.writeFileSync(path.join(TMP, 'e2e-full-default.kfr1'), Buffer.from(defB64, 'base64'));
  await page.screenshot({ path: path.join(SHOTS, '05-full-restored.png') });

  // 控制台错误（忽略 favicon/网络无关）
  const realConsoleErrors = consoleErrors.filter(t => !/favicon|Failed to load resource.*404/.test(t));
  check('浏览器控制台无错误', realConsoleErrors.length === 0, realConsoleErrors.slice(0, 3).join(' | '));

  await ctx.close();
} catch (e) {
  failures.push('E2E 异常: ' + (e.stack || e.message));
  console.error(e);
  try { await page && page.screenshot({ path: path.join(SHOTS, 'error-state.png') }); } catch { /* ignore */ }
} finally {
  try { await browser && browser.close(); } catch { /* ignore */ }
  server.kill('SIGTERM');
}

console.log(`\n${failures.length === 0 ? 'ALL E2E CHECKS PASSED' : failures.length + ' CHECK(S) FAILED'}`);
for (const f of failures) console.log('  ✗ ' + f);
process.exit(failures.length ? 1 : 0);
