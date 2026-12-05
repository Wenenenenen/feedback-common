const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('PAGEERROR: ' + e.message + '\n' + (e.stack||'')));
  page.on('console', m => { if (m.type()==='error') errs.push('CONSOLE: ' + m.text()); });
  page.on('requestfailed', r => errs.push('REQFAIL: ' + r.url() + ' ' + (r.failure()&&r.failure().errorText)));
  await page.goto('http://127.0.0.1:26510/index.html', { waitUntil: 'load', timeout: 20000 });
  await page.waitForTimeout(2500);
  const info = await page.evaluate(() => ({
    hasMix: !!window.ReturnMix, hasZip: !!window.ReturnZip, hasData: !!window.RETURN_MIX_CASE,
    hasDesk: !!window.ReturnMixDesk, ready: document.documentElement.dataset.mixDeskReady,
    status: document.getElementById('statusBar') && document.getElementById('statusBar').textContent,
    bannerHidden: document.getElementById('errorBanner') && document.getElementById('errorBanner').hidden,
    bannerText: document.getElementById('errorText') && document.getElementById('errorText').textContent,
    tabs: document.querySelectorAll('.return-tab').length,
    bodyLen: document.body.innerHTML.length
  }));
  console.log(JSON.stringify(info, null, 2));
  console.log('--- errors ---');
  console.log(errs.join('\n') || '(none)');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
