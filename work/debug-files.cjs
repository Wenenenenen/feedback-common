const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
const path = require('path');
const ROOT = '/home/wendy/jianzhi/feedback-tasks/mix-minus-return-desk';
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.on('pageerror', e => console.log('PAGEERROR:', e.message, '\nSTACK:', (e.stack||'').split('\n').slice(0,6).join('\n')));
  page.on('console', m => { if (m.type()==='error') console.log('CONSOLE:', m.text()); });
  await page.goto('http://127.0.0.1:26510/index.html', { waitUntil: 'load' });
  await page.waitForFunction(() => window.ReturnMixDesk && document.documentElement.dataset.mixDeskReady==='1');
  // 先导入 AP2 zip（复现 smoke 顺序）
  await page.locator('#zipInput').setInputFiles(path.join(ROOT,'work/browser-cases/ap2-ramp.zip'));
  await page.waitForFunction(() => window.ReturnMixDesk.desk.frames === 10);
  console.log('after ap2 zip badge:', await page.locator('#caseBadge').textContent());
  // 多文件导入 ap1-files
  await page.locator('#filesInput').setInputFiles([
    path.join(ROOT,'work/browser-cases/ap1-files/case.json'),
    path.join(ROOT,'work/browser-cases/ap1-files/a.wav'),
    path.join(ROOT,'work/browser-cases/ap1-files/b.wav')
  ]);
  await page.waitForTimeout(1500);
  const info = await page.evaluate(() => ({
    badge: document.getElementById('caseBadge').textContent,
    bannerHidden: document.getElementById('errorBanner').hidden,
    banner: document.getElementById('errorText').textContent,
    frames: window.ReturnMixDesk.desk && window.ReturnMixDesk.desk.frames,
    inputFiles: document.getElementById('filesInput').files.length
  }));
  console.log('after multi-file:', JSON.stringify(info, null, 2));
  await page.screenshot({ path: path.join(ROOT,'work/qa-shots/debug-files.png'), fullPage: true });
  await browser.close();
})().catch(e => { console.error('SCRIPT', e); process.exit(1); });
