'use strict';
/* file:// 直开冒烟：不经过 HTTP，验证拖放/选择 ZIP 与多选 WAV+JSON 两条离线路径，
 * 并导出与黄金文件逐字节一致的 WAV。运行：node tools/file_smoke.cjs */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
let chromium;
try { ({ chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright')); }
catch { ({ chromium } = require('playwright')); }

const ROOT = path.join(__dirname, '..');
const EXE = path.join(process.env.HOME, '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome');
const FILE_URL = 'file://' + path.join(ROOT, 'index.html');
const ZIP = path.join(ROOT, 'samples', 'hum-phase-cases.zip');
const EXTRACTED = path.join(ROOT, 'work', 'untrusted', 'hum-phase-cases');
const GOLDEN = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sample-expected.wav'));

async function main() {
  const browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(EXE) ? EXE : undefined });
  const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(FILE_URL, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    const readyInitial = await page.getAttribute('body', 'data-case-ready');
    console.log('file:// initial data-case-ready =', readyInitial);
    assert.equal(readyInitial, '0'); // file:// 不自动 fetch 样例

    // 路径 A：直接选 ZIP
    await page.setInputFiles('#fileInput', ZIP);
    await page.waitForFunction(() => document.body.dataset.caseReady === '1', { timeout: 15000 });
    const st = await page.evaluate(() => window.__hum.getState());
    assert.equal(st.n, 8000);
    assert.equal(st.segments[0].status, 'ok');
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.click('#exportBtn'),
    ]);
    const zipOut = await dl.path();
    assert.ok(fs.readFileSync(zipOut).equals(GOLDEN), 'file:// zip export mismatch');
    console.log('file:// ZIP path export MATCH golden');

    // 路径 B：多选解压后的 transfer.wav + reference.json
    await page.setInputFiles('#fileInput', [
      path.join(EXTRACTED, 'transfer.wav'),
      path.join(EXTRACTED, 'reference.json'),
    ]);
    await page.waitForFunction(() => {
      const s = window.__hum.getState();
      return s.ready && s.sourceName.includes('transfer.wav');
    }, { timeout: 15000 });
    const st2 = await page.evaluate(() => window.__hum.getState());
    assert.equal(st2.segments[0].status, 'ok');
    assert.deepEqual(st2.segments[0].beta.map((x) => Math.round(x * 1e6) / 1e6), [500, 2, 0, 0, 1]);
    const [dl2] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.click('#exportBtn'),
    ]);
    const wavOut = await dl2.path();
    assert.ok(fs.readFileSync(wavOut).equals(GOLDEN), 'file:// multi-file export mismatch');
    console.log('file:// multi WAV+JSON path export MATCH golden');

    assert.deepEqual(errors, []);
    console.log('FILE SMOKE PASSED');
  } finally {
    await browser.close();
  }
}
main().catch((e) => { console.error('FILE SMOKE FAILED:', e); process.exit(1); });
