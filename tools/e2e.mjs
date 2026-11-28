/*
 * tools/e2e.mjs —— 用 Playwright 驱动 dist/index.html 的端到端测试。
 * 运行：node tools/e2e.mjs
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

// 兼容全局安装的 Playwright（本仓库不引入 node_modules）
const PW_PATH = process.env.PLAYWRIGHT_PATH ||
  join(process.env.HOME, '.nvm', 'versions', 'node', 'v22.23.2',
       'lib', 'node_modules', 'playwright', 'index.mjs');
const { chromium } = await import(PW_PATH);

const here = dirname(fileURLToPath(import.meta.url));
const pagePath = 'file://' + join(here, '..', 'dist', 'index.html');

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(pagePath);
let pass = 0;
const check = (name, cond) => { assert.ok(cond, name); pass++; console.log('  ✓', name); };

// ---------- 1. 内置 demo 解码 ----------
await page.click('#load-demo');
await page.waitForSelector('#dec-metrics .metric');
const metrics = await page.$$eval('#dec-metrics .metric .v', (els) => els.map((e) => e.textContent));
check('demo 尺寸 12×4 / K=2', metrics[0].includes('12') && metrics[0].includes('4') && metrics[1] === '2');
check('demo 坏行数为 0', metrics[5] === '0');
const badTable = await page.textContent('#bad-tbody');
check('坏行表显示全部可解释', badTable.includes('全部行均可解释'));

// 行 0 查询
await page.fill('#q-row', '0');
await page.click('#q-go');
const q0 = await page.textContent('#q-result');
check('行0 显示锚行与 cmd00 段 [1,3)', q0.includes('锚行') && q0.includes('[1, 3)'));
await page.fill('#q-row', '1');
await page.click('#q-go');
const q1 = await page.textContent('#q-result');
check('行1 显示平移指令 +1', q1.includes('02') && q1.includes('+1') && q1.includes('[2, 4)'));

// ---------- 2. 画布渲染 ----------
const canvasSize = await page.evaluate(() => ({ w: document.getElementById('canvas').width, h: document.getElementById('canvas').height }));
check('画布已布局', canvasSize.w > 0 && canvasSize.h > 0);

// ---------- 3. 框选并导出 P4 ----------
const box = await page.evaluate(() => {
  const c = document.getElementById('canvas').getBoundingClientRect();
  return { x: c.x, y: c.y, w: c.width, h: c.height };
});
await page.mouse.move(box.x + 5, box.y + 5);
await page.mouse.down();
await page.mouse.move(box.x + Math.min(60, box.w - 10), box.y + Math.min(40, box.h - 10), { steps: 4 });
await page.mouse.up();
const selInfo = await page.textContent('#sel-info');
check('框选产生半开坐标', /x\[\d+,\d+\) y\[\d+,\d+\)/.test(selInfo));
check('导出按钮在全已知裁区可用', await page.isEnabled('#export-p4'));

// 截获下载
const [download] = await Promise.all([
  page.waitForEvent('download'),
  page.click('#export-p4')
]);
const dlPath = await download.path();
const dlBytes = (await import('node:fs')).readFileSync(dlPath);
check('导出的 P4 魔数正确', dlBytes.subarray(0, 2).toString() === 'P4');

// ---------- 4. 编码视图：导入刚导出的 P4 ----------
await page.click('#tab-enc');
await page.setInputFiles('#p4-file', dlPath);
await page.waitForFunction(() => document.getElementById('dl-p4').disabled === false);
const encInfo = await page.textContent('#enc-info');
check('P4 导入成功', encInfo.includes('黑段总数'));
await page.fill('#enc-k', '1');
await page.click('#enc-run');
await page.waitForSelector('#enc-metrics .metric');
const encMetrics = await page.$$eval('#enc-metrics .metric .v', (els) => els.map((e) => e.textContent));
check('K=1 编码完成且回解码坏行 0', encMetrics[3] === '0');
await page.click('#verify-btn');
const verifyMsg = await page.textContent('#enc-msg');
check('自校验往返一致', verifyMsg.includes('自校验通过'));

// ---------- 5. 100 万段压力 ----------
await page.fill('#enc-k', '2');
const t0 = Date.now();
await page.click('#stress-btn');
await page.waitForFunction(() => {
  const m = document.getElementById('enc-msg').textContent;
  return m.includes('100 万黑段编码用时');
});
const stressMs = Date.now() - t0;
const stressMsg = await page.textContent('#enc-msg');
check('压力样本编码在 10 秒内（实测墙钟 ' + stressMs + 'ms）', stressMsg.includes('在 10 秒预算内'));
const stressMetrics = await page.$$eval('#enc-metrics .metric .v', (els) => els.map((e) => e.textContent));
check('压力指标含 1,000,000 段规模信息', stressMetrics.some((v) => v.includes('达标')));
// 压力 FBR 可下载
const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#dl-fbr')]);
check('百万段 FBR1 可下载', (await dl2.path()).length > 0);

// ---------- 6. 坏行级联：注入手工损坏文件 ----------
await page.click('#tab-dec');
const injected = await page.evaluate(async () => {
  const F = globalThis.FBR1;
  const rows = [[[0, 1]], [[2, 3]], [[4, 5]], [[6, 7]]];
  const out = F.encodeFBR(8, 4, 2, rows);
  const d = F.decodeFBR(out);
  const bad = new Uint8Array(out);
  bad[d.rows[1].offset] ^= 0xFF; // 破坏非锚行1
  // 转 File 走文件输入
  const file = new File([bad], 'broken.fbr', { type: 'application/octet-stream' });
  const dt = new DataTransfer();
  dt.items.add(file);
  const input = document.getElementById('fbr-file');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
});
check('损坏文件已注入', injected);
await page.waitForFunction(() => {
  const t = document.getElementById('bad-tbody').textContent;
  return t.includes('坏CRC') || t.includes('级联');
});
const badRowsText = await page.textContent('#bad-tbody');
check('坏行表标出坏CRC行', badRowsText.includes('坏CRC'));
// 行3 应级联未知（K=2，行2是锚行恢复，所以行3其实正常；验证行1坏、行2锚恢复）
await page.fill('#q-row', '2');
await page.click('#q-go');
const q2 = await page.textContent('#q-result');
check('下一锚行（行2）独立恢复可解释', q2.includes('[4, 5)') && !q2.includes('坏行'));

// 锚行损坏的级联
await page.evaluate(() => {
  const F = globalThis.FBR1;
  const rows = [[[0, 1]], [[1, 2]], [[2, 3]], [[3, 4]], [[4, 5]]];
  const out = F.encodeFBR(8, 5, 2, rows);
  const d = F.decodeFBR(out);
  const bad = new Uint8Array(out);
  bad[d.rows[2].offset] ^= 0xFF; // 锚行2坏 => 行3级联
  const file = new File([bad], 'broken-anchor.fbr');
  const dt = new DataTransfer();
  dt.items.add(file);
  const input = document.getElementById('fbr-file');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
});
await page.waitForFunction(() => document.getElementById('bad-tbody').textContent.includes('到下一锚行前不再解释'));
await page.fill('#q-row', '3');
await page.click('#q-go');
const q3 = await page.textContent('#q-result');
check('锚行损坏后行3级联未知且不当白色', q3.includes('整行未知') && q3.includes('到下一锚行前不再解释'));
await page.fill('#q-row', '4');
await page.click('#q-go');
const q4 = await page.textContent('#q-result');
check('再下一锚行（行4）恢复', q4.includes('[4, 5)'));

check('全程无 JS 错误', errors.length === 0);
if (errors.length) console.log(errors);

await browser.close();
console.log(`\nE2E 全部通过：${pass} 项检查`);
