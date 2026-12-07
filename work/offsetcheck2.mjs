import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js';
const { chromium } = pw;
import path from 'node:path';
const url = 'file://' + path.resolve('dist/index.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await page.goto(url,{waitUntil:'load'}); await page.waitForTimeout(1100);
// set offset via DOM click without scrolling: use evaluate to click
await page.evaluate(() => {
  const row = document.querySelector('#offset-rows .offset-row');
  const btns = row.querySelectorAll('.mini-num[data-axis="x"] button');
  for (let k=0;k<3;k++) btns[1].click();
});
await page.waitForTimeout(600);
await page.evaluate(() => window.scrollTo(0,0));
await page.click('[data-mode="composite"]');
await page.waitForTimeout(300);
await page.screenshot({path:'work/i-offset-top.png'});
// click a plate in plates view
await page.click('[data-mode="plates"]');
await page.waitForTimeout(300);
await page.screenshot({path:'work/i-plates-offset.png'});
await browser.close();
