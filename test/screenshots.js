/* 截图：node test/screenshots.js */
const path = require('path');
const fs = require('fs');
const { chromium } = require(path.join(process.env.HOME,
  '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));

const root = path.join(__dirname, '..');
const shotDir = path.join(root, 'test', 'shots');
fs.rmSync(shotDir, { recursive: true, force: true });
fs.mkdirSync(shotDir, { recursive: true });

const SAMPLE = {
  events: [
    { actor: 2, seq: 1, after: [] },
    { actor: 1, seq: 2, after: [[2, 1]] },
    { actor: 1, seq: 1, after: [] },
    { actor: 2, seq: 2, after: [] }
  ],
  caps: { 1: 2, 2: 1 },
  queries: [[[1, 1], [2, 1]], [[2, 1], [1, 2]], [[1, 1], [1, 1]], [[1, 2], [2, 2]], 'bad']
};

(async () => {
  const browser = await chromium.launch();
  for (const theme of ['light', 'dark']) {
    for (const [name, w, h] of [['desktop', 1280, 1400], ['phone', 390, 1500]]) {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      await page.goto('file://' + path.join(root, 'index.html'));
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.locator('#json-input').fill(JSON.stringify(SAMPLE));
      await page.locator('#btn-parse').click();
      await page.waitForSelector('#sec-lanes canvas');
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(shotDir, theme + '-' + name + '.png'), fullPage: true });
      await page.close();
    }
  }
  // 拒收态 + 依赖链面板各一张（桌面浅色）
  const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } });
  await page.goto('file://' + path.join(root, 'index.html'));
  await page.locator('#json-input').fill(JSON.stringify({
    events: [{ actor: 1, seq: 1, after: [[3, 1]] }], caps: {}, queries: []
  }));
  await page.locator('#btn-parse').click();
  await page.waitForTimeout(100);
  await page.screenshot({ path: path.join(shotDir, 'reject.png'), fullPage: true });
  await page.close();

  const page2 = await browser.newPage({ viewport: { width: 1280, height: 1400 } });
  await page2.goto('file://' + path.join(root, 'index.html'));
  await page2.locator('#json-input').fill(JSON.stringify({
    events: [
      { actor: 1, seq: 1 }, { actor: 1, seq: 2, after: [[2, 3]] }, { actor: 1, seq: 3 },
      { actor: 2, seq: 1 }, { actor: 2, seq: 2 }, { actor: 2, seq: 3 }
    ],
    caps: { 1: 3, 2: 1 },
    queries: [[[1, 2], [2, 3]]]
  }));
  await page2.locator('#btn-parse').click();
  await page2.locator('.first-cut').click();
  await page2.waitForSelector('.chain-panel');
  await page2.waitForTimeout(150);
  await page2.screenshot({ path: path.join(shotDir, 'chain.png'), fullPage: true });
  await page2.close();

  await browser.close();
  console.log('截图已写入', shotDir);
})();
