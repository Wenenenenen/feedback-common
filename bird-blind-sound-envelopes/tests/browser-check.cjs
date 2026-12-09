'use strict';
/*
 * 鸟鸣盲听波形册 —— 验收场景自检（Playwright + Chromium）。
 * 运行：npm run verify  （会先 npm run build；Playwright 优先取项目依赖，其次全局安装）。
 *
 * 覆盖：
 *  A. 空缓存预算：size=2 与 size=48 展开波形册后 /data/ 正文合计 ≤ 8192 B；
 *     展开阶段不请求任何 <i>.bin 原声；满额独立重复 3 次；并复算基线式 .bin 读数。
 *  B. 独立 oracle：直接解析 dist/data/<i>.bin 计算 32 区间峰值，与 envelopes.bin 一致。
 *  C. 功能场景：第 7 段标在区间 24、第 31 段标在区间 0（峰强相近、位置不同），
 *     标记按段隔离、切换不串位、返回与刷新后保留；画布红色峰标像素位置正确。
 *  D. 试听归属：b2 与卡片试听都只请求所选段 <i>.bin，解码采样和与原文件一致。
 *  E. 大图点击峰柱标记路径。
 */
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const QA_DIR = path.join(__dirname, '.qa');
fs.mkdirSync(QA_DIR, { recursive: true });

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  const globalRoot = execSync('npm root -g', { encoding: 'utf8' }).trim();
  ({ chromium } = require(path.join(globalRoot, 'playwright')));
}

let pass = 0, fail = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name + (detail ? ` :: ${detail}` : '')); console.log(`  FAIL  ${name}${detail ? '  ::  ' + detail : ''}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- 独立 oracle：从原始 PCM 计算 32 区间峰值与采样和 ----------
function readPcm(i) {
  const buf = fs.readFileSync(path.join(ROOT, 'dist', 'data', `${i}.bin`));
  const pcm = new Int16Array(buf.buffer, buf.byteOffset, buf.byteLength / 2);
  const peaks = new Uint16Array(32);
  for (let k = 0; k < 32; k++) {
    let peak = 0;
    for (let j = k * 128; j < (k + 1) * 128; j++) peak = Math.max(peak, Math.abs(pcm[j]));
    peaks[k] = peak;
  }
  let sum = 0;
  for (let j = 0; j < pcm.length; j++) sum += pcm[j];
  return { peaks, sum };
}
function argmax(peaks) {
  let best = 0;
  for (let k = 1; k < peaks.length; k++) if (peaks[k] > peaks[best]) best = k;
  return best;
}

// ---------- 启动静态服务器（PORT=0，自动取实际端口） ----------
function startServer() {
  return new Promise((resolve, reject) => {
    const server = spawn(process.execPath, ['serve.mjs'], {
      cwd: ROOT,
      env: { ...process.env, PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    server.stdout.on('data', chunk => {
      out += chunk.toString();
      const m = out.match(/(\d+)/);
      if (m) {
        const port = Number(m[1]);
        fetch(`http://127.0.0.1:${port}/`).then(() => resolve({ server, port })).catch(() => {});
      }
    });
    server.stderr.on('data', chunk => { err += chunk.toString(); });
    server.on('exit', code => reject(new Error('server exited ' + code + ' ' + err)));
    setTimeout(() => reject(new Error('server start timeout')), 15000);
  });
}

async function waitReady(page) {
  await page.waitForFunction(() => ['yes', 'error'].includes(document.body.dataset.ready || ''), null, { timeout: 10000 });
  const state = await page.locator('body').getAttribute('data-ready');
  if (state === 'error') throw new Error('页面 ready=error: ' + await page.locator('#status').innerText());
}

async function dataResourceRows(page) {
  return page.evaluate(() => performance.getEntriesByType('resource')
    .filter(r => r.name.includes('/data/'))
    .map(r => ({ file: decodeURIComponent(r.name.split('/').pop().split('?')[0]), encoded: r.encodedBodySize, transfer: r.transferSize })));
}

// 在画布上定位红色峰标列，返回红色像素最集中的内部 x 列。
async function redMarkerColumn(page, selector) {
  return page.evaluate(sel => {
    const canvas = document.querySelector(sel);
    if (!canvas) return { error: 'canvas missing' };
    const ctx = canvas.getContext('2d');
    const { width, height } = canvas;
    const data = ctx.getImageData(0, 0, width, height).data;
    const colRed = new Array(width).fill(0);
    let redPixels = 0;
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < height; y++) {
        const idx = (y * width + x) * 4;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
        if (a > 120 && r > 150 && g < 120 && b < 120 && r - g > 70) { colRed[x]++; redPixels++; }
      }
    }
    let bestX = -1, bestCount = 0;
    for (let x = 0; x < width; x++) if (colRed[x] > bestCount) { bestCount = colRed[x]; bestX = x; }
    // 红色像素的加权中心
    let weighted = 0, total = 0;
    for (let x = 0; x < width; x++) { weighted += colRed[x] * x; total += colRed[x]; }
    return { width, height, redPixels, bestX, center: total ? weighted / total : -1, colRed };
  }, selector);
}

(async () => {
  console.log('== 0. 构建 ==');
  const buildLog = execSync('npm run build', { cwd: ROOT, encoding: 'utf8' });
  console.log(buildLog.trim());

  console.log('== 1. Node oracle 与摘要文件一致性 ==');
  const summaryBuf = fs.readFileSync(path.join(ROOT, 'dist', 'data', 'envelopes.bin'));
  check('envelopes.bin 长度 = 16 + 48*32*2 = 3088', summaryBuf.length === 3088, `got ${summaryBuf.length}`);
  check('魔数 BEN1', summaryBuf.toString('ascii', 0, 4) === 'BEN1');
  check('头字段 count=48 buckets=32', summaryBuf.readUInt16LE(6) === 48 && summaryBuf.readUInt16LE(8) === 32);
  const oracle = {};
  let oracleOk = true;
  for (let i = 1; i <= 48; i++) {
    oracle[i] = readPcm(i);
    for (let k = 0; k < 32; k++) {
      const got = summaryBuf.readUInt16LE(16 + (i - 1) * 64 + k * 2);
      if (got !== oracle[i].peaks[k]) { oracleOk = false; console.log(`   mismatch seg ${i} k ${k}: file ${got} oracle ${oracle[i].peaks[k]}`); }
    }
  }
  check('摘要 48×32 峰值与 dist/data/*.bin 独立计算完全一致', oracleOk);
  const k7 = argmax(oracle[7].peaks);
  const k31 = argmax(oracle[31].peaks);
  const k48 = argmax(oracle[48].peaks);
  console.log(`   第 7 段最强区间 k=${k7} 峰值=${oracle[7].peaks[k7]}；第 31 段最强区间 k=${k31} 峰值=${oracle[31].peaks[k31]}`);
  check('示例对：7 与 31 峰强相近（差 ≤ 2）且位置不同',
    Math.abs(oracle[7].peaks[k7] - oracle[31].peaks[k31]) <= 2 && k7 !== k31,
    `k7=${k7},k31=${k31},p7=${oracle[7].peaks[k7]},p31=${oracle[31].peaks[k31]}`);
  check('示例场景锚点：7→区间24，31→区间0', k7 === 24 && k31 === 0, `k7=${k7} k31=${k31}`);

  const { server, port } = await startServer();
  console.log(`== 2. 服务器就绪 http://127.0.0.1:${port} ==`);
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const budgetRuns = [];

  try {
    /* ---------- A. 空缓存预算：小样 + 满额 ×3 ---------- */
    console.log('== 3. 空缓存加载预算（打开页面 → 波形册可选） ==');
    async function budgetRun(size, label) {
      const context = await browser.newContext({ viewport: { width: 1000, height: 760 } });
      const page = await context.newPage();
      const audioRequests = [];
      page.on('request', req => { const u = req.url(); if (/\/data\/\d+\.bin($|\?)/.test(u)) audioRequests.push(u.split('/').pop().split('?')[0]); });
      const pageErrors = [];
      page.on('pageerror', e => pageErrors.push(e.message));
      await page.goto(`http://127.0.0.1:${port}/?size=${size}`, { waitUntil: 'load' });
      await waitReady(page);
      await page.locator('#b1').click();
      await page.waitForFunction(() => window.__birdBook && window.__birdBook.hasSummary() &&
        document.querySelectorAll('#album-grid .card').length === Number(new URLSearchParams(location.search).get('size') || 48),
        null, { timeout: 10000 });
      await sleep(150); // 让 Resource Timing 落账
      const rows = await dataResourceRows(page);
      const totalEncoded = rows.reduce((s, r) => s + r.encoded, 0);
      const binSuffixSum = rows.filter(r => r.file.endsWith('.bin')).reduce((s, r) => s + r.encoded, 0);
      const onlySummary = rows.every(r => r.file === 'envelopes.bin');
      budgetRuns.push({ label, size, rows, totalEncoded, binSuffixSum, audioRequests, pageErrors });
      console.log(`   [${label}] size=${size} data 请求:`, rows.map(r => `${r.file}=${r.encoded}B`).join(', ') || '(无)');
      console.log(`   [${label}] /data/ 正文合计=${totalEncoded} B；.bin 后缀读数=${binSuffixSum} B；展开期原声请求=${JSON.stringify(audioRequests)}`);
      check(`[${label}] 波形摘要+数据正文合计 ≤ 8192 B`, totalEncoded <= 8192, `total=${totalEncoded}`);
      check(`[${label}] 基线式 .bin 读数 ≤ 8192 B`, binSuffixSum <= 8192, `binSum=${binSuffixSum}`);
      check(`[${label}] 展开波形册只请求 envelopes.bin`, onlySummary && rows.length === 1, JSON.stringify(rows));
      check(`[${label}] 展开阶段未请求任何 <i>.bin 原声`, audioRequests.length === 0, JSON.stringify(audioRequests));
      check(`[${label}] 无页面脚本错误`, pageErrors.length === 0, pageErrors.join(' | '));
      await context.close();
    }
    await budgetRun(2, '小样');
    for (let rep = 1; rep <= 3; rep++) await budgetRun(48, `满额第${rep}次`);

    /* ---------- C/D/E. 完整功能场景（同一上下文，保留 localStorage） ---------- */
    console.log('== 4. 功能场景：7 标区间24 → 切31 标区间0 → 返回7 → 刷新 → 试听 → 大图点选 ==');
    const context = await browser.newContext({ viewport: { width: 1000, height: 760 } });
    const page = await context.newPage();
    const pageErrors = [], consoleErrors = [];
    const dataRequests = [];
    page.on('pageerror', e => pageErrors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('request', req => { const u = req.url(); if (u.includes('/data/')) dataRequests.push(u); });

    await page.goto(`http://127.0.0.1:${port}/?size=48`, { waitUntil: 'load' });
    await waitReady(page);
    await page.locator('#b1').click();
    await page.waitForFunction(() => window.__birdBook.hasSummary() && document.querySelectorAll('#album-grid .card').length === 48);
    check('波形册渲染 48 张卡片', await page.locator('#album-grid .card').count() === 48);
    check('摘要字节数钩子 = 3088', await page.evaluate(() => window.__birdBook.summaryBytes()) === 3088);

    // --- 给第 7 段标峰（区间 24） ---
    await page.locator('#item').fill('7');
    await page.locator('#value').fill(String(k7));
    await page.locator('#b3').click();
    await page.waitForFunction(k => (window.__birdBook.marks()[7] === k) && document.body.dataset.ready === 'yes', k7);
    let marks = await page.evaluate(() => window.__birdBook.marks());
    check('标记状态：仅第 7 段 = 区间 24', JSON.stringify(marks) === JSON.stringify({ 7: k7 }), JSON.stringify(marks));
    check('第 7 张卡片徽标显示区间 24', (await page.locator('article.card[data-i="7"] .mark-badge').innerText()).includes(`区间 ${k7}`));
    check('第 7 张卡片带 marked 样式', await page.locator('article.card[data-i="7"] .mark-badge').evaluate(e => e.classList.contains('marked')));
    let red7 = await redMarkerColumn(page, 'article.card[data-i="7"] canvas.thumb');
    const expectX7 = Math.round(k7 * 4 + 2); // 128px 内 4px 槽位中心
    check('第 7 段缩略图红色峰标位于区间 24（x≈98）', red7.redPixels > 20 && Math.abs(red7.center - expectX7) <= 2,
      `redPixels=${red7.redPixels} center=${red7.center.toFixed(1)} bestX=${red7.bestX} expect≈${expectX7}`);

    // --- 切到第 31 段：峰标不得跟随 ---
    await page.locator('#item').fill('31');
    await page.waitForFunction(() => document.querySelector('#detail-title').textContent.includes('第 31 段'));
    const detailMark31 = await page.locator('#detail-mark').innerText();
    check('切到 31 后大图标题为第 31 段', (await page.locator('#detail-title').innerText()).includes('第 31 段'));
    check('切到 31 时大图显示“未标记”（旧峰标未跨段跟随）', detailMark31.includes('未标记'), detailMark31);
    marks = await page.evaluate(() => window.__birdBook.marks());
    check('切换后标记表仍只有 {7:24}', JSON.stringify(marks) === JSON.stringify({ 7: k7 }), JSON.stringify(marks));
    const redDetail31Before = await redMarkerColumn(page, '#detail-canvas');
    check('31 段大图在标记前没有红色峰标', redDetail31Before.redPixels < 10, `redPixels=${redDetail31Before.redPixels}`);

    // --- 给第 31 段标峰（区间 0） ---
    await page.locator('#value').fill(String(k31));
    await page.locator('#b3').click();
    await page.waitForFunction(k => window.__birdBook.marks()[31] === k && document.body.dataset.ready === 'yes', k31);
    marks = await page.evaluate(() => window.__birdBook.marks());
    check('标记状态：{7:24, 31:0} 按段分别保存', JSON.stringify(marks) === JSON.stringify({ 7: k7, 31: k31 }), JSON.stringify(marks));
    check('第 31 张卡片徽标显示区间 0', (await page.locator('article.card[data-i="31"] .mark-badge').innerText()).includes(`区间 ${k31}`));
    let red31 = await redMarkerColumn(page, 'article.card[data-i="31"] canvas.thumb');
    const expectX31 = Math.round(k31 * 4 + 2);
    check('第 31 段缩略图红色峰标位于区间 0（x≈2）', red31.redPixels > 20 && Math.abs(red31.center - expectX31) <= 2,
      `redPixels=${red31.redPixels} center=${red31.center.toFixed(1)} expect≈${expectX31}`);
    // 两张卡片的标记同时存在于相册
    const red7Again = await redMarkerColumn(page, 'article.card[data-i="7"] canvas.thumb');
    check('相册中第 7 段原标记仍在（未被 31 的标记覆盖）', red7Again.redPixels > 20 && Math.abs(red7Again.center - expectX7) <= 2,
      `center=${red7Again.center.toFixed(1)}`);

    // --- 返回第 7 段：大图显示原标记 ---
    await page.locator('#item').fill('7');
    await page.waitForFunction(k => document.querySelector('#detail-mark').textContent.includes('区间 ' + k), k7);
    const detailMark7 = await page.locator('#detail-mark').innerText();
    check('返回第 7 段后大图徽标恢复“峰点标记 · 区间 24”', detailMark7.includes(`区间 ${k7}`), detailMark7);
    let redDetail7 = await redMarkerColumn(page, '#detail-canvas');
    const expectDetailX7 = k7 * 20 + 10; // 640px 内 20px 槽位中心
    check('第 7 段大图红色峰标位于区间 24（x≈490）', redDetail7.redPixels > 60 && Math.abs(redDetail7.center - expectDetailX7) <= 6,
      `redPixels=${redDetail7.redPixels} center=${redDetail7.center.toFixed(1)} expect≈${expectDetailX7}`);
    await page.locator('#detail-card').screenshot({ path: path.join(QA_DIR, 'detail-segment7-marked.png') });
    await page.screenshot({ path: path.join(QA_DIR, 'album-7-and-31-marked.png'), fullPage: true });

    // --- 刷新页面：标记从 localStorage 恢复，且仍需重新展开摘要 ---
    await page.reload({ waitUntil: 'load' });
    await waitReady(page);
    await page.locator('#b1').click();
    await page.waitForFunction(() => window.__birdBook.hasSummary() && document.querySelectorAll('#album-grid .card').length === 48);
    marks = await page.evaluate(() => window.__birdBook.marks());
    check('刷新后标记按段恢复 {7:24,31:0}', JSON.stringify(marks) === JSON.stringify({ 7: k7, 31: k31 }), JSON.stringify(marks));
    check('刷新后第 7 卡片标记仍在', (await page.locator('article.card[data-i="7"] .mark-badge').innerText()).includes(`区间 ${k7}`));
    check('刷新后第 31 卡片标记仍在', (await page.locator('article.card[data-i="31"] .mark-badge').innerText()).includes(`区间 ${k31}`));

    // --- 试听第 7 段（b2 跟随编号输入框） ---
    dataRequests.length = 0;
    await page.locator('#item').fill('7');
    await page.locator('#b2').click();
    await page.waitForFunction(() => document.body.dataset.playing === '7' && document.body.dataset.ready === 'yes', null, { timeout: 10000 });
    await sleep(200);
    let playing = await page.evaluate(() => window.__birdBook.playing());
    check('b2 试听后 playing=7', playing === 7, `playing=${playing}`);
    const audioReqs7 = dataRequests.filter(u => /\/data\/\d+\.bin/.test(u));
    check('试听 7 只请求 data/7.bin（摘要外的唯一音频）', audioReqs7.length === 1 && audioReqs7[0].endsWith('/data/7.bin'), JSON.stringify(dataRequests));
    const sum7 = await page.evaluate(i => window.__birdBook.audioSum(i), 7);
    check('第 7 段播放缓冲采样和与 dist/data/7.bin 完全一致', sum7 === oracle[7].sum, `page=${sum7} file=${oracle[7].sum}`);
    check('状态行播报试听第 7 段', (await page.locator('#status').innerText()).includes('试听 第 7 段'));

    // --- 试听第 31 段（卡片按钮，验证按钮自带段归属） ---
    dataRequests.length = 0;
    await page.locator('article.card[data-i="31"] button[aria-label="试听第 31 段原声"]').click();
    await page.waitForFunction(() => document.body.dataset.playing === '31' && document.body.dataset.ready === 'yes', null, { timeout: 10000 });
    await sleep(200);
    playing = await page.evaluate(() => window.__birdBook.playing());
    check('卡片试听 31 后 playing=31', playing === 31, `playing=${playing}`);
    const audioReqs31 = dataRequests.filter(u => /\/data\/\d+\.bin/.test(u));
    check('卡片试听 31 只请求 data/31.bin', audioReqs31.length === 1 && audioReqs31[0].endsWith('/data/31.bin'), JSON.stringify(dataRequests));
    const sum31 = await page.evaluate(i => window.__birdBook.audioSum(i), 31);
    check('第 31 段播放缓冲采样和与 dist/data/31.bin 完全一致', sum31 === oracle[31].sum, `page=${sum31} file=${oracle[31].sum}`);
    // 本轮清空日志后只有卡片试听触发的请求；已缓存的 7 与摘要都不应再请求。
    check('试听切换不触发整册音频下载（本轮仅 data/31.bin）',
      dataRequests.length === 1 && dataRequests[0].endsWith('/data/31.bin'), JSON.stringify(dataRequests));

    // --- 大图点击峰柱：给第 48 段标在其最强区间 15 ---
    await page.locator('#item').fill('48');
    await page.waitForFunction(() => document.querySelector('#detail-title').textContent.includes('第 48 段'));
    // 卡片试听会把 #view 滚动到相册深处，先把大图滚回可视区再取坐标。
    await page.locator('#detail-canvas').scrollIntoViewIfNeeded();
    await sleep(120);
    const clickPoint = await page.evaluate(k => {
      const c = document.querySelector('#detail-canvas');
      const r = c.getBoundingClientRect();
      const slotBitmap = c.width / 32;
      const xBitmap = k * slotBitmap + slotBitmap / 2;
      const clientX = r.left + (c.clientLeft || 0) + (xBitmap * c.clientWidth / c.width);
      return { x: clientX, y: r.top + r.height / 2 };
    }, k48);
    await page.mouse.click(clickPoint.x, clickPoint.y);
    await page.waitForFunction(k => window.__birdBook.marks()[48] === k, k48);
    check(`大图点击峰柱为第 48 段标记区间 ${k48}`, (await page.evaluate(() => window.__birdBook.marks()[48])) === k48);
    const red48 = await redMarkerColumn(page, '#detail-canvas');
    check('第 48 段大图红色峰标位置与点击区间一致', Math.abs(red48.center - (k48 * 20 + 10)) <= 6, `center=${red48.center.toFixed(1)}`);

    await page.screenshot({ path: path.join(QA_DIR, 'album-final.png'), fullPage: true });
    check('功能会话无 pageerror', pageErrors.length === 0, pageErrors.join(' | '));
    console.log('   控制台 error 级消息（仅供参考）:', consoleErrors.length ? '\n     ' + consoleErrors.join('\n     ') : '无');

    await context.close();
  } finally {
    await browser.close();
    server.kill();
  }

  // ---------- 汇总 ----------
  const report = {
    pass, fail, failures,
    budget: budgetRuns.map(r => ({ label: r.label, size: r.size, totalEncoded: r.totalEncoded, binSuffixSum: r.binSuffixSum, files: r.rows, audioRequests: r.audioRequests })),
    anchors: { k7, k31, k48, p7: oracle[7].peaks[k7], p31: oracle[31].peaks[k31] },
  };
  fs.writeFileSync(path.join(QA_DIR, 'result.json'), JSON.stringify(report, null, 2));
  console.log(`\n== 结果：${pass} passed, ${fail} failed ==`);
  if (fail) { console.log('失败项:\n - ' + failures.join('\n - ')); process.exitCode = 1; }
})().catch(err => { console.error('VERIFY HARNESS ERROR:', err); process.exit(2); });
