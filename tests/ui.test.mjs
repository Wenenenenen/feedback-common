// 浏览器端到端：真实 Chromium + Playwright，经 HTTP 服务打开页面。
// 覆盖：自动载入示例、状态与码表读数、单帧 tie 追溯、边界切换、
//       选区半开区间、整轨/选区 PCM32 下载并与 Python oracle 夹具逐码核对、
//       ZIP 导入入口、主题/帮助、全程无页面错误。
// 无 Playwright 或浏览器时自动跳过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const Wav = require(path.join(ROOT, 'src', 'wav.js'));
const EXPECTED = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'expected', 'case-expected.json'), 'utf8'));
const SAMPLE_ZIP = path.join(ROOT, 'samples', 'crossover-cases.zip');

let chromium = null;
try {
  const pwPath = path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'playwright');
  chromium = require(pwPath).chromium;
} catch { /* 未安装则跳过 */ }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.zip': 'application/zip', '.wav': 'audio/wav', '.png': 'image/png', '.svg': 'image/svg+xml',
};

function serve() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split('?')[0]);
      const target = path.normalize(path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath));
      if (!target.startsWith(ROOT) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
      }
      res.writeHead(200, { 'content-type': MIME[path.extname(target)] || 'application/octet-stream' });
      fs.createReadStream(target).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function withPage(fn) {
  const { server, port } = await serve();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  try {
    await page.goto(`http://127.0.0.1:${port}/index.html`);
    await fn(page, port, errors);
    assert.deepEqual(errors, [], `页面错误: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }
}

const skip = chromium ? false : 'playwright/Chromium 不可用';

async function waitDone(page) {
  await page.waitForFunction(
    () => /^已完成/.test(document.getElementById('statusText').textContent),
    null, { timeout: 30000 }
  );
  await page.waitForFunction(() => window.CrossoverDesk && window.CrossoverDesk.ready, null, { timeout: 10000 });
}

async function waitForCell(page, n, cls, val) {
  await page.waitForFunction(({ n, cls, val }) => {
    const el = document.querySelector(`tr[data-frame="${n}"] td.${cls}`);
    return !!el && el.textContent.trim() === val;
  }, { n, cls, val }, { timeout: 15000 });
}

test('页面自动载入示例：码表 / 追溯 / 边界切换与 oracle 一致', { skip }, async () => {
  await withPage(async (page) => {
    await waitDone(page);
    const state0 = await page.evaluate(() => window.CrossoverDesk.getState());
    assert.equal(state0.N, 12000);
    assert.equal(state0.boundary, 'zero');

    // 案例信息与对齐卡
    const info = await page.textContent('#caseInfo');
    assert.match(info, /desk\.wav/);
    assert.match(info, /12,000 帧/);
    const align = await page.textContent('#alignInfo');
    assert.match(align, /D=?\s*2|>2<|2 帧/);

    // 默认选区为整轨；表格首页渲染 200 行
    const rowCount = await page.locator('#codeTbody tr[data-frame]').count();
    assert.equal(rowCount, 200);

    // 帧 1（zero）手算值：low=525 mid=-525 high=0 sum=0(dry)
    const cell = (n, cls) => page.locator(`tr[data-frame="${n}"] td.${cls}`).first().textContent();
    assert.equal((await cell(1, 'col-low')).trim(), '525');
    assert.equal((await cell(1, 'col-mid')).trim(), '-525');
    assert.equal((await cell(1, 'col-high')).trim(), '0');
    assert.equal((await cell(1, 'col-sum')).trim(), '0');
    // 帧 9 是低路负 tie：-1554.5 -> -1555
    assert.equal((await cell(9, 'col-low')).trim(), '-1555');

    // 单帧追溯面板显示未舍入值与 tie 判定
    await page.fill('#inspectFrame', '9');
    await page.locator('#inspectFrame').press('Enter');
    await page.waitForSelector('#inspectBody .trace-block.low .tie-tag');
    const inspect = await page.textContent('#inspectBody');
    assert.match(inspect, /-1554\.500000/);
    assert.match(inspect, /精确半整数/);
    assert.match(inspect, /-1555/);

    // 切换 loop 边界：帧 0 的合计 = x[-2] = -2691，低 = -2597
    await page.check('input[name=boundary][value=loop]');
    await waitForCell(page, 0, 'col-sum', '-2691');
    assert.equal((await cell(0, 'col-low')).trim(), '-2597');
    assert.equal((await cell(0, 'col-high')).trim(), '77');
    // 切回 zero
    await page.check('input[name=boundary][value=zero]');
    await waitForCell(page, 0, 'col-sum', '0');

    // 帮助对话框与主题切换不报错
    await page.click('#btnHelp');
    await page.waitForSelector('#helpDialog[open]');
    await page.click('dialog#helpDialog .help-head .btn');
    await page.waitForFunction(() => !document.getElementById('helpDialog').open, null, { timeout: 5000 });
    await page.click('#themeToggle');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 3000 });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await page.click('#themeToggle');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 });
  });
});

test('半开选区 [100,250)：表格逐码等于整轨同位置，选区导出与 oracle 切片一致', { skip }, async () => {
  await withPage(async (page) => {
    await waitDone(page);
    await page.fill('#selA', '100');
    await page.fill('#selB', '250');
    await page.locator('#selB').press('Enter');
    await page.waitForFunction(() => {
      const rows = document.querySelectorAll('#codeTbody tr[data-frame]');
      return rows.length > 0 && document.querySelector('#codeTbody tr[data-frame="249"]');
    }, null, { timeout: 10000 });
    const st = await page.evaluate(() => window.CrossoverDesk.getState());
    assert.deepEqual(st.sel, { a: 100, b: 250 });
    assert.equal(await page.textContent('#selCount'), '150 帧');

    // 抽几个码与 Python 夹具比对
    for (const [n, key] of [[100, 'low'], [123, 'mid'], [249, 'high'], [200, 'low']]) {
      const got = await page.locator(`tr[data-frame="${n}"] td.col-${key}`).first().textContent();
      assert.equal(Number(got.trim()), EXPECTED.boundaries.zero[key][n], `frame ${n} ${key}`);
    }

    // 一致性面板
    const checks = await page.textContent('#checkList');
    assert.match(checks, /全部 12,000 帧一致/);
    assert.match(checks, /150 帧，0 帧/);

    // 选区范围导出中 M
    await page.check('input[name=scope][value=sel]');
    const [dlSel] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.click('#btnExportMid'),
    ]);
    const selPath = await dlSel.path();
    const selWav = Wav.parsePcm32Wav(fs.readFileSync(selPath));
    assert.equal(selWav.frames, 150);
    assert.equal(selWav.sampleRate, 48000);
    assert.equal(selWav.bitsPerSample, 32);
    assert.deepEqual(Array.from(selWav.samples), EXPECTED.boundaries.zero.mid.slice(100, 250));
    assert.match(dlSel.suggestedFilename(), /desk\.zero\.mid\.sel-100-250\.pcm32\.wav/);

    // 独立重算比对按钮
    await page.click('#btnReverify');
    await page.waitForFunction(() => /^✓/.test(document.getElementById('reverifyResult').textContent), null, { timeout: 30000 });
  });
});

test('整轨一键导出三条 PCM32 与 Python oracle 逐码一致；ZIP 导入入口可用', { skip }, async () => {
  await withPage(async (page) => {
    await waitDone(page);
    // 默认 scope=full。用事件收集器等待“一键导出三条”的三个下载
    // （waitForEvent 会把同一事件广播给所有等待者，不能连挂三个）。
    const downloads = [];
    page.on('download', (d) => downloads.push(d));
    const threeDownloads = new Promise((resolve, reject) => {
      const t0 = Date.now();
      const tick = () => {
        if (downloads.length >= 3) return resolve();
        if (Date.now() - t0 > 20000) return reject(new Error(`只收到 ${downloads.length} 个下载`));
        setTimeout(tick, 100);
      };
      tick();
    });
    await page.click('#btnExportAll');
    await threeDownloads;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xover-ui-'));
    const byCh = {};
    for (const d of downloads.slice(0, 3)) {
      const name = d.suggestedFilename();
      const p = path.join(tmp, name);
      await d.saveAs(p);
      const w = Wav.parsePcm32Wav(fs.readFileSync(p));
      const ch = name.includes('.low.') ? 'low' : name.includes('.mid.') ? 'mid' : 'high';
      assert.ok(!byCh[ch], `通道重复或文件名映射错误: ${name}`);
      byCh[ch] = w;
      assert.equal(w.frames, 12000);
      assert.equal(w.bitsPerSample, 32);
      assert.match(name, /^desk\.(zero|loop)\.(low|mid|high)\.pcm32\.wav$/);
    }
    for (const ch of ['low', 'mid', 'high']) {
      assert.deepEqual(Array.from(byCh[ch].samples), EXPECTED.boundaries.zero[ch], `full export ${ch}`);
    }

    // 通过文件输入重新导入同一个 ZIP（走真实导入入口）
    await page.setInputFiles('#zipInput', SAMPLE_ZIP);
    await waitDone(page);
    assert.equal(await page.evaluate(() => window.CrossoverDesk.getState().N), 12000);
    const info = await page.textContent('#caseInfo');
    assert.match(info, /crossover-cases\.zip/);
  });
});

test('试听可启动且不产生页面错误（WebAudio 节点运行）', { skip }, async () => {
  await withPage(async (page) => {
    await waitDone(page);
    await page.fill('#selA', '0');
    await page.fill('#selB', '4800'); // 0.1s
    await page.locator('#selB').press('Enter');
    await page.click('#btnPlay');
    await page.waitForFunction(() => /播放中/.test(document.getElementById('playState').textContent), null, { timeout: 5000 });
    const audioRunning = await page.evaluate(() => {
      // 页面内 AudioContext 状态可通过按钮状态间接确认；这里检查播放按钮已切换
      return document.getElementById('btnStop').disabled === false;
    });
    assert.equal(audioRunning, true);
    await page.waitForTimeout(120);
    await page.click('#btnStop');
    assert.equal(await page.locator('#btnStop').isDisabled(), true);
  });
});
