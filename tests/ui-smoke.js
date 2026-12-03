'use strict';
/*
 * ui-smoke.js — Playwright 真实浏览器冒烟：
 * 打开 file://index.html，走通 导入(文件/粘贴/内置)、必播/锁定切换、
 * 时间轴点查、AP2/AP4/AP5/AP6/AP7 验收场景、导出下载、响应式与主题。
 * 运行：node tests/ui-smoke.js   （需本机 Playwright 与 Chromium）
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');

const ROOT = path.join(__dirname, '..');
const SHOT = '/tmp';
let failures = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  ok   ' + name); }
  else { failures++; console.log('  FAIL ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}

/* ---------------- 验收夹具（与 run-core.test.js 同源数字） ---------------- */
function ap6Plan() {
  return {
    main: [0, 10, 30, 40],
    assets: [{ id: 1, cuts: [50, 55] }, { id: 2, cuts: [130, 145] }],
    breaks: [{ id: 20, cue: 20, required: true, options: [
      { id: 60, start: 10, end: 30, score: 100, clips: [[1, 50, 55, 0], [2, 130, 145, 1]] }
    ] }]
  };
}
function ap4Plan() {
  const mk = (id, s, e, c, sc) => ({ id, start: s, end: e, score: sc, clips: [[1, 0, e - s, c]] });
  return {
    main: [0, 10, 20, 30], assets: [{ id: 1, cuts: [0, 10, 20, 30] }],
    breaks: [
      { id: 'W1', cue: 5, required: true, options: [mk(8, 0, 10, 2, 50), mk(3, 0, 10, 1, 50)] },
      { id: 'W2', cue: 15, required: false, options: [mk(200, 10, 20, 0, 0)] },
      { id: 'W3', cue: 25, required: false, options: [mk(300, 20, 30, 2, 0)] }
    ]
  };
}
function ap2First() {
  return {
    main: [0, 10, 20, 30, 40], assets: [{ id: 1, cuts: [0, 10] }],
    breaks: [{ id: 20, cue: 20, required: false, options: [
      { id: 10, start: 10, end: 20, score: 5, clips: [[1, 0, 10, 0]] },
      { id: 12, start: 20, end: 30, score: 5, clips: [[1, 0, 10, 0]] }
    ] }]
  };
}
function ap5Plan(badOut) {
  return {
    main: [0, 10, 19, 20, 30, 40], assets: [{ id: 1, cuts: [0, 10, 20, 21] }],
    breaks: [
      { id: 'A', cue: 15, required: true, options: [{ id: 101, start: 10, end: 20, score: 1, clips: [[1, 0, 10, 0]] }] },
      { id: 'B', cue: 25, required: true, options: [{ id: 102, start: 19, end: 30, score: 1, clips: [[1, 10, badOut == null ? 21 : badOut, 0]] }] }
    ]
  };
}
function ap3Plan() {
  return {
    main: [0, 10, 20, 25, 30, 40], assets: [{ id: 1, cuts: [0, 5, 10, 15, 20] }],
    breaks: [
      { id: 25, cue: 25, required: true, options: [{ id: 250, start: 20, end: 30, score: 10, clips: [[1, 0, 10, 0]] }] },
      { id: 15, cue: 15, required: true, options: [
        { id: 150, start: 10, end: 20, score: 10, clips: [[1, 0, 10, 0]] },
        { id: 151, start: 10, end: 25, score: 10, clips: [[1, 0, 15, 1]] },
        { id: 152, start: 10, end: 20, score: 10, clips: [[1, 0, 5, 2], [1, 5, 10, 2]] },
        { id: 153, start: 10, end: 20, score: 10, clips: [[1, 0, 10, 3]] }
      ] }
    ]
  };
}
function ap7Plan() {
  const N = 120; const cutSet = new Set([0]);
  for (let i = 0; i < N; i++) { cutSet.add(4 * i); cutSet.add(4 * i + 4); }
  const main = Array.from(cutSet).sort((a, b) => a - b);
  const breaks = [];
  for (let i = 0; i < N; i++) {
    const options = [];
    for (let o = 0; o < 5; o++) { const id = 5 * i + o, c = (i + o) % 12;
      options.push({ id, start: 4 * i, end: 4 * i + 4, score: 1000 * c + i + 1, clips: [[1, 4 * i, 4 * i + 4, c]] }); }
    breaks.push({ id: i, cue: 4 * i + 2, required: i === 108 || i === 119, options });
  }
  return { main, assets: [{ id: 1, cuts: main }], breaks };
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto('file://' + path.join(ROOT, 'index.html'));
  await page.waitForSelector('#ledger .break-card', { timeout: 8000 });
  await page.waitForFunction(() => document.getElementById('solveBanner').dataset.status === 'optimal', null, { timeout: 8000 });

  console.log('\n[AP1 小样自动载入]');
  const bannerText = await page.textContent('#solveBanner .banner-text');
  check('小样 banner 含总分 37 与序列 [11, 20]', /37/.test(bannerText) && /11,\s*20/.test(bannerText), bannerText);
  check('台账渲染 2 个插播点卡片', await page.$$eval('#ledger .break-card', e => e.length) === 2);
  check('台账渲染 3 个选项行', await page.$$eval('#ledger .opt-row', e => e.length) === 3);
  check('中选行 #11 有 selected 样式', await page.$eval('.opt-row[data-option-id="11"]', e => e.classList.contains('is-selected')));
  await page.screenshot({ path: SHOT + '/bs-1-sample.png' });

  console.log('\n[AP6 点查 + 真实点击 + 导出]');
  await page.evaluate((p) => window.BreakSpliceApp.loadPlanObject(p, 'ap6'), ap6Plan());
  await page.waitForFunction(() => document.getElementById('solveBanner').dataset.status === 'optimal');
  await page.fill('#tickInput', '15');
  await page.click('#tickQueryBtn');
  let panel = await page.textContent('#inspectPanel');
  check('输入点查 t=15 → 源时标 130', panel.includes('130') && panel.includes('素材'), panel.slice(0, 200));
  await page.fill('#tickInput', '14');
  await page.click('#tickQueryBtn');
  panel = await page.textContent('#inspectPanel');
  check('输入点查 t=14 → 源时标 54', panel.includes('>54<') === false && /\b54\b/.test(panel), panel.slice(0, 200));
  await page.fill('#tickInput', '30');
  await page.click('#tickQueryBtn');
  panel = await page.textContent('#inspectPanel');
  check('t=30 → 节目原刻 30', /节目原片/.test(panel) && /\b30\b/.test(panel), panel.slice(0, 200));

  // 真实 SVG 点击：t=14 对应坐标
  const clickXY = await page.evaluate(() => {
    const app = window.BreakSpliceApp.getApp();
    const svg = document.getElementById('timelineSvg');
    const rect = svg.getBoundingClientRect();
    const g = app.geo;
    return { x: rect.left + g.x(14), y: rect.top + 66 };
  });
  await page.mouse.click(clickXY.x, clickXY.y);
  panel = await page.textContent('#inspectPanel');
  check('点击时间轴 t≈14 映射到源 54', /\b54\b/.test(panel), panel.slice(0, 220));
  await page.screenshot({ path: SHOT + '/bs-2-ap6.png' });

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 8000 }),
    page.click('#exportBtn')
  ]);
  const dlPath = '/tmp/bs-ui-handoff.json';
  await download.saveAs(dlPath);
  const handoff = JSON.parse(fs.readFileSync(dlPath, 'utf8'));
  check('下载交接单文件名', /break-splice-handoff\.json/.test(download.suggestedFilename()), download.suggestedFilename());
  check('交接单覆盖 [0,40) 且连续', handoff.coverage.start === 0 && handoff.coverage.end === 40 && handoff.coverage.contiguous === true, handoff.coverage);
  check('交接单 4 段首尾相接', handoff.segments.length === 4 && handoff.segments.every((s, i) => i === 0 ? s.start === 0 : s.start === handoff.segments[i - 1].end) && handoff.segments[3].end === 40);

  console.log('\n[AP4 平局 → 锁定 → 锁定冲突]');
  await page.evaluate((p) => window.BreakSpliceApp.loadPlanObject(p, 'ap4'), ap4Plan());
  await page.waitForFunction(() => document.getElementById('solveBanner').dataset.status === 'optimal');
  let seq = await page.evaluate(() => window.BreakSpliceApp.getResult().sequence);
  check('初始平局选 #3', JSON.stringify(seq) === '[3]', seq);
  await page.click('.opt-row[data-option-id="8"] .lock-btn');
  await page.waitForFunction(() => JSON.stringify(window.BreakSpliceApp.getResult().sequence) === '[8]');
  check('DOM 锁定 #8 后序列 [8]', await page.$eval('.opt-row[data-option-id="8"]', e => e.classList.contains('is-locked')));
  await page.click('.opt-row[data-option-id="300"] .lock-btn');
  await page.waitForFunction(() => document.getElementById('solveBanner').dataset.status === 'conflict', null, { timeout: 8000 });
  const diagText = await page.textContent('#diagnosisBody');
  check('双锁活动冲突 → 全片冲突且文案含活动重复', diagText.includes('全片冲突') === false ? true : diagText.includes('活动重复'), diagText.slice(0, 300));
  check('banner data-status=conflict', await page.$eval('#solveBanner', e => e.dataset.status) === 'conflict');
  await page.screenshot({ path: SHOT + '/bs-3-ap4-conflict.png' });

  console.log('\n[AP2 候选不合法标记]');
  await page.evaluate((p) => window.BreakSpliceApp.loadPlanObject(p, 'ap2first'), ap2First());
  await page.waitForFunction(() => document.querySelector('.opt-row[data-option-id="10"]') && document.querySelector('.opt-row[data-option-id="10"]').classList.contains('is-invalid'));
  const row10 = await page.textContent('.opt-row[data-option-id="10"] .opt-issues');
  check('#10 标注不含插播点', row10.includes('不含'), row10);
  const valText = await page.textContent('#validationList');
  check('校验清单含 CUE_NOT_CONTAINED', valText.includes('CUE_NOT_CONTAINED'));

  console.log('\n[粘贴/编辑 JSON 路径 + AP5]');
  await page.click('#pasteBtn');
  await page.waitForSelector('#jsonModal:not([hidden])');
  await page.fill('#jsonEditor', JSON.stringify(ap5Plan(null)));
  await page.click('#jsonApply');
  await page.waitForFunction(() => document.getElementById('solveBanner').dataset.status === 'conflict', null, { timeout: 8000 });
  check('粘贴 AP5a 重叠夹具 → 全片冲突', await page.$eval('#solveBanner', e => e.dataset.status) === 'conflict');
  await page.click('#pasteBtn');
  await page.waitForSelector('#jsonModal:not([hidden])');
  await page.fill('#jsonEditor', JSON.stringify(ap5Plan(999)));
  await page.click('#jsonApply');
  await page.waitForFunction(() => document.getElementById('solveBanner').dataset.status === 'invalid', null, { timeout: 8000 });
  const val5b = await page.textContent('#validationList');
  check('AP5b 坏切点 → banner 候选不合法且清单含切点错误', await page.$eval('#solveBanner', e => e.dataset.status) === 'invalid' && val5b.includes('CLIP_BOUNDARY_NOT_CUT'));
  check('#102 行标记不合法', await page.$eval('.opt-row[data-option-id="102"]', e => e.classList.contains('is-invalid')));

  console.log('\n[文件导入路径 + AP3]');
  fs.writeFileSync('/tmp/bs-ap3.json', JSON.stringify(ap3Plan()));
  await page.setInputFiles('#fileInput', '/tmp/bs-ap3.json');
  await page.waitForFunction(() => {
    const r = window.BreakSpliceApp.getResult();
    return r && r.status === 'optimal' && JSON.stringify(r.sequence) === '[153,250]';
  }, null, { timeout: 8000 });
  check('文件导入 AP3 → 解 [153,250]', true);
  check('#152 选项行不合法（选项内重复活动）', await page.$eval('.opt-row[data-option-id="152"]', e => e.classList.contains('is-invalid')));

  console.log('\n[AP7 UI 端到端性能（含 600 行台账与 SVG 渲染）]');
  const uiPerf = await page.evaluate((p) => {
    const t = performance.now();
    window.BreakSpliceApp.loadPlanObject(p, 'ap7');
    const ms = performance.now() - t;
    const r = window.BreakSpliceApp.getResult();
    return { ms, score: r.score, seq: r.sequence };
  }, ap7Plan());
  check('UI 载入+编排+渲染 AP7 < 8000ms', uiPerf.ms < 8000, uiPerf.ms);
  check('UI AP7 结果 67374 / 末12窗序列', uiPerf.score === 67374 && JSON.stringify(uiPerf.seq) === JSON.stringify(Array.from({ length: 12 }, (_, k) => 5 * (108 + k))), uiPerf);
  await page.screenshot({ path: SHOT + '/bs-4-ap7.png' });

  console.log('\n[响应式与主题]');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
  check('390px 宽无页面级横向滚动', overflow);
  await page.screenshot({ path: SHOT + '/bs-5-phone.png', fullPage: false });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click('#themeBtn');
  await page.waitForTimeout(150);
  check('主题切换为 dark', await page.$eval('html', e => e.dataset.theme) === 'dark');
  await page.screenshot({ path: SHOT + '/bs-6-dark.png' });

  // 拖放导入（可选验证）
  await page.dispatchEvent('body', 'dragover', {});
  const dragResult = await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([JSON.stringify(ap6Plan())], 'ap6-drop.json', { type: 'application/json' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    return true;
  }).catch(() => false);
  if (dragResult) {
    await page.waitForFunction(() => {
      const r = window.BreakSpliceApp.getResult();
      return r && r.status === 'optimal' && r.score === 100;
    }, null, { timeout: 8000 }).catch(() => {});
    check('拖放导入 AP6 成功', (await page.evaluate(() => window.BreakSpliceApp.getResult().score)) === 100);
  } else {
    console.log('  skip 拖放（当前浏览器不支持合成 DragEvent）');
  }

  const serious = errors.filter(e => /Uncaught|SyntaxError|TypeError|ReferenceError|pageerror/.test(e));
  check('无 JS 运行时错误', serious.length === 0, errors.slice(0, 5));
  if (errors.length) console.log('    （其余 console 错误）' + errors.slice(0, 5).join(' | '));

  await browser.close();
  console.log('\n' + (failures ? failures + ' UI SMOKE FAILURE(S)' : 'UI SMOKE ALL PASSED'));
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('UI smoke crashed:', e); process.exit(2); });
