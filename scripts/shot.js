#!/usr/bin/env node
/* Screenshot the built page with Playwright. */
'use strict';
const path = require('path');
const { chromium } = require('playwright');

(async () => {
  const file = 'file://' + path.resolve(__dirname, '..', 'dist', 'index.html');
  const browser = await chromium.launch();
  const errors = [];
  for (const [name, vp, scheme] of [
    ['desktop', { width: 1280, height: 1000 }, 'light'],
    ['desktop-dark', { width: 1280, height: 1000 }, 'dark'],
    ['phone', { width: 390, height: 900 }, 'light'],
  ]) {
    const ctx = await browser.newContext({ viewport: vp, colorScheme: scheme, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(name + ': ' + m.text()); });
    page.on('pageerror', (e) => errors.push(name + ' pageerror: ' + e.message));
    await page.goto(file);
    await page.waitForTimeout(900);
    await page.screenshot({ path: path.join(__dirname, '..', '.shots', name + '.png'), fullPage: true });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    console.log(name, 'h-overflow', overflow);
    await ctx.close();
  }
  await browser.close();
  console.log(errors.length ? errors.join('\n') : 'no console errors');
})();
