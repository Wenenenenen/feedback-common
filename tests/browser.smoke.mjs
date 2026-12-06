'use strict';
// 浏览器端冒烟测试：用 Playwright 驱动真实页面，验证装载、查询、区间、导出与控制台错误。
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.HOME + '/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
import { pathToFileURL } from 'node:url';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pageUrl = pathToFileURL(join(here, '..', 'index.html')).href;
const errors = [];
const results = [];
const check = (name, cond, extra = '') => {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 980 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

await page.goto(pageUrl);
// 载入内置样例
await page.click('#sampleBtn');
await page.waitForSelector('#workspace:not([hidden])');
await page.waitForTimeout(150);

// 统计瓦片
check('截止拍瓦片', (await page.textContent('#tileUntil')).trim() === '20');
check('阈值瓦片', (await page.textContent('#tileThreshold')).trim() === '3');
check('角色数瓦片', (await page.textContent('#tileActors')).trim() === '3');
check('事件数瓦片', (await page.textContent('#tileEvents')).trim() === '4');

// 曲线存在
const polyCount = await page.locator('#chart polyline').count();
check('折线数量=角色数', polyCount === 3, `got ${polyCount}`);
const rectCount = await page.locator('#chart rect').count();
check('嘲讽带与目标轨已绘制', rectCount >= 2, `rects=${rectCount}`);

// 查询拍 t=0：目标 id1
await page.fill('#tickInput', '0');
await page.dispatchEvent('#tickInput', 'change');
await page.waitForTimeout(50);
let meta = await page.textContent('#queryMeta');
check('t0 目标为 #1', meta.includes('#1'), meta.trim());

// t=5：换到 id2
await page.fill('#tickInput', '5');
await page.dispatchEvent('#tickInput', 'change');
await page.waitForTimeout(50);
meta = await page.textContent('#queryMeta');
check('t5 换到 #2（阈值）', meta.includes('#2') && meta.includes('分数领先换人'), meta.trim());

// t=11：嘲讽强制 id3
await page.fill('#tickInput', '11');
await page.dispatchEvent('#tickInput', 'change');
await page.waitForTimeout(50);
meta = await page.textContent('#queryMeta');
check('t11 嘲讽强制 #3', meta.includes('#3') && meta.includes('嘲讽强制'), meta.trim());

// 分数表行数=角色数，且 t11 id2 分数 = 23
const rowCount = await page.locator('#scoreTable tbody tr').count();
check('分数表行数=3', rowCount === 3);
const scoreTexts = await page.locator('#scoreTable tbody tr td:nth-child(2)').allTextContents();
check('t11 分数含 23（id2=1+2*11）', scoreTexts.map((s) => s.trim()).includes('23'), scoreTexts.join(','));

// t13：嘲讽到期，旧目标 id3，id2 领先 27 ≥ 3 → id2
await page.fill('#tickInput', '13');
await page.dispatchEvent('#tickInput', 'change');
await page.waitForTimeout(50);
meta = await page.textContent('#queryMeta');
check('t13 到期后换 #2', meta.includes('#2'), meta.trim());

// 区间表
const ivRows = await page.locator('#intervalTable tbody tr').count();
check('合并区间 4 段', ivRows === 4, `got ${ivRows}`);
const ivFirst = await page.locator('#intervalTable tbody tr').first().allTextContents();
check('首段 [0,5) last=4 目标#1', ivFirst.join(' ').replace(/\s+/g, ' ').includes('4'));

// 导出
await page.click('#exportBtn');
await page.waitForSelector('#modalBack.show');
const exportTxt = await page.inputValue('#exportText');
const exported = JSON.parse(exportTxt);
check('导出含 intervalConvention', exported.intervalConvention.includes('半开'));
check('导出区间数=4', exported.intervalCount === 4);
check('导出末段 last=20（含截止拍）', exported.intervals.at(-1).last === '20');
check('导出末段 end=21（半开）', exported.intervals.at(-1).end === '21');
check('导出留空目标为 null 或不存在留空段', exported.intervals.every((x) => x.target === null || /^\d+$/.test(x.target)));
await page.click('#modalClose');

// 逐拍按钮
await page.click('#nextTick');
const inputVal = await page.inputValue('#tickInput');
check('+1 拍按钮', inputVal === '14');
await page.click('#prevTick');
check('−1 拍按钮', (await page.inputValue('#tickInput')) === '13');

// 切换点跳转
await page.click('#prevChange');
check('上一切换点跳到 t10', (await page.inputValue('#tickInput')) === '10');

// 大拍数与负分：直接在页面上下文跑引擎，验证 BigInt 端到端
const bigOk = await page.evaluate(() => {
  const raw = parseBigJSON(JSON.stringify({
    until: 1000000000000, threshold: 7, actors: [1, 2],
    events: [
      { op: 'set', at: 0, id: 1, score: 1000000000000, rate: 1, enabled: true },
      { op: 'set', at: 0, id: 2, score: -1000000000000, rate: 2, enabled: true },
    ],
  }));
  const eng = new Engine(raw);
  return {
    score: eng.scoreAt(1000000000000n, 0).toString(),
    last: eng.mergedIntervals().at(-1).last.toString(),
  };
});
check('页面内 10^12 BigInt 精确', bigOk.score === '2000000000000' && bigOk.last === '1000000000000', JSON.stringify(bigOk));

// 错误输入
const bad = page.waitForSelector('#errBox.show');
await page.setInputFiles('#fileInput', {
  name: 'bad.json',
  mimeType: 'application/json',
  buffer: Buffer.from('{"until":5,"threshold":0,"actors":[1],"events":[]}'),
});
await bad;
const errText = await page.textContent('#errBox');
check('非法 threshold 报错', errText.includes('正整数'), errText.trim());

// 截图：浅色
await page.click('#sampleBtn');
await page.waitForTimeout(100);
await page.screenshot({ path: join(here, 'shot-light.png'), fullPage: false });
// 深色
await page.click('#themeBtn');
await page.waitForTimeout(80);
await page.screenshot({ path: join(here, 'shot-dark.png'), fullPage: false });

check('无控制台/页面错误', errors.length === 0, errors.join(' | '));
await browser.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
