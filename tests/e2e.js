'use strict';
/* 无头浏览器端到端：node tests/e2e.js
 * 真实加载 index.html（file://），验证导入、锁格编辑、重解、无解提示与导出。 */
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(
  require('os').homedir(),
  '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));

const FILE_URL = 'file://' + path.join(__dirname, '..', 'index.html');
const OUT_DIR = '/tmp/ortho-e2e';
let pass = 0, fail = 0;
function check(cond, msg, extra) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 500) : '')); }
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(String(e)));

  await page.goto(FILE_URL);
  await page.waitForTimeout(300);

  console.log('== 启动与样例 ==');
  check(await page.locator('#grid').isVisible(), '画布可见');
  let status = await page.locator('#statusText').innerText();
  check(status.includes('可行'), '样例求解可行：' + status);
  check(await page.locator('#inputH').inputValue() === '3', 'H = row_sums 长度 3');
  check(await page.locator('#inputW').inputValue() === '4', 'W = column_sums 长度 4');
  check(await page.locator('#countLockBlack').innerText() === '1', '锁黑计数 1');
  check(await page.locator('#countLockWhite').innerText() === '2', '锁白计数 2');
  const resultText = await page.locator('#resultBody').innerText();
  check(resultText.includes('两者皆可 9'), '分类统计：两者皆可 9');
  check(resultText.includes('必黑 1'), '分类统计：必黑 1');
  check(resultText.includes('必白 2'), '分类统计：必白 2');
  check(resultText.includes('0110'), '首解预览包含 0110');
  await page.locator('#grid').screenshot({ path: path.join(OUT_DIR, '01-sample.png') });

  console.log('== 逐格加锁：点格子循环 ==');
  // 画布坐标换算
  const box = await page.locator('#grid').boundingBox();
  const geo = await page.evaluate(() => {
    const c = document.getElementById('grid');
    return { w: c.width, h: c.height };
  });
  // 通过页面内部状态拿到 gutter/zoom 更稳妥
  const layout = await page.evaluate(() => {
    const z = Number(document.getElementById('zoom').value);
    const canvas = document.getElementById('grid');
    const cssW = parseFloat(canvas.style.width);
    const W = Number(document.getElementById('inputW').value);
    const gut = cssW - W * z - 4;
    return { z, gut, W, H: Number(document.getElementById('inputH').value) };
  });
  async function clickCell(x, y, opts) {
    const px = box.x + layout.gut + x * layout.z + layout.z / 2;
    const py = box.y + layout.gut + y * layout.z + layout.z / 2;
    await page.mouse.move(px, py);
    await page.mouse.down(opts);
    await page.mouse.up(opts);
    await page.waitForTimeout(160);
  }
  // 样例中 (0,2) 已是锁白；(2,2) 为锁白；选 (1,1)（未锁）点一次 → 锁黑
  await clickCell(1, 1);
  check(await page.locator('#countLockBlack').innerText() === '2', '点击未锁格 → 锁黑 +1');
  const detail = await page.locator('#detailBody').innerText();
  check(detail.includes('人工锁黑'), '详情显示人工锁黑');
  check(detail.includes('首解取值') || detail.includes('当前无解'), '详情给出结果状态');
  // 再点一次 → 锁白
  await clickCell(1, 1);
  check(await page.locator('#countLockBlack').innerText() === '1' && await page.locator('#countLockWhite').innerText() === '3',
    '再点 → 锁白（锁黑 -1、锁白 +1）');
  // 第三次 → 解锁
  await clickCell(1, 1);
  check(await page.locator('#countLockBlack').innerText() === '1' && await page.locator('#countLockWhite').innerText() === '2',
    '第三次 → 解锁复原');
  await page.locator('#grid').screenshot({ path: path.join(OUT_DIR, '02-lock-edit.png') });

  console.log('== 改行列和：越界锁黑 → 直接超限 ==');
  // 把第 0 行的和从 2 改成 0，但该行有锁黑 (1,0) → 直接超限
  const row0 = page.locator('#rowSumList input').nth(0);
  await row0.fill('0');
  await row0.dispatchEvent('change');
  await page.waitForTimeout(220);
  status = await page.locator('#statusText').innerText();
  check(status.includes('无解'), '改行和 → 无解：' + status);
  const bad = await page.locator('#resultBody').innerText();
  check(bad.includes('第 0 行') && bad.includes('锁黑'), '指出第 0 行锁黑超过行和');
  check(await page.locator('#btnExportJson').isDisabled(), '无解时导出 JSON 禁用');
  check(await page.locator('#btnExportP4').isDisabled(), '无解时导出 P4 禁用');
  await page.locator('#grid').screenshot({ path: path.join(OUT_DIR, '03-direct-infeasible.png') });

  // 把第 0 行和改回 2（同时解锁该行的锁黑以免锁黑超过 0 的历史状态残留），
  // 行列需求恢复一致后应重新可行
  await clickCell(1, 0); // 锁黑 → 锁白
  await page.waitForTimeout(120);
  const row0b = page.locator('#rowSumList input').nth(0);
  await row0b.fill('2');
  await row0b.dispatchEvent('change');
  await page.waitForTimeout(260);
  status = await page.locator('#statusText').innerText();
  check(status.includes('可行'), '撤销超限并恢复行和后重新可行：' + status);
  check(!(await page.locator('#btnExportJson').isDisabled()), '恢复可行后导出可用');

  console.log('== 关闭自动求解：改输入后禁止导出旧解 ==');
  await page.locator('#autoSolve').uncheck();
  // 仍保持可行的改动：把第 1 行和 1 → 2、第 2 行和 2 → 1（总和仍为 5）
  const row1 = page.locator('#rowSumList input').nth(1);
  await row1.fill('2');
  await row1.dispatchEvent('change');
  const row2 = page.locator('#rowSumList input').nth(2);
  await row2.fill('1');
  await row2.dispatchEvent('change');
  await page.waitForTimeout(220);
  status = await page.locator('#statusText').innerText();
  check(status.includes('等待求解'), '关闭自动求解后改输入 → 等待求解');
  check(await page.locator('#btnExportJson').isDisabled(), '未重解时导出禁用');
  const hint = await page.locator('#exportHint').innerText();
  check(hint.includes('不能导出旧的解'), '导出提示说明不得导出旧解');
  await page.locator('#btnSolve').click();
  await page.waitForTimeout(260);
  check((await page.locator('#statusText').innerText()).includes('可行'), '点重新求解后用新输入求解');
  check(!(await page.locator('#btnExportJson').isDisabled()), '点重新求解后恢复导出');
  await page.locator('#autoSolve').check();
  // 还原为样例
  await page.locator('#btnReset').click();
  await page.waitForTimeout(260);
  check((await page.locator('#statusText').innerText()).includes('可行'), '还原样例后可行');

  console.log('== 容量反证场景（导入 4×4）==');
  const witnessInput = {
    row_sums: [1, 1, 1, 1],
    column_sums: [1, 1, 1, 1],
    locked_black: [],
    locked_white: [],
  };
  for (let y = 0; y < 3; y++) for (let x = 2; x < 4; x++) witnessInput.locked_white.push([x, y]);
  const witPath = path.join(OUT_DIR, 'witness.json');
  fs.writeFileSync(witPath, JSON.stringify(witnessInput));
  await page.locator('#fileInput').setInputFiles(witPath);
  await page.waitForTimeout(320);
  status = await page.locator('#statusText').innerText();
  check(status.includes('消去锁格后仍不可行'), '导入后判定为第二阶段无解：' + status);
  const wtext = await page.locator('#resultBody').innerText();
  check(wtext.includes('3 > 2 + 0'), '核对式 3 > 2 + 0 可见');
  check(wtext.includes('行集 R'), '给出行集');
  check(wtext.includes('列集 C'), '给出列集');
  check(wtext.includes('0, 1, 2'), '行集为 0,1,2');
  check(await page.locator('#btnExportJson').isDisabled(), '第二阶段无解同样禁止导出');
  await page.locator('#grid').screenshot({ path: path.join(OUT_DIR, '04-residual-witness.png') });

  console.log('== 恢复可行后导出同版 ==');
  const goodInput = {
    row_sums: [2, 1, 2], column_sums: [1, 2, 1, 1],
    locked_black: [[1, 0]], locked_white: [[0, 2], [3, 0]],
  };
  const goodPath = path.join(OUT_DIR, 'good.json');
  fs.writeFileSync(goodPath, JSON.stringify(goodInput));
  await page.locator('#fileInput').setInputFiles(goodPath);
  await page.waitForTimeout(320);
  check(!(await page.locator('#btnExportJson').isDisabled()), '可行后导出可用');
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#btnExportJson').click();
  const download = await downloadPromise;
  const dlPath = path.join(OUT_DIR, 'state.json');
  await download.saveAs(dlPath);
  const state = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  check(state.format === 'orthogonal-density-state', '导出含格式标记');
  check(JSON.stringify(state.solution_p4) === JSON.stringify(['0110', '1000', '0101']), '导出 P4 与页面一致');
  check(state.solution_p4_flat === '011010000101', '展平 P4 一致');
  check(state.locked_black.length === 1 && state.locked_white.length === 2, '导出锁格数量');
  check(typeof state.checksum === 'string' && state.checksum.length === 8, '导出含校验和');
  check(state.class_rows.join('|') === 'ebew|eeee|weee', '导出分类行');
  // 独立校验：P4 满足行列和与锁格
  const H = state.size.rows, W = state.size.columns;
  let okSums = true;
  for (let y = 0; y < H; y++) {
    let s = 0;
    for (let x = 0; x < W; x++) s += Number(state.solution_p4[y][x]);
    if (s !== state.row_sums[y]) okSums = false;
  }
  for (let x = 0; x < W; x++) {
    let s = 0;
    for (let y = 0; y < H; y++) s += Number(state.solution_p4[y][x]);
    if (s !== state.column_sums[x]) okSums = false;
  }
  check(okSums, '导出 P4 的行列投影等于当前计数');

  console.log('== 导出 P4 文本 ==');
  const dl2Promise = page.waitForEvent('download');
  await page.locator('#btnExportP4').click();
  const dl2 = await dl2Promise;
  const p4Path = path.join(OUT_DIR, 'p4.txt');
  await dl2.saveAs(p4Path);
  const p4Text = fs.readFileSync(p4Path, 'utf8');
  check(p4Text.includes('0110') && p4Text.includes('0101'), 'P4 文本包含解');

  console.log('== 满尺寸 160×160 稠密 ==');
  const dense = {
    row_sums: new Array(160).fill(80),
    column_sums: new Array(160).fill(80),
    locked_black: [], locked_white: [],
  };
  const densePath = path.join(OUT_DIR, 'dense.json');
  fs.writeFileSync(densePath, JSON.stringify(dense));
  const t0 = Date.now();
  await page.locator('#fileInput').setInputFiles(densePath);
  await page.waitForFunction(() => {
    const s = document.getElementById('statusText').textContent || '';
    return s.includes('可行') || s.includes('无解');
  }, null, { timeout: 30000 });
  const wall = Date.now() - t0;
  status = await page.locator('#statusText').innerText();
  check(status.includes('可行'), '160×160 稠密可行');
  check(wall < 12000, `从提交到分类+首解 ${wall}ms < 12000ms`);
  const denseText = await page.locator('#resultBody').innerText();
  check(denseText.includes('两者皆可 25600'), '全部 25600 格两者皆可');
  await page.locator('#grid').screenshot({ path: path.join(OUT_DIR, '05-dense-160.png') });

  console.log('== 无控制台错误 ==');
  check(errors.length === 0, '无 console/page 错误', errors.slice(0, 4));

  await browser.close();
  console.log(`\n${pass + fail} checks: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
