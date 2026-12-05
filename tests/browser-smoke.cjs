'use strict';
/**
 * 浏览器端到端冒烟 / 验收脚本（Playwright + 本机缓存 Chromium 1255）。
 * 覆盖：
 *  - 页面无 pageerror，内置案例自动加载，耳返切换与 DOM 审计
 *  - 任意帧探针（24000/24001 floor 拐点、57000 零长瞬切、guest 延时边界）
 *  - 与 Python oracle audit.json 在浏览器实跑引擎逐帧一致
 *  - UI 导出 WAV 下载并与 tests/fixtures 的 Python 产物逐字节一致
 *  - AudioContext 钩子抓到的试听缓冲 == 区间渲染（中段起播等价）
 *  - 页面「口径自检」按钮（AP1..AP5 浏览器内实跑）
 *  - ZIP 导入（deflate，js/zip.js + DecompressionStream）走通 AP1/AP2 全流程
 *  - 多文件导入
 *
 * 运行：先在仓库根目录起静态服务（python3 -m http.server 26510），再
 *   node tests/browser-smoke.cjs
 * 可用 QA_URL / PLAYWRIGHT_MODULE / PW_EXECUTABLE 覆盖。
 */
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const WORK = path.join(ROOT, 'work');
const DL = path.join(WORK, 'browser-downloads');
const SHOTS = path.join(WORK, 'qa-shots');
fs.mkdirSync(DL, { recursive: true });
fs.mkdirSync(SHOTS, { recursive: true });

const PW_CANDIDATES = [
  process.env.PLAYWRIGHT_MODULE,
  '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright',
  '/home/wendy/jianzhi/feedback-verify/bend-channel-score/node_modules/playwright',
  'playwright'
].filter(Boolean);
let chromium;
for (const candidate of PW_CANDIDATES) {
  try { ({ chromium } = require(candidate)); if (chromium) break; } catch (_) { /* next */ }
}
if (!chromium) throw new Error('未找到 playwright：设置 PLAYWRIGHT_MODULE 指向 playwright 模块路径');
const Mix = require(path.join(ROOT, 'js', 'mixer.js'));

const URL = process.env.QA_URL || 'http://127.0.0.1:26510/index.html';
const results = [];
function step(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { results.push({ name, ok: true }); console.log('PASS  ' + name); })
    .catch((err) => { results.push({ name, ok: false, error: String(err && err.stack || err) }); console.error('FAIL  ' + name + '\n' + (err && err.stack || err)); });
}

function readWavSamples(file) {
  return Array.from(Mix.parseWavPcm16(fs.readFileSync(file)).samples);
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 }, acceptDownloads: true });
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message + '\n' + (e.stack || '')));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  // 复刻校验器常用的 AudioContext 缓冲钩子
  await page.addInitScript(() => {
    const Orig = AudioContext.prototype.createBufferSource;
    AudioContext.prototype.createBufferSource = function () {
      const node = Orig.apply(this, arguments);
      const origStart = node.start;
      node.start = function () {
        const b = node.buffer;
        window.qaAudio = {
          rate: b.sampleRate, channels: b.numberOfChannels, frames: b.length,
          samples: Array.from(b.getChannelData(0).map((v) => Math.round(v * 32768))),
          ended: false
        };
        node.addEventListener('ended', () => { window.qaAudio.ended = true; });
        return origStart.apply(this, arguments);
      };
      return node;
    };
  });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => window.ReturnMixDesk && document.documentElement.dataset.mixDeskReady === '1', null, { timeout: 15000 });
  await page.waitForTimeout(400);

  await step('初始加载：内置案例 3 耳返 / 96000 帧，无 pageerror', async () => {
    const state = await page.evaluate(() => ({
      rids: window.ReturnMixDesk.desk.returns.map((r) => r.id),
      frames: window.ReturnMixDesk.desk.frames,
      sources: window.ReturnMixDesk.desk.sources.map((s) => s.id),
      sends: window.ReturnMixDesk.desk.sends.map((s) => s.id),
      badge: document.getElementById('caseBadge').textContent
    }));
    assert.deepEqual(state.rids, ['program', 'host-ear', 'guest-ear']);
    assert.equal(state.frames, 96000);
    assert.deepEqual(state.sources, ['host', 'guest']);
    assert.deepEqual(state.sends, ['host-dry', 'host-aux', 'guest-dry']);
    assert.match(state.badge, /内置案例/);
    assert.equal(await page.locator('#errorBanner').isHidden(), true);
    assert.deepEqual(pageErrors, [], 'pageerrors: ' + pageErrors.join(' | '));
    await page.screenshot({ path: path.join(SHOTS, '01-initial.png'), fullPage: true });
  });

  await step('帧探针 DOM：24000 增益 64、24001 floor 拐点 63、57000 瞬切 192、帧0 guest 轨外', async () => {
    const setFrame = async (n) => {
      await page.locator('#frameInput').fill(String(n));
      await page.locator('#frameInput').press('Tab');
      await page.waitForTimeout(60);
    };
    // 返回某发送行的各单元格文本（列：发送/源/Q8增益/倍率/取样帧/源样本/乘积）
    const sendCells = async (sid) => page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#sendAuditBody tr'))
        .find((r) => r.textContent.includes(id));
      return tr ? Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim()) : null;
    }, sid);
    const sourceCells = async (sid) => page.evaluate((id) => {
      const tr = Array.from(document.querySelectorAll('#sourceAuditBody tr'))
        .find((r) => r.textContent.includes(id));
      return tr ? Array.from(tr.querySelectorAll('td')).map((td) => td.textContent.trim()) : null;
    }, sid);

    await setFrame(24000);
    let aux = await sendCells('host-aux');
    assert.ok(aux, 'host-aux row missing');
    assert.equal(aux[2], '64', `host-aux@24000 gain cell=${aux[2]}`); // 起帧取旧增益

    await setFrame(24001);
    aux = await sendCells('host-aux');
    assert.equal(aux[2], '63', `host-aux@24001 gain cell=${aux[2]}（负向 floor）`);

    await setFrame(57000);
    const guest = await sendCells('guest-dry');
    assert.equal(guest[2], '192', `guest-dry@57000 gain cell=${guest[2]}（零长当帧生效）`);

    await setFrame(0);
    const g0 = await sourceCells('guest');
    assert.deepEqual(g0, ['guest', '12', '-12', '0', '轨外补零'], `guest@0 cells=${JSON.stringify(g0)}`);
    const h0 = await sourceCells('host');
    assert.equal(h0[4], '轨内取样', `host@0 status=${h0[4]}`);
  });

  await step('浏览器引擎 frameAudit 与 Python oracle 13 探针帧逐帧一致', async () => {
    const audit = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/real/audit.json'), 'utf8'));
    for (const pf of audit.probeFrames) {
      const js = await page.evaluate((n) => window.ReturnMixDesk.audit(n), pf.frame);
      assert.deepStrictEqual(js, pf, `frame ${pf.frame}`);
    }
  });

  await step('耳返切换：host-ear 排除 host 全部发送，帧24000 输出 -2858', async () => {
    await page.locator('#frameInput').fill('24000');
    await page.locator('#frameInput').press('Tab');
    await page.locator('button.return-tab[data-return="host-ear"]').click();
    await page.waitForTimeout(80);
    const sel = await page.locator('button.return-tab[data-return="host-ear"]').getAttribute('aria-selected');
    assert.equal(sel, 'true');
    const info = await page.locator('#returnInfo').textContent();
    assert.ok(info.includes('排除源 host'));
    assert.ok(info.includes('host-dry') && info.includes('host-aux'));
    const math = await page.locator('#returnAudit').textContent();
    assert.ok(math.includes('已排除（源 host 在 omit）'));
    const out = (await page.locator('.ra-output').first().textContent()).trim();
    assert.equal(out, '-2858', 'host-ear@24000 output ' + out);
    // 切回 program
    await page.locator('button.return-tab[data-return="program"]').click();
    await page.waitForTimeout(60);
  });

  await step('UI 导出真实区间 WAV 下载，与 Python 产物逐字节一致', async () => {
    async function exportRange(rid, a, b, fixtureName, outName) {
      await page.locator(`button.return-tab[data-return="${rid}"]`).click();
      await page.waitForTimeout(60);
      await page.locator('#rangeStart').fill(String(a));
      await page.locator('#rangeStart').press('Tab');
      await page.locator('#rangeEnd').fill(String(b));
      await page.locator('#rangeEnd').press('Tab');
      await page.waitForTimeout(80);
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 15000 }),
        page.locator('#btnExportWav').click()
      ]);
      const outPath = path.join(DL, outName);
      await download.saveAs(outPath);
      const got = fs.readFileSync(outPath);
      const want = fs.readFileSync(path.join(ROOT, 'tests/fixtures/real', fixtureName));
      assert.ok(got.equals(want), `${fixtureName}: downloaded ${got.length} bytes vs oracle ${want.length}`);
      const status = await page.locator('#exportStatus').textContent();
      assert.ok(status.includes('已导出'), status);
      return outPath;
    }
    await exportRange('program', 23990, 24010, 'program_23990_24010.wav', 'program-23990-24010.wav');
    await exportRange('guest-ear', 56990, 57010, 'guest-ear_56990_57010.wav', 'guest-ear-56990-57010.wav');
  });

  await step('试听钩子：从帧 95990 起播的缓冲 == 区间渲染（10 帧）', async () => {
    await page.locator('button.return-tab[data-return="program"]').click();
    await page.locator('#frameInput').fill('95990');
    await page.locator('#frameInput').press('Tab');
    await page.waitForTimeout(80);
    await page.locator('#btnPlay').click();
    await page.waitForFunction(() => window.qaAudio && window.qaAudio.ended === true, null, { timeout: 10000 });
    const qa = await page.evaluate(() => window.qaAudio);
    assert.equal(qa.rate, 48000);
    assert.equal(qa.channels, 1);
    assert.equal(qa.frames, 10);
    const want = Array.from(await page.evaluate(() => Array.from(window.ReturnMixDesk.renderRange('program', 95990, 96000))));
    assert.deepEqual(qa.samples, want);
    const preview = await page.evaluate(() => ({
      start: window.ReturnMixDesk.lastPreview.start,
      end: window.ReturnMixDesk.lastPreview.end,
      samples: Array.from(window.ReturnMixDesk.lastPreview.samples)
    }));
    assert.deepEqual(preview.samples, want);
    assert.equal(preview.start, 95990);
    assert.equal(preview.end, 96000);
  });

  await step('页面口径自检按钮：AP1–AP5 浏览器内全部逐位一致', async () => {
    await page.locator('#btnSelfCheck').click();
    await page.waitForFunction(() => {
      const t = document.getElementById('selfCheckStatus').textContent;
      return t.includes('全部逐位一致');
    }, null, { timeout: 10000 });
    const failCount = await page.locator('#selfCheckList li.sc-fail').count();
    assert.equal(failCount, 0);
    const status = await page.locator('#statusBar').textContent();
    assert.ok(status.includes('全部逐位一致'), status);
    await page.screenshot({ path: path.join(SHOTS, '02-selfcheck.png'), fullPage: true });
  });

  await step('ZIP 导入 AP1（deflate）：UI 导出 [0,7) = 12,16,24,8,12,16,20', async () => {
    await page.locator('#zipInput').setInputFiles(path.join(WORK, 'browser-cases/ap1-delay.zip'));
    await page.waitForFunction(() => window.ReturnMixDesk.desk && window.ReturnMixDesk.desk.frames === 7, null, { timeout: 10000 });
    assert.equal(await page.locator('#errorBanner').isHidden(), true);
    const tabs = await page.locator('.return-tab').count();
    assert.equal(tabs, 1);
    await page.evaluate(() => window.ReturnMixDesk.setFrame(0));
    const audit0 = await page.evaluate(() => window.ReturnMixDesk.audit(0));
    assert.deepEqual(audit0.sources.map((s) => [s.id, s.sourceIndex, s.sample, s.outOfRange]),
      [['a', -2, 0, true], ['b', 2, 12, false]]);
    await page.locator('#rangeStart').fill('0');
    await page.locator('#rangeEnd').fill('7');
    await page.locator('#rangeEnd').press('Tab');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#btnExportWav').click()
    ]);
    const outPath = path.join(DL, 'ap1-ui-export.wav');
    await download.saveAs(outPath);
    assert.deepEqual(readWavSamples(outPath), [12, 16, 24, 8, 12, 16, 20]);
    await page.screenshot({ path: path.join(SHOTS, '03-ap1.png'), fullPage: true });
  });

  await step('ZIP 导入 AP2：[6,10) 导出与起播缓冲均为 32,0,-32,-64；排除耳返全零', async () => {
    await page.locator('#zipInput').setInputFiles(path.join(WORK, 'browser-cases/ap2-ramp.zip'));
    await page.waitForFunction(() => window.ReturnMixDesk.desk && window.ReturnMixDesk.desk.frames === 10, null, { timeout: 10000 });
    // 导出 [6,10)
    await page.locator('#rangeStart').fill('6');
    await page.locator('#rangeEnd').fill('10');
    await page.locator('#rangeEnd').press('Tab');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#btnExportWav').click()
    ]);
    const wavPath = path.join(DL, 'ap2-ui-export-6-10.wav');
    await download.saveAs(wavPath);
    assert.deepEqual(readWavSamples(wavPath), [32, 0, -32, -64]);
    // 从中段帧 6 起播：播放器缓冲必须正是这 4 个样本
    await page.locator('#frameInput').fill('6');
    await page.locator('#frameInput').press('Tab');
    await page.waitForTimeout(80);
    await page.locator('#btnPlay').click();
    await page.waitForFunction(() => window.qaAudio && window.qaAudio.ended === true && window.qaAudio.frames === 4, null, { timeout: 10000 });
    const qa = await page.evaluate(() => window.qaAudio);
    assert.deepEqual(qa.samples, [32, 0, -32, -64]);
    // 切到排除该物理源的 mute 耳返，同区间导出全 0
    await page.locator('button.return-tab[data-return="mute"]').click();
    await page.waitForTimeout(60);
    const [dl2] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.locator('#btnExportWav').click()
    ]);
    const mutePath = path.join(DL, 'ap2-mute-6-10.wav');
    await dl2.saveAs(mutePath);
    assert.deepEqual(readWavSamples(mutePath), [0, 0, 0, 0]);
    await page.screenshot({ path: path.join(SHOTS, '04-ap2-mute.png'), fullPage: true });
  });

  await step('多文件导入（case.json + 两个 WAV）', async () => {
    await page.locator('#filesInput').setInputFiles([
      path.join(WORK, 'browser-cases/ap1-files/case.json'),
      path.join(WORK, 'browser-cases/ap1-files/a.wav'),
      path.join(WORK, 'browser-cases/ap1-files/b.wav')
    ]);
    await page.waitForFunction(() => window.ReturnMixDesk.desk && window.ReturnMixDesk.desk.frames === 7 &&
      document.getElementById('caseBadge').textContent.includes('文件'), null, { timeout: 10000 });
    assert.equal(await page.locator('#errorBanner').isHidden(), true);
  });

  await step('控制台无未捕获错误', async () => {
    assert.deepEqual(pageErrors, [], 'pageerror: ' + pageErrors.join(' | '));
    const interesting = consoleErrors.filter((t) => !/Failed to load resource|favicon/i.test(t));
    assert.deepEqual(interesting, [], 'console.error: ' + interesting.join(' | '));
  });

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  console.log('\n================ browser-smoke 结果 ================');
  console.log(`总计 ${results.length} 步，通过 ${results.length - failed.length}，失败 ${failed.length}`);
  if (failed.length) {
    for (const f of failed) console.log('FAILED STEP:', f.name, '\n', f.error);
    process.exit(1);
  }
  console.log('全部浏览器 E2E 步骤通过；截图在 work/qa-shots/，下载在 work/browser-downloads/');
}

main().catch((err) => { console.error(err); process.exit(1); });
