/*
 * Playwright 端到端自检：真实 Chromium 中驱动耳返校准台。
 * 运行：node tools/e2e_playwright.js
 * （会先用 Python 参考刷新 work/oracle/case1，用于比对导出 WAV 切片。）
 */
'use strict';
const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const { createServer } = require('./serve.js');

const ROOT = path.join(__dirname, '..');
const PORT = 8766;
const URL = 'http://127.0.0.1:' + PORT + '/index.html';
const results = [];
const check = (cond, msg, detail) => {
  results.push([!!cond, msg, detail]);
  console.log((cond ? 'PASS ' : 'FAIL ') + msg + (detail && !cond ? ' — ' + detail : ''));
};

function loadPlaywright() {
  try { return require('playwright'); } catch (e) { /* fall through */ }
  const candidates = [
    path.join(process.env.HOME, '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'),
    '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright',
  ];
  for (const c of candidates) { try { return require(c); } catch (e) { /* next */ } }
  throw new Error('找不到 playwright 模块');
}

function findBrowserExecutable() {
  const base = path.join(process.env.HOME, '.cache/ms-playwright');
  const shells = fs.readdirSync(base).filter((d) => d.startsWith('chromium_headless_shell-')).sort();
  for (const d of shells.reverse()) {
    const p = path.join(base, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
    if (fs.existsSync(p)) return p;
  }
  const chromes = fs.readdirSync(base).filter((d) => d.startsWith('chromium-')).sort();
  for (const d of chromes.reverse()) {
    const p = path.join(base, d, 'chrome-linux', 'chrome');
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function refreshOracle() {
  const out = path.join(ROOT, 'work', 'oracle', 'case1');
  fs.mkdirSync(out, { recursive: true });
  const r = cp.spawnSync('python3', ['-I', path.join(ROOT, 'tools', 'ref_render.py'),
    path.join(ROOT, 'cases', 'case1'), out, '25600', '57000', '24001'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('Python 参考失败: ' + r.stderr);
  return out;
}

(async () => {
  const oracleDir = refreshOracle();
  const server = createServer(ROOT);
  await new Promise((res) => server.listen(PORT, '127.0.0.1', res));
  console.log('static server on ' + URL);

  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({
    headless: true,
    executablePath: findBrowserExecutable(),
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));

  try {
    await page.goto(URL, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.ReturnDesk && window.ReturnDesk.model, null, { timeout: 15000 });
    check(true, '页面加载且 ReturnDesk API 与模型就绪');

    // 元数据 chips
    const chips = await page.locator('#caseChips .chip').allInnerTexts();
    check(chips.some((t) => t.includes('48000')), '元数据含 48000Hz: ' + chips.join(' | '));
    check(chips.some((t) => t.includes('96000 帧')), '元数据含 96000 帧');
    check(chips.some((t) => t.includes('2 源 / 3 发送 / 3 返送')), '元数据含路由规模: ' + chips.some((t) => t.includes('2 源')));

    // 返送选项卡
    const tabs = await page.locator('.return-tab').allInnerTexts();
    check(tabs.length === 3 && tabs.some((t) => t.includes('guest-ear')) && tabs.some((t) => t.includes('host-ear')),
      '三个耳返选项卡: ' + tabs.map((t) => t.split('\n')[0]).join(','));
    check(await page.locator('.return-tab.active .rt-id').innerText() === 'program', '默认选中 program');

    // 切换 guest-ear，查询帧 25600（host-aux 渐变中点 gain=48；guest-dry=256）
    await page.locator('.return-tab', { hasText: 'guest-ear' }).click();
    await page.waitForFunction(() => window.ReturnDesk.state.returnId === 'guest-ear');
    await page.locator('#probeFrame').fill('25600');
    await page.locator('#probeGoBtn').click();
    await page.waitForFunction(() => document.getElementById('sumClipped').textContent === '6,775', null, { timeout: 5000 });
    check((await page.locator('#sumClipped').innerText()) === '6,775', 'guest-ear@25600 输出 = 6775（与 Python 参考一致）');
    check((await page.locator('#sumAcc').innerText()) === '1,734,320', 'guest-ear@25600 整数累加 acc = 1,734,320');
    // guest-ear 是给嘉宾的耳返：omit=["guest"] => 排除 guest 的全部发送(guest-dry 1 路)，
    // 保留 host 的两路（host-dry / host-aux）——正是 mix-minus「别在嘉宾耳返里听到自己」。
    const outBadges = await page.locator('#sendTableBody .pill.out').count();
    const inBadges = await page.locator('#sendTableBody .pill.in').count();
    check(outBadges === 1 && inBadges === 2, 'guest-ear 排除 guest 同源 1 路、纳入 host 两路（out=' + outBadges + ',in=' + inBadges + '）');
    const guestRow = page.locator('#sendTableBody tr', { hasText: 'guest-dry' });
    check((await guestRow.locator('.gain-cell').innerText()) === '256', 'guest-dry@25600 Q8 增益 256');
    check((await guestRow.locator('.pill.out').count()) === 1 &&
      await guestRow.evaluate((tr) => tr.classList.contains('row-excluded')), 'guest-dry 行标记同源排除并置灰');
    const hostAuxRow = page.locator('#sendTableBody tr', { hasText: 'host-aux' });
    check((await hostAuxRow.locator('.gain-cell').innerText()) === '48', 'host-aux@25600 渐变增益 48');
    check((await hostAuxRow.locator('.pill.in').count()) === 1 &&
      !(await hostAuxRow.evaluate((tr) => tr.classList.contains('row-excluded'))), 'host-aux 纳入 guest-ear 且不置灰');

    // 帧 24001：负数 floor 细节 host-aux=63
    await page.locator('#probeFrame').fill('24001');
    await page.locator('#probeGoBtn').click();
    await page.waitForTimeout(80);
    const inspect24001 = await page.evaluate(() => window.ReturnDesk.inspect(24001, 'guest-ear'));
    const ha = inspect24001.sends.find((s) => s.id === 'host-aux');
    check(ha.gain === 63, '帧24001 host-aux=63（floor(-32/3200) 向负取整）', 'got ' + ha.gain);
    check(inspect24001.clipped === 207, 'guest-ear@24001 clipped=207', 'got ' + inspect24001.clipped);

    // 切 host-ear @57000：guest-dry 零长跳到 192，输出 -3341
    await page.locator('.return-tab', { hasText: 'host-ear' }).click();
    await page.waitForFunction(() => window.ReturnDesk.state.returnId === 'host-ear');
    await page.locator('#probeFrame').fill('57000');
    await page.locator('#probeGoBtn').click();
    await page.waitForFunction(() => document.getElementById('sumClipped').textContent === '-3,341', null, { timeout: 5000 });
    check(true, 'host-ear@57000 输出 = -3341（零长事件当帧生效）');
    const gd = await page.evaluate(() => window.ReturnDesk.inspect(57000, 'host-ear').sends.find((s) => s.id === 'guest-dry'));
    check(gd.gain === 192 && gd.included === true, 'host-ear 仅纳入 guest-dry 且增益已跳 192');

    // 事件下拉含两条有效改动
    const optCount = await page.locator('#eventSelect option').count();
    check(optCount === 3, '事件下拉 = 占位 + 2 条生效改动（实际 ' + optCount + '）');
    await page.locator('#eventSelect').selectOption({ index: 1 });
    await page.waitForFunction(() => window.ReturnDesk.state.frame === 24000);
    check(true, '事件下拉跳转到 host-aux 起帧 24000');

    // 导出区间 [1000,5000) WAV 并与 Python 参考切片比对
    await page.locator('.return-tab', { hasText: 'guest-ear' }).click();
    await page.waitForFunction(() => window.ReturnDesk.state.returnId === 'guest-ear');
    await page.locator('#exportStart').fill('1000');
    await page.locator('#exportEnd').fill('5000');
    await page.locator('#exportStart').dispatchEvent('input');
    await page.locator('#exportEnd').dispatchEvent('input');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#exportBtn').click(),
    ]);
    const wavPath = '/tmp/rd-e2e-guest-ear-1000-5000.wav';
    await download.saveAs(wavPath);
    const wav = fs.readFileSync(wavPath);
    check(wav.slice(0, 4).toString() === 'RIFF' && wav.slice(8, 12).toString() === 'WAVE', '导出文件为 RIFF/WAVE');
    check(wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 48000 && wav.readUInt16LE(34) === 16,
      '导出 WAV 为 PCM16 单声道 48k');
    const dataLen = wav.readUInt32LE(40);
    check(dataLen === 4000 * 2 && wav.length === 44 + 8000, '导出 data 长度 = 4000 帧 × 2 字节');
    const oracleMix = fs.readFileSync(path.join(oracleDir, 'mix-guest-ear.s16le'));
    const slice = oracleMix.subarray(1000 * 2, 5000 * 2);
    const payload = wav.subarray(44);
    let byteDiff = 0;
    for (let i = 0; i < slice.length; i++) if (payload[i] !== slice[i]) byteDiff++;
    check(byteDiff === 0, '导出 [1000,5000) PCM 与 Python 参考整段切片逐字节一致', byteDiff + ' bytes differ');

    // 页面内区间一致性自检
    await page.locator('#parityBtn').click();
    await page.waitForSelector('#parityResult .parity-summary.ok', { timeout: 15000 });
    const parityText = await page.locator('#parityResult').innerText();
    check(/✅/.test(parityText) && /逐位一致/.test(parityText), '页面一致性自检全部通过');

    // 增益曲线标签页：图例 3 路，当前帧 24000 时 host-aux 增益 64（起帧旧值）
    await page.locator('.chart-tab[data-chart="gain"]').click();
    await page.waitForTimeout(200);
    const legendCount = await page.locator('#chartLegend .legend-item').count();
    check(legendCount === 3, '增益曲线图例列出 3 路发送（实际 ' + legendCount + '）');
    const legendGain = await page.locator('.legend-gain[data-gain="host-aux"]').innerText();
    check(legendGain === '64 Q8', '增益图例实时显示 host-aux@24000 = 64 Q8（实际 "' + legendGain + '"）');
    const gainCanvasOk = await page.evaluate(() => {
      const cv = document.getElementById('chartCanvas');
      const ctx = cv.getContext('2d');
      const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
      let drawn = 0;
      for (let i = 0; i < d.length; i += 4 * 37) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const colorful = Math.max(r, g, b) - Math.min(r, g, b) > 45; // 彩色曲线/标记
        const bright = r + g + b > 480;                              // 播放头/文字
        if (colorful || bright) drawn++;
      }
      return cv.width > 100 && drawn > 120;
    });
    check(gainCanvasOk, '增益曲线 Canvas 实际绘制了彩色内容');
    await page.screenshot({ path: '/tmp/rd-e2e-gain.png' });
    await page.locator('.chart-tab[data-chart="wave"]').click();

    // 试听：从帧 0 播放，AudioBuffer 即整段渲染；偏移起播
    await page.evaluate(() => window.ReturnDesk.seek(0));
    await page.waitForTimeout(50);
    await page.locator('#playToggle').click();
    await page.waitForFunction(() => window.ReturnDesk.state.audio.playing === true, null, { timeout: 5000 });
    // 播放头由 AudioContext 时钟 + rAF 驱动；无头环境偶尔启动较慢，轮询最多 4 秒
    let advanced = false;
    try {
      await page.waitForFunction(() => window.ReturnDesk.state.frame > 200, null, { timeout: 4000 });
      advanced = true;
    } catch (e) { advanced = false; }
    const playInfo = await page.evaluate(() => {
      const s = window.ReturnDesk.state;
      const a = s.audio;
      return {
        playing: a.playing,
        bufferLen: a.buffer ? a.buffer.length : (s.audioBuffers && [...s.audioBuffers.values()][0]?.length) || 0,
        frame: s.frame,
        hasSource: !!a.source,
        ctxState: a.ctx ? a.ctx.state : null,
        clock: a.ctx ? a.ctx.currentTime - a.startCtx : -1,
      };
    });
    check(playInfo.playing && playInfo.hasSource, '点击试听后 WebAudio 正在播放且有源节点');
    check(playInfo.bufferLen === 96000, '试听缓冲为整段 96000 帧渲染（中段起播=整段裁剪的结构保证）', 'len=' + playInfo.bufferLen);
    check(advanced && playInfo.frame > 0, '播放头帧随时间前进（frame=' + playInfo.frame + ', ctx=' + playInfo.ctxState + ', clockΔ=' + playInfo.clock.toFixed(2) + '）');
    // 缓冲样本与引擎整段渲染一致
    const bufSample = await page.evaluate(() => {
      const rid = window.ReturnDesk.state.returnId;
      const buf = window.ReturnDesk.state.audioBuffers.get(rid);
      return buf.getChannelData(0)[12345];
    });
    const engineSample = await page.evaluate(() => window.ReturnDesk.render('guest-ear', 12345, 12346)[0]);
    check(Math.abs(bufSample - engineSample / 32768) < 1e-6, 'AudioBuffer 样本 = 引擎整段渲染样本');
    await page.locator('#playToggle').click(); // 暂停
    await page.waitForFunction(() => window.ReturnDesk.state.audio.playing === false);
    check(true, '暂停按钮可停止播放');

    // 直接加载任务原始 ZIP（浏览器内 DecompressionStream 解包）
    await page.locator('#zipInput').setInputFiles(path.join(ROOT, 'samples', 'return-mix-cases.zip'));
    await page.waitForFunction(() =>
      window.ReturnDesk.model && document.querySelector('#caseChips .chip')?.textContent.includes('return-mix-cases.zip'),
      null, { timeout: 15000 });
    const zipTabs = await page.locator('.return-tab').count();
    check(zipTabs === 3, '浏览器直接加载 samples/return-mix-cases.zip 成功（ZIP 解压+案件编译）');
    const zipClip = await page.evaluate(() => window.ReturnDesk.inspect(57000, 'guest-ear').sends.find((s) => s.id === 'guest-dry').gain);
    check(zipClip === 192, 'ZIP 案件语义正确（guest-dry@57000=192）');

    // 主题切换 + 截图
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await page.screenshot({ path: '/tmp/rd-e2e-light.png', fullPage: true });
    await page.locator('#themeBtn').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.screenshot({ path: '/tmp/rd-e2e-dark.png', fullPage: true });
    check(true, '明暗主题切换并截图 /tmp/rd-e2e-light.png /tmp/rd-e2e-dark.png');

    // 移动端视口无横向溢出
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 2, '390px 窄屏无横向滚动溢出（overflow=' + overflow + '）');
    await page.screenshot({ path: '/tmp/rd-e2e-mobile.png', fullPage: true });

    check(errors.length === 0, '无控制台错误/页面异常' + (errors.length ? ': ' + errors.join(' || ') : ''));
  } catch (e) {
    check(false, 'E2E 执行异常: ' + e.message, e.stack);
    await page.screenshot({ path: '/tmp/rd-e2e-error.png', fullPage: true }).catch(() => {});
  } finally {
    await browser.close();
    server.close();
  }

  let failed = 0;
  for (const [ok, msg] of results) if (!ok) failed++;
  console.log('\n' + (failed === 0 ? 'ALL E2E PASSED (' + results.length + ')' : failed + ' / ' + results.length + ' FAILED'));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
