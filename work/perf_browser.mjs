import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js';
const { chromium } = pw;
import path from 'node:path';
const url = 'file://' + path.resolve('dist/index.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors=[]; page.on('pageerror',e=>errors.push(e.message));
await page.goto(url,{waitUntil:'load'}); await page.waitForTimeout(1000);
const res = await page.evaluate(async () => {
  // 利用页面已加载的引擎：从 dist 内联脚本无法直接取用，改用 index.html 模块版本（dist 同时写入了模块版本）
  return null;
});
console.log('note: use module version for perf');
console.log(errors);
await browser.close();
