// 浏览器端到端验证（Playwright + 本机 Chromium）
// 用法：node test/browser-check.mjs
// 自动启动 tools/serve.mjs，验证：样例自动加载、网格解码、点格查包号、
// 时间拖看与等时刻边界、频道/页选择、12 万条导入性能与跳看一致性、
// 丢包/纠错面板、下载内容、移动端布局、无页面错误。
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8141;
const BASE = `http://localhost:${PORT}`;
const results = [];
const check = (name, cond, extra = '') => {
  results.push({ name, ok: !!cond, extra: String(extra) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
};

function loadPlaywright() {
  try { return require('playwright'); } catch { /* fall through */ }
  const candidates = [
    '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright',
    '/usr/lib/node_modules/playwright',
    '/usr/local/lib/node_modules/playwright'
  ];
  for (const p of candidates) {
    try { if (existsSync(p)) return require(p); } catch { /* next */ }
  }
  throw new Error('找不到 playwright 模块');
}
const { chromium } = loadPlaywright();
const { generateFixture } = require(join(root, 'tools', 'gen-fixture.js'));

// ---------- 启动静态服务器 ----------
const server = spawn(process.execPath, [join(root, 'tools', 'serve.mjs'), String(PORT)], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe']
});
let serverLog = '';
server.stdout.on('data', d => { serverLog += d.toString(); });
server.stderr.on('data', d => { serverLog += d.toString(); });
await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('server start timeout: ' + serverLog)), 15000);
  const iv = setInterval(() => {
    if (serverLog.includes('LISTEN')) { clearInterval(iv); clearTimeout(t); resolve(); }
  }, 80);
});

let browser;
try {
  browser = await chromium.launch({ headless: true });
  const errors = [];
  const consoleErrors = [];
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  page.on('pageerror', e => errors.push('PAGEERROR ' + (e.stack || e.message)));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push('CONSOLE ' + m.text()); });

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.VenueReelApp && window.VenueReelApp.getSnapshot().loaded, null, { timeout: 10000 });
  await page.waitForSelector('#grid .cell', { count: 960 });

  // ---------- 1. 样例自动加载与解码 ----------
  const snap0 = await page.evaluate(() => window.VenueReelApp.getSnapshot());
  check('样例自动加载 2 条', snap0.total === 2, `total=${snap0.total} source=${snap0.sourceName}`);
  const row0 = await page.evaluate(() =>
    [...document.querySelectorAll('#grid .cell')].slice(0, 40).map(c => c.textContent).join(''));
  check('样例页 0x41 第0行 = ABC+37空格', row0 === 'ABC' + ' '.repeat(37), JSON.stringify(row0.slice(0, 6)) + ` len=${row0.length}`);
  const cell00Pkt = await page.getAttribute('.cell[data-r="0"][data-c="0"]', 'data-pkt');
  check('样例 (0,0) 最后写入包号=1', cell00Pkt === '1', `data-pkt=${cell00Pkt}`);
  const cellRow1 = await page.getAttribute('.cell[data-r="1"][data-c="0"]', 'data-pkt');
  check('样例未写行 (1,0) 包号为空', cellRow1 === '', `data-pkt=${JSON.stringify(cellRow1)}`);
  check('样例统计无丢包', snap0.stats.dropped === 0, JSON.stringify(snap0.stats));

  // ---------- 2. 点格查包号 ----------
  await page.click('.cell[data-r="0"][data-c="0"]');
  await page.waitForFunction(() => document.getElementById('insText').textContent.includes('#1'));
  const insText = await page.textContent('#insText');
  check('点击格子显示最后写入包号 #1', insText.includes('#1') && insText.includes('A'), insText.replace(/\s+/g, ' ').slice(0, 120));

  // ---------- 3. 拖到 T=0：清页后包号为空 ----------
  await page.$eval('#timeSlider', el => { el.value = '0'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForFunction(() => window.VenueReelApp.getTime() === 0);
  await page.waitForFunction(() => document.querySelector('.cell[data-r="0"][data-c="0"]').dataset.pkt === '');
  const insAt0 = await page.textContent('#insText');
  check('拖看 T=0 清页后该格包号为空', insAt0.includes('空') && !insAt0.includes('#1'), insAt0.replace(/\s+/g, ' ').slice(0, 120));
  const row0At0 = await page.evaluate(() =>
    [...document.querySelectorAll('#grid .cell')].slice(0, 40).map(c => c.textContent).join(''));
  check('T=0 第0行全空格', row0At0 === ' '.repeat(40));

  // 精确时间输入回到 20
  await page.fill('#timeInput', '20');
  await page.dispatchEvent('#timeInput', 'change');
  await page.waitForFunction(() => window.VenueReelApp.getTime() === 20);
  const snap20 = await page.evaluate(() => window.VenueReelApp.getSnapshot());
  check('时间输入 T=20 恢复 ABC', snap20.rows[0] === 'ABC' + ' '.repeat(37));

  // ---------- 4. 频道切换（空频道）与页选择 ----------
  await page.click('.ch-btn[data-channel="1"]');
  await page.waitForFunction(() => window.VenueReelApp.getChannel() === 1);
  const snapCh1 = await page.evaluate(() => window.VenueReelApp.getSnapshot());
  check('切到频道1：无记录、当前页为空、网格全空格',
    snapCh1.currentPage === null && snapCh1.rows.every(r => r === ' '.repeat(40)),
    `currentPage=${snapCh1.currentPage}`);
  const titleCh1 = await page.textContent('#screenTitle');
  check('标题显示频道 1', titleCh1.includes('频道 1'), titleCh1);

  await page.click('.ch-btn[data-channel="0"]');
  await page.waitForFunction(() => window.VenueReelApp.getChannel() === 0);
  await page.selectOption('#pageSelect', '65');
  await page.waitForFunction(() => window.VenueReelApp.getSnapshot().viewPagePinned === 65);
  const titleP41 = await page.textContent('#screenTitle');
  check('页下拉选择 65 -> 标题 P41', titleP41.includes('P41') && titleP41.includes('65'), titleP41);

  await page.fill('#pageInput', '100');
  await page.click('#pageGoBtn');
  await page.waitForFunction(() => window.VenueReelApp.getSnapshot().viewPagePinned === 100);
  const titleP64 = await page.textContent('#screenTitle');
  check('页输入十进制 100 -> P64 空页', titleP64.includes('P64'), titleP64);
  const snapP100 = await page.evaluate(() => window.VenueReelApp.getSnapshot());
  check('未写入页 100 全空格且包号全空',
    snapP100.rows.every(r => r === ' '.repeat(40)) &&
    snapP100.lastPkt.flat().every(p => p === null));

  await page.click('#pageFollowBtn');
  await page.waitForFunction(() => window.VenueReelApp.getSnapshot().viewPagePinned === null);
  check('恢复跟随当前页 -> 回到 P41', (await page.textContent('#screenTitle')).includes('P41'));

  // ---------- 5. 下载当前页字符 ----------
  const downloadPromise = page.waitForEvent('download');
  await page.click('#downloadBtn');
  const download = await downloadPromise;
  const dlPath = join('/tmp', 'venue-browser-sample.txt');
  await download.saveAs(dlPath);
  const dlText = readFileSync(dlPath, 'utf8');
  const expectedText = snap20.rows.join('\n');
  check('下载文件名含频道/页/时刻', /venue-m0-p41-t20\.txt/.test(download.suggestedFilename()), download.suggestedFilename());
  check('下载内容=当前页 24×40 文本', dlText === expectedText, `lines=${dlText.split('\n').length} first=${JSON.stringify(dlText.split('\n')[0].slice(0, 5))}`);

  // ---------- 6. 面板切换与统计 ----------
  await page.click('#tabStats');
  await page.waitForSelector('#statsGrid .stat-card');
  const statsText = await page.textContent('#pane-stats');
  check('统计面板显示记录数与演算规则', statsText.includes('120') === false && statsText.includes('奇校验') && statsText.includes('24×40'),
    statsText.replace(/\s+/g, ' ').slice(0, 160));
  await page.click('#tabCorr');
  await page.waitForSelector('#corrList .empty-note');
  check('样例无纠错时显示空态', (await page.textContent('#corrList')).includes('没有触发单比特纠错'));
  await page.click('#tabDrops');
  await page.waitForSelector('#dropList .empty-note');
  check('样例无丢包时显示空态', (await page.textContent('#dropList')).includes('没有符合条件的丢包'));

  await page.screenshot({ path: '/tmp/venue-shot-sample.png', fullPage: false });

  // ---------- 7. 导入 12 万条生成夹具 ----------
  const big = generateFixture({ count: 120000, seed: 20261208 });
  const bigJson = JSON.stringify(big);
  const tGen = Date.now();
  await page.setInputFiles('#fileInput', {
    name: 'venue-pages-120k.json',
    mimeType: 'application/json',
    buffer: Buffer.from(bigJson)
  });
  await page.waitForFunction(() => {
    const s = window.VenueReelApp.getSnapshot();
    return s.loaded && s.total === 120000;
  }, null, { timeout: 60000 });
  const loadMs = Date.now() - tGen; // 含 JSON 序列化+传输+编译+首演
  const bigSnap = await page.evaluate(() => window.VenueReelApp.getSnapshot());
  check('12 万条导入成功', bigSnap.total === 120000, `stats=${JSON.stringify(bigSnap.stats)} 端到端 ${loadMs}ms`);
  check('大数据集存在丢包与纠错', bigSnap.stats.dropped > 500 && bigSnap.stats.correctedPackets > 1000,
    `dropped=${bigSnap.stats.dropped} corrPkts=${bigSnap.stats.correctedPackets} corrNib=${bigSnap.stats.correctedNibbles}`);

  // 浏览器内跳看一致性：随机时刻 Session 视图 vs 独立 replayTo 前缀
  const consistency = await page.evaluate(() => {
    const E = window.VenueReelApp.engine || window.VenueReel;
    const app = window.VenueReelApp;
    const ds = app.getDataset();
    const bad = [];
    const times = [];
    for (let i = 0; i < 12; i++) times.push(ds.uniqueMs[Math.floor(Math.random() * ds.uniqueMs.length)]);
    times.push(ds.uniqueMs[0], ds.uniqueMs[ds.uniqueMs.length - 1]);
    let maxSeekMs = 0;
    for (const t of times) {
      const t0 = performance.now();
      const snap = app.seekTime(t);
      maxSeekMs = Math.max(maxSeekMs, performance.now() - t0);
      const k = E.boundaryAtTime(ds.msSorted, t);
      const fresh = E.replayTo(ds, k);
      const view = E.resolveView(fresh, snap.channel, snap.viewPagePinned);
      const expected = E.pageToText(view.chars);
      const got = snap.rows.join('\n');
      if (got !== expected) bad.push({ t, channel: snap.channel, pinned: snap.viewPagePinned });
    }
    return { bad, maxSeekMs };
  });
  check('浏览器内 14 次跳看与 replayTo 严格一致', consistency.bad.length === 0,
    `mismatch=${JSON.stringify(consistency.bad)} maxSeek=${consistency.maxSeekMs.toFixed(1)}ms`);

  // 网格仍为 960 格且可点
  const cellCount = await page.locator('#grid .cell').count();
  check('网格保持 960 格', cellCount === 960, `count=${cellCount}`);
  const writtenSel = await page.evaluate(() => {
    const c = document.querySelector('#grid .cell[data-pkt]:not([data-pkt=""])');
    if (!c) return null;
    c.click();
    return { r: c.dataset.r, c: c.dataset.c, pkt: c.dataset.pkt };
  });
  check('大数据集可点到有包号的格子', !!writtenSel, JSON.stringify(writtenSel));
  if (writtenSel) {
    await page.waitForFunction(p => document.getElementById('insText').textContent.includes('#' + p), writtenSel.pkt);
    const it = await page.textContent('#insText');
    check('点格检查显示对应包号', it.includes('#' + writtenSel.pkt), it.replace(/\s+/g, ' ').slice(0, 140));
  }

  // 丢包面板渲染与筛选
  await page.click('#tabDrops');
  await page.waitForFunction(() => document.querySelectorAll('#dropList .drop-row').length > 0, null, { timeout: 10000 });
  const dropRows = await page.locator('#dropList .drop-row').count();
  const filterOpts = await page.locator('#dropFilter option').count();
  check('丢包列表渲染（首屏 200 条）且原因筛选齐全', dropRows === 200 && filterOpts > 2, `rows=${dropRows} filterOpts=${filterOpts}`);
  const firstDropPkt = await page.getAttribute('#dropList .drop-row:first-child', 'data-pkt');
  await page.click('#dropList .drop-row:first-child');
  await page.waitForFunction(p => window.VenueReelApp.getTime() === window.VenueReelApp.getDataset().events[p].ms, firstDropPkt);
  check('点击丢包行定位到该包时刻', true, `pkt=#${firstDropPkt}`);

  // 纠错面板
  await page.click('#tabCorr');
  await page.waitForFunction(() => document.querySelectorAll('#corrList .corr-row').length > 0, null, { timeout: 10000 });
  const corrRows = await page.locator('#corrList .corr-row').count();
  check('纠错记录列表渲染', corrRows === 200, `rows=${corrRows}`);

  await page.screenshot({ path: '/tmp/venue-shot-big.png', fullPage: false });

  // 下载大数据集当前页（内容形状）
  const dl2Promise = page.waitForEvent('download');
  await page.click('#downloadBtn');
  const dl2 = await dl2Promise;
  const dl2Path = '/tmp/venue-browser-big.txt';
  await dl2.saveAs(dl2Path);
  const dl2Text = readFileSync(dl2Path, 'utf8');
  check('大数据集下载仍是 24×40 文本', dl2Text.split('\n').length === 24 && dl2Text.split('\n').every(l => l.length === 40),
    `bytes=${dl2Text.length}`);

  // ---------- 8. 播放按钮不报错且能推进 ----------
  await page.click('#tabDrops'); // 回到主视图无关；先点网格区域
  await page.evaluate(() => window.VenueReelApp.seekTime(0));
  await page.click('#playBtn');
  await page.waitForTimeout(350);
  const playing = await page.evaluate(() => {
    const btn = document.getElementById('playBtn');
    return { icon: btn.textContent, t: window.VenueReelApp.getTime() };
  });
  await page.click('#playBtn'); // 暂停
  check('播放推进时间且按钮切换图标', playing.icon === '⏸' && playing.t > 0, JSON.stringify(playing));

  // ---------- 9. 移动端布局 ----------
  const mob = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobErrors = [];
  mob.on('pageerror', e => mobErrors.push(e.message));
  await mob.goto(BASE + '/', { waitUntil: 'networkidle' });
  await mob.waitForFunction(() => window.VenueReelApp && window.VenueReelApp.getSnapshot().loaded);
  await mob.waitForTimeout(400);
  const overflow = await mob.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
    gridScrollable: document.getElementById('gridScroll').scrollWidth > document.getElementById('gridScroll').clientWidth
  }));
  await mob.screenshot({ path: '/tmp/venue-shot-mobile.png', fullPage: false });
  check('移动端页面无整体横向溢出（网格内部滚动）', overflow.scrollW <= overflow.innerW + 2, JSON.stringify(overflow));
  check('移动端无页面错误', mobErrors.length === 0, mobErrors.join(';'));
  await mob.close();

  // ---------- 10. 错误收集 ----------
  check('桌面端无 pageerror', errors.length === 0, errors.slice(0, 3).join(' || '));
  check('桌面端无 console error', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' || '));

  await page.close();
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}

const failed = results.filter(r => !r.ok);
console.log(`\n==== browser-check: ${results.length - failed.length}/${results.length} passed ====`);
process.exit(failed.length ? 1 : 0);
