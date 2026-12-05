// tests/e2e-browser.mjs —— 真实浏览器端到端验收（自动起静态服务 + 无头 Chromium）。
// 运行: npm run e2e   （或 HAZE_PORT=8123 node tests/e2e-browser.mjs）
// 覆盖：样例自动载入、导出数值 vs 黄金预言机（1e-7）、默认夜侧阴影像素检视、
//       真实鼠标点选像素、段/节点联动、太阳方向真实控件编辑、导出下载文件核对、
//       文件导入、非法尺寸拦截、160×96 满规模导入与空射线全零、浏览器无报错、截图。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.HAZE_PORT || 8137);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOT_DIR = process.env.HAZE_SHOT_DIR || '/tmp/haze-shots';
fs.mkdirSync(SHOT_DIR, { recursive: true });

let failures = 0;
let checks = 0;
function ok(cond, msg) {
  checks++;
  if (!cond) { failures++; console.error('  ✗ FAIL:', msg); }
  else console.log('  ✓', msg);
}
const approx = (a, b, eps = 1e-7) => Math.abs(a - b) <= eps;

async function loadChromium() {
  try {
    const pw = await import('playwright');
    return pw.chromium;
  } catch {
    const require = createRequire(import.meta.url);
    try {
      return require('playwright').chromium;
    } catch {
      // 兜底：本机 nvm 全局 node_modules（无需在仓库内安装依赖）
      const nvmRoot = path.join(process.env.HOME || '/home/wendy', '.nvm', 'versions', 'node');
      if (fs.existsSync(nvmRoot)) {
        for (const ver of fs.readdirSync(nvmRoot).sort().reverse()) {
          const globalPw = path.join(nvmRoot, ver, 'lib', 'node_modules', 'playwright');
          if (fs.existsSync(path.join(globalPw, 'package.json'))) {
            return require(globalPw).chromium;
          }
        }
      }
      throw new Error('未找到 playwright（可 npm i -D playwright 或设置 PLAYWRIGHT_CHROME）');
    }
  }
}

function startServer() {
  const srv = spawn('python3', ['-I', '-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  return srv;
}

async function waitForServer(timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(BASE + '/index.html');
      if (r.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('静态服务启动超时');
}

async function launchBrowser(chromium) {
  const candidates = [];
  if (process.env.PLAYWRIGHT_CHROME) candidates.push(process.env.PLAYWRIGHT_CHROME);
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(cache)) {
    for (const d of fs.readdirSync(cache).filter((x) => x.startsWith('chromium-'))) {
      const p = path.join(cache, d, 'chrome-linux64', 'chrome');
      if (fs.existsSync(p)) candidates.push(p);
    }
  }
  try {
    return await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  } catch (e) {
    console.log('默认 launch 失败，尝试显式 executablePath：', e.message.split('\n')[0]);
  }
  for (const exe of candidates) {
    try {
      return await chromium.launch({ headless: true, executablePath: exe, args: ['--no-sandbox'] });
    } catch { /* 下一个 */ }
  }
  throw new Error('无法启动 Chromium（可设置 PLAYWRIGHT_CHROME）');
}

const server = startServer();
let browser;
try {
  await waitForServer();
  const chromium = await loadChromium();
  browser = await launchBrowser(chromium);
  const expected = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'expected-sample.json'), 'utf8'));

  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });

  await page.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__hazeApp && window.__hazeApp.result, { timeout: 15000 });
  await page.evaluate(() => window.__hazeApp.whenIdle());
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOT_DIR, '01-initial-pixel3.png'), fullPage: true });

  // 1) 自动载入样例，导出数值 vs 黄金预言机
  const exported = JSON.parse(await page.evaluate(() => window.__hazeApp.exportJSON));
  ok(exported.width === 3 && exported.height === 2, '导出结构 width/height=3/2');
  ok(Array.isArray(exported.rgb) && exported.rgb.length === 6 && exported.rgb.every((p) => p.length === 3),
    '导出 6 个逐行 rgb 三元组');
  let maxD = 0;
  for (let i = 0; i < 6; i++) for (let c = 0; c < 3; c++)
    maxD = Math.max(maxD, Math.abs(exported.rgb[i][c] - expected.rgb[i][c]));
  ok(maxD < 1e-7, `页面导出 vs 独立预言机最大误差 ${maxD.toExponential(2)} < 1e-7`);

  // 2) 默认选中夜侧阴影像素 #3，分段/节点明细正确
  const sel0 = await page.evaluate(() => window.__hazeApp.state.selected);
  ok(sel0 === 3, `样例默认选中含阴影的像素 #3（实际 #${sel0}）`);
  const trace3 = await page.evaluate(() => window.__hazeApp.trace);
  const shadowSegs = trace3.segments.filter((s) => s.kind === 'shadow');
  ok(shadowSegs.length === 1 && approx(shadowSegs[0].t0, 3) && approx(shadowSegs[0].t1, 5),
    '检视数据含唯一阴影段 t∈[3,5]');
  const segItemCount = await page.locator('.seg-item').count();
  ok(segItemCount === trace3.segments.length, `分段列表渲染 ${trace3.segments.length} 段（DOM ${segItemCount}）`);
  const nodeCards = await page.locator('.node-card').count();
  ok(nodeCards === 4, `默认选中首个亮段展示 4 个高斯采样点卡片（实际 ${nodeCards}）`);
  const nodeText = await page.locator('#node-list').innerText();
  ok(/τ视/.test(nodeText) && /τ日/.test(nodeText) && /L0/.test(nodeText) && /L1/.test(nodeText),
    '节点卡片展示两程光学厚度与 L0/L1 分层分解');
  const attrText = await page.locator('#attribution').innerText();
  ok(/阴影段/.test(attrText) && /跳过散射|贡献为 0|贡献 0/.test(attrText), '亮边归因卡明确说明阴影段不计散射');

  // 3) 真实鼠标点击像素画布左上单元格 → #0
  const box = await page.locator('#pixel-canvas').boundingBox();
  await page.mouse.click(box.x + box.width * (0.5 / 3), box.y + box.height * (0.5 / 2));
  await page.waitForTimeout(180);
  const selAfterClick = await page.evaluate(() => window.__hazeApp.state.selected);
  ok(selAfterClick === 0, `点击画布左上单元格选中 #0（实际 #${selAfterClick}）`);
  const title = await page.locator('#inspect-title').innerText();
  ok(title.includes('#0'), '检视标题切换为 #0：' + title);
  await page.screenshot({ path: path.join(SHOT_DIR, '02-pixel0.png') });

  // 4) 分段卡片 → 节点卡片联动
  await page.locator('.seg-item.lit').first().click();
  await page.waitForTimeout(120);
  const activeSeg = await page.locator('.seg-item.active').getAttribute('data-seg');
  ok(activeSeg !== null, '点击分段卡片后该段高亮（data-seg=' + activeSeg + '）');
  await page.locator('.node-card').first().click();
  await page.waitForTimeout(120);
  ok(await page.locator('.node-card.active').count() === 1, '点击采样点卡片后唯一高亮');

  // 5) 真实太阳控件：点 −Z 夜侧预设 → 重算且导出变化；Z 输入框同步
  const before = await page.evaluate(() => window.__hazeApp.exportJSON);
  await page.locator('#sun-presets button[data-sun="0,0,-1"]').click();
  await page.evaluate(() => window.__hazeApp.whenIdle());
  await page.waitForTimeout(250);
  const afterNight = JSON.parse(await page.evaluate(() => window.__hazeApp.exportJSON));
  let changed = false;
  for (let i = 0; i < 6; i++) for (let c = 0; c < 3; c++)
    if (Math.abs(afterNight.rgb[i][c] - JSON.parse(before).rgb[i][c]) > 1e-6) changed = true;
  ok(changed, '太阳切到 −Z 后整图与导出发生变化');
  const sunZVal = await page.inputValue('#sun-z');
  ok(Number(sunZVal) === -1, `太阳 Z 数值框同步为 -1（实际 ${sunZVal}）`);
  await page.screenshot({ path: path.join(SHOT_DIR, '03-sun-minus-z.png'), fullPage: true });

  // 滑块仰角拖到 0 → 太阳位于 XY 平面且单位化
  await page.locator('#sun-el').fill('0');
  await page.locator('#sun-el').dispatchEvent('input');
  await page.evaluate(() => window.__hazeApp.whenIdle());
  await page.waitForTimeout(150);
  const sunState = await page.evaluate(() => window.__hazeApp.state.sun);
  ok(approx(Math.hypot(sunState[0], sunState[1]), 1, 1e-6) && approx(sunState[2], 0, 1e-6),
    '仰角 0° 时太阳在 XY 平面且归一化');

  // 恢复样例太阳
  await page.locator('#sun-presets button[data-sun="0,0,1"]').click();
  await page.evaluate(() => window.__hazeApp.whenIdle());
  await page.waitForTimeout(200);

  // 6) 导出按钮真实下载，文件数值与黄金一致
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.getByRole('button', { name: '导出线性 RGB' }).click(),
  ]);
  const dlPath = path.join(os.tmpdir(), `haze-export-e2e-${Date.now()}.json`);
  await download.saveAs(dlPath);
  const dlJson = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  let dlMax = 0;
  for (let i = 0; i < 6; i++) for (let c = 0; c < 3; c++)
    dlMax = Math.max(dlMax, Math.abs(dlJson.rgb[i][c] - expected.rgb[i][c]));
  ok(dlJson.width === 3 && dlJson.height === 2 && dlJson.rgb.length === 6 && dlMax < 1e-7,
    `下载文件 {width,height,rgb} 且数值误差 ${dlMax.toExponential(2)} < 1e-7`);

  // 7) 真实文件选择框导入包内样例
  await page.setInputFiles('#file-input', path.join(ROOT, 'samples', 'shell-scatter.json'));
  await page.evaluate(() => window.__hazeApp.whenIdle());
  await page.waitForTimeout(250);
  const srcInfo = await page.locator('#source-info').innerText();
  ok(srcInfo.includes('shell-scatter.json') && srcInfo.includes('3×2'), '导入后素材信息显示文件名与 3×2：' + srcInfo.split('\n')[0]);
  const reExport = JSON.parse(await page.evaluate(() => window.__hazeApp.exportJSON));
  let reMax = 0;
  for (let i = 0; i < 6; i++) for (let c = 0; c < 3; c++)
    reMax = Math.max(reMax, Math.abs(reExport.rgb[i][c] - expected.rgb[i][c]));
  ok(reMax < 1e-7, `文件导入重算与黄金一致（最大差 ${reMax.toExponential(2)}）`);

  // 8) 非法尺寸拦截（161 宽）
  const bad = {
    width: 161, height: 1, radii: [1, 2], layers: [[0.1, 0.1, 0.1, 0.1]],
    sun: [0, 0, 1], rays: Array.from({ length: 161 }, () => [[0, 0, 5], [1, 0, 0]]),
  };
  const badPath = path.join(os.tmpdir(), 'haze-bad-e2e.json');
  fs.writeFileSync(badPath, JSON.stringify(bad));
  await page.setInputFiles('#file-input', badPath);
  await page.waitForTimeout(350);
  const toastText = await page.locator('#toast').innerText();
  ok(/校验失败|width/.test(toastText), '超 160 宽文件被校验拦截并提示：' + toastText.slice(0, 70));

  // 9) 满规模 160×96：6 条预置射线 + 15354 条背景空射线
  const emptyRay = [[0, 0, 60], [0, 0, 1]];
  const big = {
    width: 160, height: 96,
    gaussNodes: expected.gaussNodes || undefined,
    radii: [1, 2, 3],
    layers: [[0.4, 0.2, 0.1, 0.05], [0.1, 0.03, 0.06, 0.08]],
    sun: [0, 0, 1],
    rays: [...JSON.parse(fs.readFileSync(path.join(ROOT, 'samples', 'shell-scatter.json'), 'utf8')).rays,
      ...Array.from({ length: 160 * 96 - 6 }, () => emptyRay)],
  };
  const bigPath = path.join(os.tmpdir(), 'haze-big-e2e.json');
  fs.writeFileSync(bigPath, JSON.stringify(big));
  const tBig = Date.now();
  await page.setInputFiles('#file-input', bigPath);
  await page.evaluate(() => window.__hazeApp.whenIdle(30000));
  await page.waitForTimeout(300);
  const bigInfo = await page.evaluate(() => ({
    n: window.__hazeApp.result.rgb.length,
    first6: window.__hazeApp.result.rgb.slice(0, 6),
    restZero: window.__hazeApp.result.rgb.slice(6).every((p) => p.every((x) => x === 0)),
    ms: window.__hazeApp.result.ms,
  }));
  const bigWall = Date.now() - tBig;
  ok(bigInfo.n === 15360, `160×96 导入后导出像素总数 15360（实际 ${bigInfo.n}）`);
  let bigD = 0;
  bigInfo.first6.forEach((p, i) => p.forEach((v, c) => { bigD = Math.max(bigD, Math.abs(v - expected.rgb[i][c])); }));
  ok(bigD < 1e-7, `满规模前 6 条预置射线数值不变（最大差 ${bigD.toExponential(2)}）`);
  ok(bigInfo.restZero, '15354 条背景空射线输出全零');
  console.log(`    满规模页面计算 ${bigInfo.ms.toFixed(0)}ms（含导入/调度墙钟 ${bigWall}ms）`);
  await page.screenshot({ path: path.join(SHOT_DIR, '04-full-160x96.png'), fullPage: true });

  // 移动端宽度截图（响应式）
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOT_DIR, '05-mobile.png'), fullPage: true });

  ok(errors.length === 0, '浏览器无 pageerror / console.error' + (errors.length ? '：\n  ' + errors.join('\n  ') : ''));
  await browser.close();
} finally {
  server.kill();
}

console.log(`\ne2e-browser: ${checks} checks, ${failures} failures（截图目录 ${SHOT_DIR}）`);
process.exit(failures ? 1 : 0);
