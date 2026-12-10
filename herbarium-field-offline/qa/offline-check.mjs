// 断网验收：装袋只装当前夹、袋外明确提示未携带、取出只影响自身、正文全站点只留一份、断网刷新可查。
// 用法：node qa/offline-check.mjs http://127.0.0.1:8123/
import { createRequire } from 'node:module';
const require = createRequire('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/');
const { chromium } = require('playwright');

const base = process.argv[2] || 'http://127.0.0.1:8123/';
const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
page.on('console', m => { if (m.type() === 'error') console.log('  [console.error]', m.text()); });

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (extra ? ' :: ' + extra : ''));
  if (!cond) failures++;
};
const status = () => page.$eval('#status', e => e.textContent);
const article = () => page.$eval('#view article', e => e.textContent).catch(() => '');
const setId = async v => { await page.fill('#item', String(v)); };
const click = async sel => { await page.click(sel); await page.waitForFunction(() => document.body.dataset.ready !== 'busy'); };
// 枚举该站点全部缓存中保存的 URL
const snapshot = () => page.evaluate(async () => {
  const out = {};
  for (const name of await caches.keys()) {
    const c = await caches.open(name);
    out[name] = (await c.keys()).map(r => new URL(r.url).pathname).sort();
  }
  return out;
});
const dataEntries = snap => Object.values(snap).flat().filter(p => p.startsWith('/data/')).sort();

// 1. 首次进站，等待外壳 SW 接管
await page.goto(base);
await page.waitForFunction(() => document.body.dataset.ready === 'yes');
await page.evaluate(() => navigator.serviceWorker.ready);
check('启动后标本袋为空', dataEntries(await snapshot()).length === 0, JSON.stringify(await snapshot()));

// 2. 48 夹空袋只选 1 号装袋：全站点标本正文只允许一份
await setId(1);
await click('#b1');
check('装袋 1 号状态正确', (await status()) === '当前夹已装袋 1', await status());
let snap = await snapshot();
check('装袋后仅缓存 data/1.json 一份', JSON.stringify(dataEntries(snap)) === JSON.stringify(['/data/1.json']), JSON.stringify(snap));
check('外壳缓存不含任何标本正文', Object.entries(snap).filter(([k]) => k !== '标本袋').every(([, v]) => v.every(p => !p.startsWith('/data/'))));

// 3. 断网刷新：外壳可开，袋内 1 号可查
await context.setOffline(true);
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => document.body.dataset.ready === 'yes');
await setId(1);
await click('#b2');
const a1 = await article();
check('断网刷新后袋内 1 号可查（采集地+叶序齐全）', a1.includes('丘岗1') && a1.includes('1-1') && a1.includes('1-8'), a1);
check('翻查状态为离线袋', (await status()) === '离线袋', await status());

// 4. 袋外的 2 号：明确提示未携带，且翻开的内容里没有它的叶序
await setId(2);
await click('#b2');
const a2 = await article();
check('袋外夹明确提示未携带', a2.includes('未携带'), a2);
check('未携带页不泄漏 2 号叶序', !a2.includes('2-1'), a2);
check('未携带状态正确', (await status()) === '未携带', await status());
check('断网下缓存中仍无 data/2.json', JSON.stringify(dataEntries(await snapshot())) === JSON.stringify(['/data/1.json']));

// 5. 恢复联网，选两夹（1、2）再取出 1 号：只影响 1 号自己
await context.setOffline(false);
await setId(2);
await click('#b1');
check('装袋 2 号状态正确', (await status()) === '当前夹已装袋 2', await status());
check('两夹在袋', JSON.stringify(dataEntries(await snapshot())) === JSON.stringify(['/data/1.json', '/data/2.json']));
await setId(1);
await click('#b3');
check('取出 1 号状态正确', (await status()) === '已取出 1', await status());
snap = await snapshot();
check('取出 1 号后只剩 data/2.json 一份', JSON.stringify(dataEntries(snap)) === JSON.stringify(['/data/2.json']), JSON.stringify(snap));

// 6. 另一夹（2 号）叶序完好
await setId(2);
await click('#b2');
const a2b = await article();
check('2 号叶序未被取出操作波及', a2b.includes('林缘2') && ['2-1', '2-4', '2-8'].every(s => a2b.includes(s)), a2b);

// 7. 1 号现在袋外，仍明确提示未携带
await setId(1);
await click('#b2');
check('取出后 1 号提示未携带', (await article()).includes('未携带'), await article());

// 8. 重复装袋 2 号：同夹正文始终一份（CacheStorage 同键覆盖）
await setId(2);
await click('#b1');
await click('#b1');
check('重复装袋不产生副本', JSON.stringify(dataEntries(await snapshot())) === JSON.stringify(['/data/2.json']));

// 9. 再次断网刷新：袋内 2 号可查、袋外 1 号提示未携带
await context.setOffline(true);
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => document.body.dataset.ready === 'yes');
await setId(2);
await click('#b2');
check('二次断网刷新 2 号仍可查', (await article()).includes('2-8'), await article());
await setId(1);
await click('#b2');
check('二次断网 1 号仍提示未携带', (await article()).includes('未携带'), await article());
await context.setOffline(false);

await browser.close();
console.log(failures === 0 ? '\n全部验收通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
