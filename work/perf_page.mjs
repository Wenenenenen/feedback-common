import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js';
const { chromium } = pw;
import path from 'node:path';
import fs from 'node:fs';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto('file://' + path.resolve('dist/index.html'), { waitUntil: 'load' });
await page.waitForTimeout(900);
// 用自定义文件载入 worst512，走真实 UI 计算路径
const worst = fs.readFileSync('tests/fixtures/worst512.json','utf8');
await page.evaluate(async (text) => {
  const dt = new DataTransfer();
  dt.items.add(new File([text], 'worst512.json', { type: 'application/json' }));
  const input = document.getElementById('file-input');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}, worst);
await page.waitForTimeout(3500);
const state = await page.evaluate(() => ({
  run: document.getElementById('runstate-text').textContent,
  regions: document.getElementById('m-regions').textContent,
  trapped: document.getElementById('m-trapped').textContent,
  gaps: document.getElementById('m-gaps').textContent,
  timing: document.getElementById('metric-timing').textContent,
}));
console.log(state);
await page.screenshot({ path: 'work/i-worst.png' });
await browser.close();
