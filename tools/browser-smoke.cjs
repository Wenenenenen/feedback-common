#!/usr/bin/env node
/* 浏览器端冒烟测试（需全局 playwright + 已安装 chromium）：
 * NODE_PATH=$(npm root -g) node tools/browser-smoke.cjs
 * 覆盖：HTTP 加载样例、画布点选命中、演示数据求解、逐组锁冲突/解锁、
 *       无解禁用导出、真实下载 JSON 并复核、文件导入、file:// 内置兜底、截图。 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const C = require('../legalizer-core.js');

const ROOT = path.join(__dirname, '..');
const SHOT = '/tmp/cl-shots';
fs.mkdirSync(SHOT, { recursive: true });
const BASE = process.env.CL_BASE || 'http://127.0.0.1:8123';

let failures = 0;
function check(cond, msg) {
  console.log((cond ? '  ✓ ' : '  ✗ FAIL: ') + msg);
  if (!cond) failures++;
}

(async () => {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb']
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, deviceScaleFactor: 1 });
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', e => pageErrors.push(String(e)));

  console.log('\n[A] HTTP 启动并自动加载仓库样例');
  await page.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('cnt-all').textContent === '12', null, { timeout: 10000 });
  const meta = await page.textContent('#file-meta');
  check(/samples\/chroma-legal\.json/.test(meta), '自动 fetch 仓库样例并显示来源：' + meta.replace(/\s+/g, ' ').slice(0, 80));
  check(await page.isEnabled('#btn-export'), '样例全合法 → 导出按钮可用');
  check(await page.textContent('#cnt-changed') === '0', '样例改动组数=0');
  check(await page.textContent('#cnt-unsolved') === '0', '样例无解组数=0');
  check(await page.locator('#error-banner').isHidden(), '成功载入后错误横幅保持隐藏（hidden 生效）');

  // 画布像素：修前/修后应一致且非空
  const cmp = await page.evaluate(() => {
    const a = document.getElementById('canvas-before');
    const b = document.getElementById('canvas-after');
    const da = a.getContext('2d').getImageData(0, 0, a.width, a.height).data;
    const db = b.getContext('2d').getImageData(0, 0, b.width, b.height).data;
    let diff = 0, alphaOk = true, nonZero = 0;
    for (let i = 0; i < da.length; i += 4) {
      if (da[i + 3] !== 255) alphaOk = false;
      if (da[i] || da[i + 1] || da[i + 2]) nonZero++;
      if (da[i] !== db[i] || da[i + 1] !== db[i + 1] || da[i + 2] !== db[i + 2]) diff++;
    }
    return { w: a.width, h: a.height, diff, alphaOk, nonZero };
  });
  check(cmp.w === 7 && cmp.h === 5, '画布内部分辨率 7×5');
  check(cmp.alphaOk && cmp.nonZero > 0, '画布有不透明像素');
  check(cmp.diff === 0, '样例修前=修后像素（' + cmp.diff + ' 个通道差异）');

  console.log('\n[B] 真实点击叠加层命中奇数边单像素组 (3,2)');
  const over = page.locator('#over-after');
  const box = await over.boundingBox();
  // 图像坐标 (6,4) 位于组 (cx=3,cy=2)，取像素中心分数
  await page.mouse.click(box.x + box.width * (6.5 / 7), box.y + box.height * (4.5 / 5));
  await page.waitForFunction(() => document.getElementById('insp-coord').textContent === '(3, 2)', null, { timeout: 5000 });
  check(await page.textContent('#insp-coord') === '(3, 2)', '点选后检查组坐标 (3,2)');
  const rows32 = await page.locator('#pixel-list .px-card').count();
  check(rows32 === 1, '组 (3,2) 奇数边仅 1 个像素卡片（实际 ' + rows32 + '）');
  check(await page.locator('#insp-badges .tag.edge').count() === 1, '显示奇数边徽标');
  check(await page.locator('#pixel-list .px-conv.after .chv-bad').count() === 0, '样例 (3,2) 修后通道无越界红标');
  await page.screenshot({ path: path.join(SHOT, '01-sample-group32.png') });

  console.log('\n[C] 载入越界演示并核对求解统计');
  await page.click('#btn-demo');
  await page.waitForFunction(() => document.getElementById('cnt-all').textContent === '15', null, { timeout: 10000 });
  await page.waitForTimeout(300);
  check(/越界演示/.test(await page.textContent('#file-meta')), '演示文档已载入');
  check(await page.textContent('#cnt-changed') === '13', '演示 13 组被修正（实际 ' + await page.textContent('#cnt-changed') + '）');
  check(await page.textContent('#cnt-unsolved') === '0', '无锁时演示全部有解');
  check(await page.isEnabled('#btn-export'), '演示无无解组 → 导出可用');
  // 跳转 (0,0)：原码 (250,250) 强对比组
  await page.fill('#jump-x', '0'); await page.fill('#jump-y', '0');
  await page.click('#btn-jump');
  await page.waitForFunction(() => document.getElementById('insp-coord').textContent === '(0, 0)', null, { timeout: 5000 });
  check((await page.locator('#pixel-list .px-card').count()) === 4, '组 (0,0) 有 4 张像素卡片');
  const beforeBad = await page.locator('#pixel-list .px-conv.before .chv-bad').count();
  check(beforeBad > 0, '修前卡片中存在红色越界通道（' + beforeBad + ' 处）');
  const afterBad = await page.locator('#pixel-list .px-conv.after .chv-bad').count();
  check(afterBad === 0, '修后卡片全部通道合法（0 处红标，实际 ' + afterBad + '）');
  check(/合法码对/.test(await page.textContent('#group-status')), '修后状态显示合法码对：' + (await page.textContent('#group-status')).slice(0, 60));
  await page.screenshot({ path: path.join(SHOT, '02-demo-inspector.png'), fullPage: false });

  console.log('\n[D] 逐组锁 U+V → 无解 → 禁止导出 → 逐级解锁恢复');
  await page.click('#lock-u-btn');
  await page.waitForTimeout(120);
  await page.click('#lock-v-btn');
  await page.waitForFunction(() => !document.getElementById('unsolved-panel').hidden, null, { timeout: 5000 });
  check(await page.textContent('#unsolved-count') === '1', '双锁后无解组数=1（实际 ' + await page.textContent('#unsolved-count') + '）');
  check(!(await page.isEnabled('#btn-export')), '无解时导出按钮禁用');
  const usText = await page.textContent('#unsolved-list');
  check(/组 \(0, 0\)/.test(usText), '无解面板指出组坐标 (0,0)');
  check(/锁定/.test(usText), '无解原因说明锁定冲突');
  check(await page.getAttribute('#lock-u-btn', 'aria-pressed') === 'true', 'U 锁按钮呈按下态');
  check(await page.textContent('#cnt-locked') === '1', '“已锁组”按组数计数=1（双锁同组不重复计轴）');
  await page.click('.fbtn[data-filter="locked"]');
  await page.waitForTimeout(100);
  check(await page.locator('#chip-strip .gchip').count() === 1, '已锁组筛选只列出 1 个组芯片');
  await page.click('.fbtn[data-filter="all"]');
  await page.waitForTimeout(50);
  await page.screenshot({ path: path.join(SHOT, '03-unsolved-locked.png'), fullPage: true });

  // 解锁 U，仍锁 V=250（R 通道在 Y=235 下必越界）→ 仍无解，但原因变为单轴
  await page.click('#lock-u-btn');
  await page.waitForTimeout(150);
  check(await page.textContent('#unsolved-count') === '1', '仅锁 V=250 仍无解（R 约束不可满足）');
  check(/V 锁定为原码 250/.test(await page.textContent('#group-status')), ' inspector 给出单轴锁定原因');
  check(!(await page.isEnabled('#btn-export')), '仍然禁止导出');

  // 解锁 V → 双轴自由 → 恢复
  await page.click('#lock-v-btn');
  await page.waitForFunction(() => document.getElementById('unsolved-panel').hidden, null, { timeout: 5000 });
  check(await page.isEnabled('#btn-export'), '全部解锁后导出恢复可用');
  check(/合法码对/.test(await page.textContent('#group-status')), '恢复求解并显示合法码对');

  console.log('\n[E] 真实下载导出 JSON 并独立复核');
  const downloadPromise = page.waitForEvent('download', { timeout: 10000 });
  await page.click('#btn-export');
  const download = await downloadPromise;
  const outPath = path.join(SHOT, 'exported.json');
  await download.saveAs(outPath);
  const exported = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  check(exported.w === 10 && exported.h === 6, '导出尺寸 10×6');
  check(exported.y.length === 60 && exported.u.length === 15 && exported.v.length === 15, '导出平面长度正确');
  check(Array.isArray(exported.locks) && exported.locks.length === 0, '锁全部解除后导出 locks=[]');
  const chk = C.loadDocument(exported, 'exported');
  check(chk.ok, '导出文件可被核心重新校验');
  const groups = C.buildGroups(chk.model);
  let allLegal = true;
  for (const g of groups) {
    if (!C.isLegalPair(g.ys, exported.u[g.index], exported.v[g.index])) allLegal = false;
  }
  check(allLegal, '导出的全部 15 组码对按约定判定合法');
  // y 与演示原文逐码一致
  const demo = C.buildDemoDocument();
  check(JSON.stringify(exported.y) === JSON.stringify(demo.y), '导出 y 与导入亮度码逐码一致');

  console.log('\n[E2] 复制结果 JSON（托管预览下载受限时的替代路径）');
  await page.click('#btn-copy-json');
  await page.waitForFunction(() => /已复制/.test(document.getElementById('toast').textContent), null, { timeout: 5000 });
  check(/已复制/.test(await page.textContent('#toast')), '复制按钮给出已复制提示');
  check(await page.isEnabled('#btn-copy-json'), '无无解组时复制按钮可用');

  console.log('\n[F] 文件导入控件读取仓库样例');
  await page.setInputFiles('#file-input', path.join(ROOT, 'samples', 'chroma-legal.json'));
  await page.waitForFunction(() => document.getElementById('cnt-all').textContent === '12', null, { timeout: 8000 });
  await page.waitForTimeout(200);
  check(/chroma-legal\.json/.test(await page.textContent('#file-meta')), 'setInputFiles 导入样例成功');
  check(await page.isEnabled('#btn-export'), '导入样例后导出可用');
  await page.screenshot({ path: path.join(SHOT, '04-imported-sample.png'), fullPage: true });

  console.log('\n[G] file:// 直接打开（双击 index.html 场景）内置兜底');
  const page2 = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  const pageErrors2 = [];
  page2.on('pageerror', e => pageErrors2.push(String(e)));
  await page2.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
  await page2.waitForFunction(() => document.getElementById('cnt-all').textContent === '12', null, { timeout: 10000 });
  check(await page2.textContent('#cnt-all') === '12', 'file:// 下内置样例自动载入 12 组');
  check(pageErrors2.length === 0, 'file:// 无页面异常：' + pageErrors2.join(' | '));
  await page2.screenshot({ path: path.join(SHOT, '05-file-protocol.png'), fullPage: true });
  await page2.close();

  console.log('\n[H] 控制台错误检查');
  check(pageErrors.length === 0, 'HTTP 会话无未捕获页面错误：' + (pageErrors.join(' | ') || '无'));
  const realConsoleErrors = consoleErrors.filter(t => !/Failed to load resource|favicon/i.test(t));
  check(realConsoleErrors.length === 0, '无 console.error（忽略资源/favicon 噪声）：' + (realConsoleErrors.join(' | ') || '无'));

  await browser.close();
  console.log('\n截图与导出保存在 ' + SHOT);
  if (failures) { console.error(`\n浏览器冒烟有 ${failures} 项失败 ❌`); process.exit(1); }
  console.log('\n浏览器冒烟全部通过 ✅');
})().catch(e => { console.error('冒烟脚本异常:', e); process.exit(2); });
