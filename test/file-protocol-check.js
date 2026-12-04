/* 验证 file:// 直接打开时的内置样例兜底（不依赖静态服务器） */
'use strict';
const path = require('node:path');
const { chromium } = require('playwright');

const REPO = path.join(__dirname, '..');
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('file://' + path.join(REPO, 'index.html'), { waitUntil: 'load' });
  await page.waitForFunction(() => window.TideApp && window.TideApp.ready === true, null, { timeout: 15000 });
  const st = await page.evaluate(() => window.TideApp.getState());
  console.log('source =', st.source);
  console.log('size =', st.width + 'x' + st.height, 'E =', JSON.stringify(st.inflow));
  // 画布应有非背景像素（光栅已绘制）
  const nonBlank = await page.evaluate(() => {
    const c = document.querySelector('#map-canvas');
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let colored = 0;
    for (let i = 0; i < d.length; i += 4 * 97) {
      if (Math.abs(d[i] - 231) > 12 || Math.abs(d[i + 1] - 236) > 12 || Math.abs(d[i + 2] - 241) > 12) colored++;
    }
    return colored;
  });
  console.log('colored samples =', nonBlank);
  const ok = st.width === 3 && st.height === 3 && JSON.stringify(st.inflow) === '[0,1,3,1,1,4,2,2,5]' && nonBlank > 50 && errors.length === 0;
  console.log(errors.length ? 'page errors: ' + errors.join(' | ') : 'no page errors');
  await page.screenshot({ path: '/tmp/tide-shots/08-file-protocol.png' });
  await browser.close();
  if (!ok) { console.error('FILE-PROTOCOL CHECK FAILED'); process.exit(1); }
  console.log('file:// 兜底检查通过');
})().catch((e) => { console.error(e); process.exit(1); });
