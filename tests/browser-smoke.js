/* 浏览器端冒烟测试（Playwright）：真实加载页面，验证交互与零误剔 */
'use strict';
const path = require('path');
const { chromium } = require('playwright');

const URL = process.env.TEST_URL || 'http://127.0.0.1:49217/index.html';
const ROOT = path.join(__dirname, '..');

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let fail = 0;
  const check = async (cond, msg) => {
    const ok = typeof cond === 'function' ? await cond() : cond;
    if (ok) console.log('  ✓', msg); else { fail++; console.log('  ✗', msg); }
  };

  await page.goto(URL, { waitUntil: 'networkidle' });
  await sleep(800);

  // 自动载入样例后零误剔
  await check(() => page.textContent('#verdict').then((t) => t.includes('零误剔')), '自动载入 icosphere 且零误剔');
  await check(() => page.textContent('#stFalseCulls').then((t) => t.trim() === '0'), '误剔计数为 0');
  const clusterN = await page.textContent('#clusterCount');
  console.log('    簇/MSHL:', clusterN.trim());

  // 切换实例与相机
  await page.selectOption('#selInstance', { index: 1 });
  await sleep(200);
  await check(() => page.textContent('#stFalseCulls').then((t) => t.trim() === '0'), '镜像拉伸实例零误剔');
  const matrixText = await page.textContent('#matrixDetail');
  await check(matrixText.includes('镜像'), '镜像实例矩阵标注 det<0');

  // 参数重算
  await page.fill('#inMaxVerts', '24');
  await page.dispatchEvent('#inMaxVerts', 'input');
  await page.fill('#inMaxPrims', '32');
  await page.dispatchEvent('#inMaxPrims', 'input');
  await page.click('#btnApply');
  await sleep(400);
  await check(() => page.textContent('#verdict').then((t) => t.includes('零误剔')), '改参数重算后零误剔');
  await check(() => page.textContent('#valMaxVerts').then((t) => t.trim() === '24'), '参数 UI 同步为 24');

  // 撤销/重做
  await page.click('#btnUndo');
  await sleep(200);
  await check(() => page.textContent('#valMaxVerts').then((t) => t.trim() === '32'), '撤销恢复 maxVerts=32');
  await page.click('#btnRedo');
  await sleep(200);
  await check(() => page.textContent('#valMaxVerts').then((t) => t.trim() === '24'), '重做回到 maxVerts=24');

  // 切换第二个样例
  await page.click('#sampleBtns button:nth-child(2)');
  await sleep(500);
  await check(() => page.textContent('#meshName').then((t) => t.includes('housing')), '载入 housing 样例');
  await check(() => page.textContent('#stFalseCulls').then((t) => t.trim() === '0'), 'housing 零误剔');

  // 4 万面压力
  await page.selectOption('#stressSize', '40000');
  await page.click('#btnStress');
  await page.waitForFunction(() => document.querySelector('#meshName').textContent.startsWith('stress_'), { timeout: 8000 });
  await sleep(400);
  const meshCounts = await page.textContent('#meshCounts');
  console.log('    压力网格:', meshCounts.trim());
  const totalMs = await page.textContent('#tmTotal');
  console.log('    40k 全流程:', totalMs.trim());
  await check(() => page.textContent('#stFalseCulls').then((t) => t.trim() === '0'), '4 万面零误剔');
  await check(() => page.textContent('#degenerateCount').then((t) => t.trim() === '1'), '注入退化面被记录');
  const triCount = parseInt(meshCounts.split('/')[1].trim(), 10);
  await check(triCount >= 38000 && triCount <= 40000, `三角形数 ${triCount} 落在 4 万量级`);
  const ms = parseFloat(totalMs);
  await check(ms <= 2500, `4 万面 ${ms.toFixed(0)}ms ≤ 2500ms`);

  // MSHL 导出 + 往返：拦截下载内容再用文件输入导入
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btnExport'),
  ]);
  const dlPath = path.join(ROOT, 'tmp-roundtrip.mshl');
  await download.saveAs(dlPath);
  const fs = require('fs');
  const goodBytes = fs.readFileSync(dlPath);
  await check(goodBytes.length > 28, 'MSHL 导出文件非空');

  await page.setInputFiles('#fileMshl', dlPath);
  await page.waitForFunction(
    () => document.querySelector('#toastHost').textContent.includes('往返一致'),
    { timeout: 5000 });
  await check(() => page.textContent('#toastHost').then((t) => t.includes('往返一致')), 'MSHL 导入往返一致提示');

  // 坏 CRC：翻转一个载荷字节
  const bad = Buffer.from(goodBytes);
  bad[60] ^= 0xff;
  const badPath = path.join(ROOT, 'tmp-badcrc.mshl');
  fs.writeFileSync(badPath, bad);
  await page.setInputFiles('#fileMshl', badPath);
  await page.waitForFunction(
    () => document.querySelector('#toastHost').textContent.includes('CRC-32 不匹配'),
    { timeout: 5000 });
  await check(() => page.textContent('#toastHost').then((t) => t.includes('CRC-32 不匹配')), '坏 CRC 报错且带位置');
  // 坏文件后状态保留：仍显示零误剔
  await check(() => page.textContent('#stFalseCulls').then((t) => t.trim() === '0'), '坏文件后原状态保留');

  // 视口切换与可视化开关
  await page.selectOption('#selViewMode', 'orthographic');
  await sleep(200);
  await page.check('#tgSpheres');
  await page.uncheck('#tgCones');
  await sleep(200);
  await check(true, '可视化开关与正交观察相机可切换（无异常）');

  // 簇巡检
  await page.click('#btnNextCl');
  await sleep(150);
  const detail = await page.textContent('#clusterDetail');
  await check(detail.includes('snorm8') && detail.includes('包围球'), '簇巡检显示量化与包围球细节');

  // 预期错误过滤：坏 CRC 用 console.error 记录是设计行为，不算页面缺陷
  const unexpected = errors.filter((e) => !e.includes('CRC-32 不匹配') && !e.startsWith('MSHL 导入失败'));
  await check(unexpected.length === 0, `浏览器控制台无意外错误（实际 ${unexpected.length}）`);
  if (unexpected.length) console.log('   意外错误:', unexpected.slice(0, 5));

  fs.rmSync(dlPath, { force: true });
  fs.rmSync(badPath, { force: true });
  await browser.close();
  console.log(`\n${fail === 0 ? '浏览器冒烟测试全部通过 ✅' : fail + ' 项失败 ❌'}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
