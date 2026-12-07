import pw from '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright/index.js';
const { chromium } = pw;
import path from 'node:path';
import fs from 'node:fs';
const url = 'file://' + path.resolve('dist/index.html');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'dark' });
const errors=[]; page.on('pageerror',e=>errors.push(e.message));
await page.goto(url,{waitUntil:'load'}); await page.waitForTimeout(1200);
await page.screenshot({path:'work/i-dark.png'});
// mobile dark
await page.setViewportSize({width:400,height:900});
await page.waitForTimeout(500);
await page.screenshot({path:'work/i-mobile-dark.png'});
console.log('dark errors',errors);

// perf: inject worst case into the running page's engine via dynamic import of built module scope is not exposed;
// measure separately by evaluating a fresh module import from dist is not possible (single-file).
// Instead use page.evaluate with Function constructed from the embedded script? Skip; Node perf already measured.
await browser.close();
