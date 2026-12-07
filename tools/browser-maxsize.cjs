#!/usr/bin/env node
/* 满尺寸 1280x720 浏览器端到端：生成随机八位平面 JSON → 页面导入 →
 * 等 230400 组求解渲染 → 点选末组 → 下载导出并复核。
 * NODE_PATH=$(npm root -g) node tools/browser-maxsize.cjs */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const C = require('../legalizer-core.js');

const SHOT = '/tmp/cl-shots';
fs.mkdirSync(SHOT, { recursive: true });
const BASE = process.env.CL_BASE || 'http://127.0.0.1:8123';
let failures = 0;
function check(cond, msg) { console.log((cond ? '  ✓ ' : '  ✗ FAIL: ') + msg); if (!cond) failures++; }

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

(async () => {
  const w = 1280, h = 720, cw = 640, ch = 360;
  const rnd = mulberry32(20261208);
  const doc = {
    w, h,
    y: Array.from({ length: w * h }, () => Math.floor(rnd() * 256)),
    u: Array.from({ length: cw * ch }, () => Math.floor(rnd() * 256)),
    v: Array.from({ length: cw * ch }, () => Math.floor(rnd() * 256)),
    locks: []
  };
  const inputFile = path.join(SHOT, 'max-1280x720.json');
  fs.writeFileSync(inputFile, JSON.stringify(doc));
  console.log('生成满尺寸输入：' + (fs.statSync(inputFile).size / 1048576).toFixed(2) + ' MB');

  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));

  await page.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('cnt-all').textContent === '12', { timeout: 10000 });

  const t0 = Date.now();
  await page.setInputFiles('#file-input', inputFile);
  await page.waitForFunction(() => document.getElementById('cnt-all').textContent === '230400', null, { timeout: 60000 });
  const loadMs = Date.now() - t0;
  const changed = await page.textContent('#cnt-changed');
  const unsolved = await page.textContent('#cnt-unsolved');
  console.log(`  导入→求解→渲染→统计完成耗时 ${loadMs} ms；改动 ${changed} 组，无解 ${unsolved} 组`);
  check(unsolved === '0', '无锁满尺寸全部有解（中性码兜底）');
  check(Number(changed) > 200000, '随机数据绝大多数组需要修正（' + changed + '）');
  check(await page.isEnabled('#btn-export'), '满尺寸导出可用');
  check(pageErrors.length === 0, '满尺寸会话无页面错误：' + (pageErrors.join(' | ') || '无'));

  // 点选右下角最后一个色度格 (639,359)（1280/720 均偶数 → 4 像素）
  await page.fill('#jump-x', '639');
  await page.fill('#jump-y', '359');
  await page.click('#btn-jump');
  await page.waitForFunction(() => document.getElementById('insp-coord').textContent === '(639, 359)', null, { timeout: 5000 });
  check((await page.locator('#pixel-list .px-card').count()) === 4, '末组 4 张像素卡片');
  check((await page.locator('#pixel-list .px-conv.after .chv-bad').count()) === 0, '末组修后无越界');
  await page.screenshot({ path: path.join(SHOT, '06-maxsize.png') });

  // 导出
  const dp = page.waitForEvent('download', { timeout: 30000 });
  await page.click('#btn-export');
  const dl = await dp;
  const out = path.join(SHOT, 'max-export.json');
  await dl.saveAs(out);
  const exported = JSON.parse(fs.readFileSync(out, 'utf8'));
  check(exported.y.length === 921600 && exported.u.length === 230400 && exported.v.length === 230400, '导出平面长度满尺寸正确');
  const chk = C.loadDocument(exported, 'max-export');
  check(chk.ok, '满尺寸导出可重新校验');
  const groups = C.buildGroups(chk.model);
  let bad = 0;
  for (const g of groups) if (!C.isLegalPair(g.ys, exported.u[g.index], exported.v[g.index])) bad++;
  check(bad === 0, '导出 230400 组全部合法（异常 ' + bad + '）');
  check(JSON.stringify(exported.y) === JSON.stringify(doc.y), '满尺寸 y 逐码保留');
  console.log('  导出文件：' + (fs.statSync(out).size / 1048576).toFixed(2) + ' MB');

  await browser.close();
  if (failures) { console.error(`\n满尺寸测试 ${failures} 项失败 ❌`); process.exit(1); }
  console.log('\n满尺寸浏览器测试通过 ✅');
})().catch(e => { console.error('满尺寸脚本异常:', e); process.exit(2); });
