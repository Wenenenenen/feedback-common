// 发布闸门端到端核验：版次横幅、摘要核验、0 条失败、重试留份数
import { createRequire } from 'node:module';
const require = createRequire('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/');
const { chromium } = require('playwright');
import { strict as assert } from 'node:assert';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173';
const TEAL = 'rgb(0, 128, 128)', NAVY = 'rgb(0, 0, 128)', RED = 'rgb(185, 28, 28)';

let passed = 0;
async function check(name, fn) {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    await fn(page);
    passed++;
    console.log('PASS  ' + name);
  } finally {
    await browser.close();
  }
}
async function settled(page) {
  await page.waitForFunction(() => document.getElementById('status').textContent !== '待核验');
}
async function calc(page) {
  await page.click('#confirm');
  await page.waitForFunction(() => document.getElementById('result').textContent !== '');
}

await check('干净 v2：横幅显示版次，打开即核验通过，按 v2 费率/颜色核算', async page => {
  await page.goto(BASE + '/v2');
  assert.equal(await page.textContent('#banner'), '当前版次：v2');
  await settled(page);
  assert.match(await page.textContent('#status'), /核验通过/);
  assert.equal(await page.getAttribute('#banner', 'data-state'), 'ok');
  await calc(page);
  assert.equal(await page.textContent('#result'), 'v2 / 27'); // 3 份 × 9
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#result')).color), TEAL);
});

await check('干净 v1：按 v1 费率/颜色核算（7、navy）', async page => {
  await page.goto(BASE + '/v1');
  await settled(page);
  assert.match(await page.textContent('#status'), /核验通过/);
  await calc(page);
  assert.equal(await page.textContent('#result'), 'v1 / 21'); // 3 份 × 7
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#result')).color), NAVY);
});

for (const [fixture, badFile] of [['script', 'rate.js'], ['style', 'ink.css']]) {
  await check(`串版 ${fixture}：点名问题文件 ${badFile}，核算结果为 0 条且无金额`, async page => {
    await page.goto(BASE + '/v2?fixture=' + fixture);
    assert.equal(await page.textContent('#banner'), '当前版次：v2'); // 版次入口仍然是 v2
    await settled(page);
    const status = await page.textContent('#status');
    assert.match(status, /核验失败/);
    assert.ok(status.includes(badFile), '状态应点名 ' + badFile + '，实际：' + status);
    assert.equal(await page.getAttribute('#banner', 'data-state'), 'bad');
    await calc(page);
    assert.equal(await page.textContent('#result'), '成功 0 条');
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#result')).color), RED);
  });
}

await check('串版 both：两项文件都被点名，成功 0 条', async page => {
  await page.goto(BASE + '/v2?fixture=both');
  await settled(page);
  const status = await page.textContent('#status');
  assert.ok(status.includes('rate.js') && status.includes('ink.css'), status);
  await calc(page);
  assert.equal(await page.textContent('#result'), '成功 0 条');
});

await check('旧金额不得冒充：先在干净 v2 算出 27，再进串版页必须清零为 0 条', async page => {
  await page.goto(BASE + '/v2');
  await settled(page);
  await calc(page);
  assert.equal(await page.textContent('#result'), 'v2 / 27');
  await page.goto(BASE + '/v2?fixture=script');
  await settled(page);
  await calc(page);
  assert.equal(await page.textContent('#result'), '成功 0 条');
  assert.ok(!(await page.textContent('#result')).includes('27'));
});

await check('本版重试保留份数；分发修正后按当版费率与颜色重新核算', async page => {
  // 串版页录入 12 份并失败
  await page.goto(BASE + '/v2?fixture=both');
  await settled(page);
  await page.fill('#qty', '12');
  await calc(page);
  assert.equal(await page.textContent('#result'), '成功 0 条');
  // 本版重试（整页刷新），份数保留
  await page.click('#retry');
  await page.waitForLoadState('networkidle');
  await settled(page);
  assert.equal(await page.inputValue('#qty'), '12');
  assert.match(await page.textContent('#status'), /核验失败/);
  // 分发修正：回到同版干净入口，份数仍在，按 v2 费率/颜色核算
  await page.goto(BASE + '/v2');
  await settled(page);
  assert.equal(await page.inputValue('#qty'), '12');
  await calc(page);
  assert.equal(await page.textContent('#result'), 'v2 / 108'); // 12 × 9
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#result')).color), TEAL);
  assert.match(await page.textContent('#status'), /核验通过/);
});

await check('链接式重试同样保留份数，并在修正后核算成功', async page => {
  await page.goto(BASE + '/v2?fixture=script');
  await settled(page);
  await page.fill('#qty', '8');
  await calc(page);
  assert.equal(await page.textContent('#result'), '成功 0 条');
  await page.click('a[href="/v2"]');
  await page.waitForLoadState('networkidle');
  await settled(page);
  assert.equal(await page.inputValue('#qty'), '8');
  await calc(page);
  assert.equal(await page.textContent('#result'), 'v2 / 72'); // 8 × 9
});

await check('服务端串版机制：v2 资源带 mix 参数时实际下发 v1 字节（核验依据成立）', async () => {
  const mixedRate = await (await fetch(BASE + '/v2/rate.js?mix=1')).text();
  const v1Rate = await (await fetch(BASE + '/v1/rate.js')).text();
  const v2Rate = await (await fetch(BASE + '/v2/rate.js')).text();
  assert.equal(mixedRate, v1Rate);
  assert.notEqual(mixedRate, v2Rate);
});

console.log('\n全部通过：' + passed + ' 项');
