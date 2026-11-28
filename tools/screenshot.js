'use strict';
/* 截图脚本：node tools/screenshot.js [输出目录] */
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(
  require('os').homedir(),
  '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));
const FILE_URL = 'file://' + path.join(__dirname, '..', 'index.html');
const outDir = process.argv[2] || '/tmp/ortho-shots';
fs.mkdirSync(outDir, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  for (const scheme of ['dark', 'light']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: scheme });
    await page.goto(FILE_URL);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(outDir, `page-${scheme}.png`), fullPage: true });
    // 悬停到一格
    const layout = await page.evaluate(() => {
      const z = Number(document.getElementById('zoom').value);
      const canvas = document.getElementById('grid');
      const cssW = parseFloat(canvas.style.width);
      const W = Number(document.getElementById('inputW').value);
      return { z, gut: cssW - W * z - 4, W, H: Number(document.getElementById('inputH').value) };
    });
    const box = await page.locator('#grid').boundingBox();
    const x = 1, y = 2;
    await page.mouse.move(box.x + layout.gut + x * layout.z + layout.z / 2,
      box.y + layout.gut + y * layout.z + layout.z / 2);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(outDir, `hover-${scheme}.png`), fullPage: false });
    await page.close();
  }
  // 无解两种场景
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(FILE_URL);
  await page.waitForTimeout(300);
  const wit = { row_sums: [1, 1, 1, 1], column_sums: [1, 1, 1, 1], locked_black: [], locked_white: [] };
  for (let y = 0; y < 3; y++) for (let x = 2; x < 4; x++) wit.locked_white.push([x, y]);
  fs.writeFileSync(path.join(outDir, 'witness.json'), JSON.stringify(wit));
  await page.locator('#fileInput').setInputFiles(path.join(outDir, 'witness.json'));
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, 'page-witness.png'), fullPage: true });
  const bad = { row_sums: [0, 2, 1], column_sums: [1, 1, 1], locked_black: [[0, 0]], locked_white: [] };
  fs.writeFileSync(path.join(outDir, 'bad.json'), JSON.stringify(bad));
  await page.locator('#fileInput').setInputFiles(path.join(outDir, 'bad.json'));
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, 'page-direct.png'), fullPage: true });
  // 收敛视图：160x160 fit
  const dense = { row_sums: new Array(160).fill(80), column_sums: new Array(160).fill(80), locked_black: [], locked_white: [] };
  fs.writeFileSync(path.join(outDir, 'dense.json'), JSON.stringify(dense));
  await page.locator('#fileInput').setInputFiles(path.join(outDir, 'dense.json'));
  await page.waitForTimeout(800);
  await page.locator('#btnFit').click();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, 'page-dense.png'), fullPage: false });
  await browser.close();
  console.log('saved to ' + outDir);
})();
