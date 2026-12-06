// 端到端验收：通过真实 UI（及页面暴露的 __poseProof 钩子）重放 acceptance_points
// 的全部黄金向量与交互路径，并捕获导出文件。
// 运行：node test/acceptance.e2e.mjs
import { chromium } from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.mjs';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const PORT = 8761;
const SHOTS = '/tmp/pose-proof-shots';
mkdirSync(SHOTS, { recursive: true });

const MIME = {
  '.html': 'text/html;charset=utf-8', '.js': 'text/javascript;charset=utf-8',
  '.mjs': 'text/javascript;charset=utf-8', '.css': 'text/css;charset=utf-8',
  '.json': 'application/json;charset=utf-8', '.obj': 'text/plain;charset=utf-8',
};
const server = createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = normalize(join(root, p));
  if (!file.startsWith(root)) { res.writeHead(403); return res.end(); }
  try {
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(readFileSync(file));
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; failures.push(name + ' ' + extra); console.log('  ✗', name, extra); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

async function status() { return page.evaluate(() => window.__poseProof.getStatus()); }
async function vertex(v) { return page.evaluate((i) => window.__poseProof.getVertex(i), v); }

try {
  /* ---------- 0. 打开页面并自动导入 samples ---------- */
  await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => !!window.__poseProof && document.getElementById('solveBadgeText').textContent.includes('求解有效'), null, { timeout: 8000 });
  await sleep(300);
  let st = await status();
  check('自动 fetch 并导入 samples/pose-correctives.json', st.source === 'samples/pose-correctives.json', st.source);
  check('样例：2 姿势 / 4 顶点 / R=5 / 求解有效', st.nPoses === 2 && st.nVerts === 4 && st.radius === 5 && st.solveOk, JSON.stringify(st));
  check('样例标定最大残差 < 1e-8', st.maxResidual < 1e-8, String(st.maxResidual));
  await page.screenshot({ path: join(SHOTS, '01-shipped-initial.png') });

  // 画布确实画出了非背景内容
  const paintStats = await page.evaluate(() => {
    const c = document.getElementById('view');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let meshPixels = 0;
    for (let i = 0; i < d.length; i += 16) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      if (r > 120 && g > 100 && b > 80) meshPixels++;
    }
    return { w: c.width, h: c.height, meshPixels };
  });
  check('3D 画布有网格像素输出', paintStats.meshPixels > 200, JSON.stringify(paintStats));

  /* ---------- 验收点 1：UI 修改半径/控制量/样本位移，同一顶点核对 ---------- */
  // 半径改 4
  await page.fill('#radiusNum', '4');
  await page.dispatchEvent('#radiusNum', 'input');
  await page.waitForFunction(() => { const s = window.__poseProof.getStatus(); return s.radius === 4 && s.solveOk; }, null, { timeout: 8000 });

  // 编辑姿势 #11（第 0 行）位移为 [顶点0, x=1, 0, 0]（点 id 芯片确保选中该行）
  await page.click('#poseTbody tr[data-i="0"] .id-chip');
  await page.waitForSelector('#deltaList .delta-row');
  await page.fill('#deltaList .delta-row[data-di="0"] .d-v', '0');
  await page.fill('#deltaList .delta-row[data-di="0"] .d-x', '1');
  await page.fill('#deltaList .delta-row[data-di="0"] .d-y', '0');
  await page.fill('#deltaList .delta-row[data-di="0"] .d-z', '0');
  await page.waitForFunction(() => { const s = window.__poseProof.getStatus(); return s.solveOk && s.maxResidual < 1e-8 && s.radius === 4; }, null, { timeout: 8000 });

  // 编辑姿势 #19（第 1 行）控制量为 [2,0,0,0]
  for (const [k, val] of [[0, '2'], [1, '0'], [2, '0'], [3, '0']]) {
    await page.fill(`#poseTbody tr[data-i="1"] .pose-ctrl-input[data-k="${k}"]`, val);
  }
  // 编辑姿势 #19 位移为 [顶点1, x=1, 0, 0]
  await page.click('#poseTbody tr[data-i="1"] .id-chip');
  await page.waitForFunction(() => document.querySelectorAll('#deltaList .delta-row').length === 1);
  await page.fill('#deltaList .delta-row[data-di="0"] .d-v', '1');
  await page.fill('#deltaList .delta-row[data-di="0"] .d-x', '1');
  await page.fill('#deltaList .delta-row[data-di="0"] .d-y', '0');
  await page.fill('#deltaList .delta-row[data-di="0"] .d-z', '0');
  await page.waitForFunction(() => { const s = window.__poseProof.getStatus(); return s.solveOk && s.maxResidual < 1e-8 && s.radius === 4; }, null, { timeout: 8000 });

  // 当前控制量 → (1,0,0,0)（用数字输入框，等价于推动控制杆）
  for (const [k, val] of [[0, '1'], [1, '0'], [2, '0'], [3, '0']]) {
    await page.fill(`#curNum${k}`, val);
    await page.dispatchEvent(`#curNum${k}`, 'input');
  }
  await page.waitForFunction(() => document.getElementById('vDispFrac').textContent.includes('9/16'), null, { timeout: 5000 });

  let v0 = await vertex(0), v1 = await vertex(1);
  check('验收点2：中点 (1,0,0,0) 顶点0 x 位移 = 9/16', v0.dispFrac[0] === '9/16', JSON.stringify(v0.dispFrac));
  check('验收点2：中点 (1,0,0,0) 顶点1 x 位移 = 9/16', v1.dispFrac[0] === '9/16', JSON.stringify(v1.dispFrac));
  check('UI 顶点核对面板显示 9/16', (await page.textContent('#vDispFrac')).includes('9/16'));

  // 标定姿势各自精确还原：把当前姿态切到标定姿势控制量
  await page.evaluate(() => window.__poseProof.setCurrent([0, 0, 0, 0]));
  await sleep(60);
  v0 = await vertex(0);
  check('标定 #11 姿态下顶点0 绝对 x 坐标 = 1（精确还原）', v0.coordFrac[0] === '1', JSON.stringify(v0.coordFrac));
  await page.evaluate(() => window.__poseProof.setCurrent([2, 0, 0, 0]));
  await sleep(60);
  v1 = await vertex(1);
  check('标定 #19 姿态下顶点1 绝对 x 坐标 = 3（基础2+位移1，精确还原）', v1.coordFrac[0] === '3', JSON.stringify(v1.coordFrac));
  st = await status();
  check('联立最大残差仍 < 1e-8（精确还原）', st.maxResidual < 1e-8, String(st.maxResidual));
  await page.evaluate(() => window.__poseProof.setCurrent([1, 0, 0, 0]));

  /* ---------- 验收点 3：边界外回基础网格 + 3159/2800 ---------- */
  await page.evaluate(() => window.__poseProof.setCurrent([6, 0, 0, 0]));
  await sleep(80);
  v0 = await vertex(0); v1 = await vertex(1);
  check('验收点3：(6,0,0,0) 顶点0 位移全 0', v0.dispFrac.every((x) => x === '0'), JSON.stringify(v0.dispFrac));
  check('验收点3：(6,0,0,0) 顶点1 位移全 0', v1.dispFrac.every((x) => x === '0'), JSON.stringify(v1.dispFrac));
  check('范围徽标提示超出全部核 → 基础网格', (await page.textContent('#rangeBadge')).includes('超出全部'));
  await page.screenshot({ path: join(SHOTS, '02-outside-range-base.png') });

  await page.evaluate(() => window.__poseProof.setCurrent([-1, 0, 0, 0]));
  await page.waitForFunction(() => document.getElementById('vDispFrac').textContent.includes('3159/2800'), null, { timeout: 5000 });
  v0 = await vertex(0);
  check('验收点3：(-1,0,0,0) 顶点0 x 位移 = 3159/2800', v0.dispFrac[0] === '3159/2800', JSON.stringify(v0.dispFrac));
  check('顶点0 绝对坐标分数同为 3159/2800（基础 x=0）', v0.coordFrac[0] === '3159/2800', JSON.stringify(v0.coordFrac));
  await page.screenshot({ path: join(SHOTS, '03-vector-3159.png') });

  // 导出当前有效 OBJ 并捕获下载
  const [dlGood] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#exportObjBtn'),
  ]);
  await dlGood.saveAs(join(SHOTS, 'acceptance-r4-good.obj'));
  const objGood = readFileSync(join(SHOTS, 'acceptance-r4-good.obj'), 'utf8');
  check('导出 OBJ 含 v 3159/2800 0 0', objGood.includes('v 3159/2800 0 0'), objGood.split('\n').slice(4, 9).join(' | '));
  check('导出 OBJ 面编号保持绕序 f 1 2 3 / f 3 2 4', objGood.includes('f 1 2 3') && objGood.includes('f 3 2 4'));

  /* ---------- 验收点 4：制造相关样本 → 指出编号 + 冻结 + 导出上次有效 ---------- */
  // 记录奇异前画布像素校验和，稍后确认视口保留上一帧、未被清空
  const canvasChecksum = () => page.evaluate(() => {
    const c = document.getElementById('view');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 400) h = (h * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0;
    return h;
  });
  const hashBefore = await canvasChecksum();
  await page.fill('#poseTbody tr[data-i="1"] .pose-ctrl-input[data-k="0"]', '0');
  await page.waitForSelector('#alertBar:not([hidden])', { timeout: 5000 });
  await page.waitForFunction(() => window.__poseProof.getStatus().singular === true, null, { timeout: 5000 });
  const alertText = await page.textContent('#alertBar');
  check('奇异告警列出两个编号 #11 与 #19', alertText.includes('#11') && alertText.includes('#19'), alertText.slice(0, 200));
  st = await status();
  check('状态机报告 singular 且 correlated=[0,1]', st.singular && st.correlated.length === 2 &&
    st.correlated.map((c) => c.index).sort().join(',') === '0,1', JSON.stringify(st.correlated));
  check('相关行在表格中高亮', await page.locator('#poseTbody tr.correlated').count() === 2);
  await page.waitForFunction(() => document.getElementById('frozenTag').hidden === false);
  v0 = await vertex(0);
  check('冻结期间核对面板仍为上次有效位移 3159/2800', v0.frozen === true && v0.dispFrac[0] === '3159/2800', JSON.stringify(v0));
  await page.screenshot({ path: join(SHOTS, '04-singular-correlated.png') });
  const hashAfter = await canvasChecksum();
  check('奇异后视口保留上一帧网格（画布校验和不变）', hashBefore === hashAfter, `${hashBefore} vs ${hashAfter}`);

  // 奇异期间导出 → 下载内容必须等于上次有效 OBJ
  const [dlFrozen] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#exportObjTop'),
  ]);
  await dlFrozen.saveAs(join(SHOTS, 'acceptance-frozen.obj'));
  const objFrozen = readFileSync(join(SHOTS, 'acceptance-frozen.obj'), 'utf8');
  check('奇异期间导出的是上次有效结果（与奇异前导出逐字相同）', objFrozen === objGood);

  // 恢复第二样本控制量 → 正常继续编辑
  await page.click('#recoverBtn');
  await page.waitForSelector('#alertBar', { state: 'hidden', timeout: 5000 });
  await page.waitForFunction(() => window.__poseProof.getStatus().solveOk === true, null, { timeout: 5000 });
  st = await status();
  check('恢复后求解重新有效', st.solveOk === true, JSON.stringify(st));
  const ctrl19 = await page.$eval('#poseTbody tr[data-i="1"] .pose-ctrl-input[data-k="0"]', (el) => el.value);
  check('恢复后 #19 c0 输入框回到 2', ctrl19 === '2', ctrl19);
  v0 = await vertex(0);
  check('恢复后顶点0 x 位移回到 3159/2800', v0.dispFrac[0] === '3159/2800', JSON.stringify(v0.dispFrac));

  /* ---------- 验收点 5：半径 4→2→4，分数序列与两次导出一致 ---------- */
  await page.evaluate(() => window.__poseProof.setCurrent([-1, 0, 0, 0]));
  const exportAt = async (r, file) => {
    await page.fill('#radiusNum', String(r));
    await page.dispatchEvent('#radiusNum', 'input');
    await page.waitForFunction((want) => {
      const s = window.__poseProof.getStatus();
      return s.radius === want && s.solveOk && window.__poseProof.getVertex(0).dispFrac[0] ===
        (want === 2 ? '9/16' : '3159/2800');
    }, r, { timeout: 8000 });
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), page.click('#exportObjBtn')]);
    await dl.saveAs(join(SHOTS, file));
    return readFileSync(join(SHOTS, file), 'utf8');
  };
  const r4a = await exportAt(4, 'r4-a.obj');
  const r2 = await exportAt(2, 'r2.obj');
  const r4b = await exportAt(4, 'r4-b.obj');
  check('R=2 导出顶点0 行为 v 9/16 0 0', r2.includes('v 9/16 0 0'), r2.split('\n').slice(4, 8).join(' | '));
  check('两次 R=4 导出的分数坐标完全相同', r4a === r4b);
  check('R=4 导出含 3159/2800', r4a.includes('v 3159/2800 0 0'));
  // JSON 导出也含分数位移
  const [dlJson] = await Promise.all([page.waitForEvent('download'), page.click('#exportJsonTop')]);
  await dlJson.saveAs(join(SHOTS, 'export.json'));
  const jExport = JSON.parse(readFileSync(join(SHOTS, 'export.json'), 'utf8'));
  check('分数 JSON 导出 displacements[0][0]=3159/2800', jExport.displacements[0][0] === '3159/2800');

  /* ---------- UI 交互：热力 / 工具开关 / 控制杆拖拽 ---------- */
  await page.click('#toggleHeat');
  await page.waitForSelector('#heatLegend:not([hidden])');
  check('位移热力开关生效（图例出现）', await page.locator('#toggleHeat').getAttribute('aria-pressed') === 'true');
  await page.screenshot({ path: join(SHOTS, '05-heatmap.png') });
  await page.click('#toggleHeat');

  // 控制杆 A 拖拽（真实指针事件）
  const box = await page.locator('#stickTrack0').boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 46, cy - 30, { steps: 6 });
  await page.mouse.up();
  await sleep(120);
  const stickVals = await page.textContent('#stickVals0');
  st = await status();
  check('拖拽控制杆 A 改变 c0/c1', /^\(\d+, \d+\)$/.test(stickVals || '') && (st.cur[0] !== -1 || st.cur[1] !== 0),
    `vals=${stickVals} cur=${JSON.stringify(st.cur)}`);

  // 标定箭头下拉联动
  await page.selectOption('#arrowPoseSelect', '0');
  await sleep(100);
  check('选择标定箭头姿势后无异常', consoleErrors.length === 0 || !consoleErrors.some((e) => e.includes('pageerror')));
  await page.screenshot({ path: join(SHOTS, '06-arrows.png') });

  /* ---------- 文件导入路径（验收夹具） ---------- */
  await page.setInputFiles('#fileInput', join(root, 'test/fixtures/acceptance.json'));
  await page.waitForFunction(() => window.__poseProof.getStatus().source === 'acceptance.json', null, { timeout: 5000 });
  st = await status();
  check('通过文件选择器导入 test/fixtures/acceptance.json', st.nPoses === 2 && st.radius === 4 && st.cur[0] === 1, JSON.stringify(st));
  v0 = await vertex(0);
  check('导入夹具初始中点姿态即得 9/16', v0.dispFrac[0] === '9/16', JSON.stringify(v0.dispFrac));

  /* ---------- 移动端布局 ---------- */
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForFunction(() => !!window.__poseProof && document.getElementById('solveBadgeText').textContent.includes('求解有效'), null, { timeout: 8000 });
  await sleep(300);
  const overflow = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth, iw: window.innerWidth,
    canvasW: document.getElementById('view').getBoundingClientRect().width,
  }));
  check('390px 宽度无横向页面溢出', overflow.sw <= overflow.iw + 1, JSON.stringify(overflow));
  check('移动端画布仍有宽度', overflow.canvasW > 300, JSON.stringify(overflow));
  await page.screenshot({ path: join(SHOTS, '07-mobile.png'), fullPage: true });

  /* ---------- 控制台错误 ---------- */
  const pageErrors = consoleErrors.filter((e) => e.startsWith('pageerror:'));
  check('整个流程无未捕获页面异常', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 500));
  const realConsoleErrors = consoleErrors.filter((e) => !e.includes('favicon'));
  if (realConsoleErrors.length) console.log('  （console error 记录）：', realConsoleErrors.slice(0, 5));
} catch (e) {
  fail++;
  failures.push('E2E 异常：' + e.stack);
  console.log('  ✗ E2E 异常：', e.message);
  await page.screenshot({ path: join(SHOTS, '99-error.png'), fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  server.close();
  console.log(`\nE2E 结果：${pass} 通过，${fail} 失败`);
  if (failures.length) {
    console.log('\n失败项：');
    for (const f of failures) console.log(' -', f);
    process.exitCode = 1;
  }
}
