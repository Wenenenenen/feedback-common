const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
const path = require('path');
const ROOT = '/home/wendy/jianzhi/feedback-tasks/mix-minus-return-desk';
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  // 1) file:// 直接打开
  const p1 = await browser.newPage({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const errs = [];
  p1.on('pageerror', e => errs.push(e.message));
  await p1.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
  await p1.waitForFunction(() => window.ReturnMixDesk && document.documentElement.dataset.mixDeskReady === '1', null, { timeout: 10000 });
  const fileState = await p1.evaluate(() => ({ frames: window.ReturnMixDesk.desk.frames, tabs: document.querySelectorAll('.return-tab').length, selfcheck: window.ReturnMixDesk.runSelfCheck().ok }));
  console.log('file:// state:', JSON.stringify(fileState), 'pageerrors:', errs);
  await p1.close();
  // 2) 手机宽度横向溢出检查（HTTP）
  const p2 = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await p2.goto('http://127.0.0.1:26510/index.html', { waitUntil: 'load' });
  await p2.waitForFunction(() => document.documentElement.dataset.mixDeskReady === '1');
  await p2.waitForTimeout(500);
  const m = await p2.evaluate(() => ({
    scrollW: document.documentElement.scrollWidth,
    clientW: document.documentElement.clientWidth,
    bodyScrollW: document.body.scrollWidth,
    overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth
  }));
  console.log('mobile 390:', JSON.stringify(m));
  await p2.screenshot({ path: path.join(ROOT, 'work/qa-shots/05-mobile-390.png'), fullPage: false });
  await p2.close();
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
