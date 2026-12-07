import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js';
const { chromium } = pw;
import path from 'node:path';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errs=[]; page.on('pageerror',e=>errs.push(e.message)); page.on('console',m=>{if(m.type()==='error')errs.push(m.text())});
await page.goto('file://' + path.resolve('dist/index.html'), { waitUntil:'load' });
await page.waitForTimeout(1100);
// keyboard gap navigation
await page.keyboard.press('ArrowDown');
await page.waitForTimeout(200);
const sel = await page.evaluate(() => document.querySelector('#gap-table tr[data-focus="1"] td:nth-child(2)')?.textContent);
// wheel zoom
const box = await page.locator('#viewer').boundingBox();
await page.mouse.move(box.x+box.width/2, box.y+box.height/2);
await page.mouse.wheel(0,-200);
await page.waitForTimeout(200);
const zoomTag = await page.textContent('#tag-zoom');
// click to lock
await page.mouse.click(box.x+box.width/2, box.y+box.height/2);
await page.waitForTimeout(200);
const locked = await page.textContent('#loupe-note');
// apply worst offsets button
await page.click('#offset-apply-worst');
await page.waitForTimeout(500);
const meta = (await page.textContent('#offset-meta')).replace(/\s+/g,' ').trim();
const gaps = await page.textContent('#m-gaps');
await page.click('[data-mode="gaps"]'); await page.waitForTimeout(300);
await page.screenshot({path:'work/final-gaps.png'});
// reset
await page.click('#offset-reset'); await page.waitForTimeout(500);
console.log({sel, zoomTag, locked, meta, gaps, errs});
await browser.close();
