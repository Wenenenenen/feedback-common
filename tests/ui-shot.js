/* ui-shot.js — 生成若干状态截图供视觉检查（输出到 /tmp/intra-shots）。 */
'use strict';
const fs = require('fs');
const path = require('path');
let playwright;
try { playwright = require('playwright'); }
catch { playwright = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright'); }

const ROOT = path.resolve(__dirname, '..');
const OUT = '/tmp/intra-shots';
fs.mkdirSync(OUT, { recursive: true });

function findChromium() {
  const base = path.join(process.env.HOME || '/home/wendy', '.cache', 'ms-playwright');
  const dirs = fs.readdirSync(base).filter((d) => d.startsWith('chromium-') && !d.includes('headless'))
    .map((d) => path.join(base, d, 'chrome-linux', 'chrome')).filter((p) => fs.existsSync(p)).sort();
  return dirs[dirs.length - 1];
}

(async () => {
  const browser = await playwright.chromium.launch({ headless: true, executablePath: findChromium(), args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
  await page.waitForFunction(() => window.IntraLab && window.IntraLab.getReport() && window.IntraLab.getReport().blocks.length === 256);
  await new Promise((r) => setTimeout(r, 600));

  await page.screenshot({ path: path.join(OUT, '01-default-rec.png') });
  await page.evaluate(() => window.IntraLab.selectBlock(1, 1));
  await new Promise((r) => setTimeout(r, 300));
  await page.screenshot({ path: path.join(OUT, '02-inspector-block11.png') });

  await page.evaluate(() => window.IntraLab.setView('diff'));
  await new Promise((r) => setTimeout(r, 300));
  await page.screenshot({ path: path.join(OUT, '03-diff.png') });

  await page.evaluate(() => window.IntraLab.setView('cascade'));
  await page.evaluate(() => window.IntraLab.setQP(26));
  await page.waitForFunction(() => window.IntraLab.getReport().qp === 26);
  await new Promise((r) => setTimeout(r, 300));
  await page.screenshot({ path: path.join(OUT, '04-cascade-qp26.png'), fullPage: false });

  // 整页长截图（默认状态）
  await page.evaluate(() => window.IntraLab.setQP(22));
  await page.waitForFunction(() => window.IntraLab.getReport().qp === 22);
  await page.evaluate(() => window.IntraLab.setView('rec'));
  await page.evaluate(() => window.IntraLab.selectBlock(10, 2));
  await new Promise((r) => setTimeout(r, 400));
  await page.screenshot({ path: path.join(OUT, '05-fullpage.png'), fullPage: true });

  // 512 满额视图
  const bigB64 = fs.readFileSync(path.join(ROOT, 'tests/fixtures/cases/case512_perf/input.pgm')).toString('base64');
  const bigCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/cases/case512_perf/config.json'), 'utf8'));
  await page.evaluate((b64) => window.IntraLab.loadPgmBytes(window.IntraPGM.decodeBase64(b64), 'big.pgm'), bigB64);
  await page.waitForFunction(() => window.IntraLab.getReport().width === 512);
  await page.evaluate((c) => window.IntraLab.loadConfigObject(c), bigCfg);
  await page.waitForFunction(() => window.IntraLab.getReport().blocks.length === 16384);
  await new Promise((r) => setTimeout(r, 500));
  await page.evaluate(() => { document.getElementById('chkMode').checked = false; document.getElementById('chkZ').checked = false; document.getElementById('chkRef').checked = false; document.getElementById('chkMode').dispatchEvent(new Event('change')); });
  await page.screenshot({ path: path.join(OUT, '06-512.png') });

  console.log('shots in', OUT, 'pageerrors:', errs);
  await browser.close();
})();
