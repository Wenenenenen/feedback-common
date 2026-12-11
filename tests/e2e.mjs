import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4199/';
let passed = 0;
const failures = [];

async function newPage(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__putCount = 0;
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      window.__putCount++;
      return origPut.apply(this, args);
    };
  });
  await page.goto(BASE);
  await page.waitForFunction(() => (window.__loadSeq || 0) >= 1);
  await page.evaluate(() => { window.__putCount = 0; }); // 忽略建库初始化的 96 次 put
  return { context, page };
}

async function dump(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const r = indexedDB.open('gauges');
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      const db = r.result;
      const tx = db.transaction('values');
      const keys = tx.objectStore('values').getAllKeys();
      const vals = tx.objectStore('values').getAll();
      tx.oncomplete = () => resolve({ keys: keys.result, vals: vals.result });
      tx.onerror = () => reject(tx.error);
    };
  }));
}

async function viewValue(page) {
  return page.$eval('#view', (el) => el.value);
}

async function save(page, text) {
  await page.evaluate((t) => { window.__putCount = 0; document.querySelector('#changes').value = t; }, text);
  const seq = await page.evaluate(() => window.__saveSeq || 0);
  await page.click('#save');
  await page.waitForFunction((prev) => (window.__saveSeq || 0) > prev, seq);
  const msg = await viewValue(page);
  assert.match(msg, /已交接|拒收|失败/);
  return {
    msg,
    puts: await page.evaluate(() => window.__putCount),
  };
}

async function query(page, gauge) {
  await page.fill('#row', String(gauge));
  const seq = await page.evaluate(() => window.__loadSeq || 0);
  await page.click('#load');
  await page.waitForFunction((prev) => (window.__loadSeq || 0) > prev, seq);
  return (await viewValue(page)).split(' ')[1];
}

async function test(name, fn) {
  const browser = await chromium.launch();
  try {
    await fn(browser);
    passed++;
    console.log('PASS  ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('FAIL  ' + name + '\n      ' + err.message.split('\n').join('\n      '));
  } finally {
    await browser.close();
  }
}

await test('初始化：96 张表全部为 0', async (browser) => {
  const { context, page } = await newPage(browser);
  const { keys, vals } = await dump(page);
  assert.equal(keys.length, 96);
  assert.deepEqual(keys.map(Number), Array.from({ length: 96 }, (_, i) => i + 1));
  assert.ok(vals.every((v) => v === 0));
  assert.equal(await query(page, 1), '0');
  await context.close();
});

await test('交接两张表：只写 2 条记录，其余表保持 0', async (browser) => {
  const { context, page } = await newPage(browser);
  const { msg, puts } = await save(page, '3:100\n4:200');
  assert.equal(msg, '已交接 2 处');
  assert.equal(puts, 2);
  assert.equal(await query(page, 3), '100');
  assert.equal(await query(page, 4), '200');
  assert.equal(await query(page, 1), '0');
  assert.equal(await query(page, 5), '0');
  const { vals } = await dump(page);
  assert.deepEqual(vals.filter((v) => v !== 0), [100, 200]);
  await context.close();
});

await test('刷新与后续交接：上一班的值不被清零', async (browser) => {
  const { context, page } = await newPage(browser);
  await save(page, '3:100\n4:200');
  await page.reload();
  await page.waitForFunction(() => (window.__loadSeq || 0) >= 1);
  assert.equal(await query(page, 3), '100');
  assert.equal(await query(page, 4), '200');
  const r2 = await save(page, '5:7');
  assert.equal(r2.puts, 1);
  await page.reload();
  await page.waitForFunction(() => (window.__loadSeq || 0) >= 1);
  assert.equal(await query(page, 3), '100');
  assert.equal(await query(page, 4), '200');
  assert.equal(await query(page, 5), '7');
  assert.equal(await query(page, 96), '0');
  await context.close();
});

await test('零可作为新读数；值未变时不产生写入', async (browser) => {
  const { context, page } = await newPage(browser);
  let r = await save(page, '6:0');
  assert.equal(r.msg, '已交接 0 处');
  assert.equal(r.puts, 0);
  r = await save(page, '6:500');
  assert.equal(r.puts, 1);
  r = await save(page, '6:0');
  assert.equal(r.msg, '已交接 1 处');
  assert.equal(r.puts, 1);
  assert.equal(await query(page, 6), '0');
  await page.reload();
  await page.waitForFunction(() => (window.__loadSeq || 0) >= 1);
  assert.equal(await query(page, 6), '0');
  await context.close();
});

await test('混合单据：实际只变 1 张表就只写 1 条', async (browser) => {
  const { context, page } = await newPage(browser);
  await save(page, '7:300');
  const r = await save(page, '7:300\n8:400');
  assert.equal(r.msg, '已交接 1 处');
  assert.equal(r.puts, 1);
  assert.equal(await query(page, 7), '300');
  assert.equal(await query(page, 8), '400');
  await context.close();
});

await test('96 行全量单据：全变写 96 条，全不变写 0 条', async (browser) => {
  const { context, page } = await newPage(browser);
  const allChanged = Array.from({ length: 96 }, (_, i) => `${i + 1}:${i + 1}`).join('\n');
  let r = await save(page, allChanged);
  assert.equal(r.msg, '已交接 96 处');
  assert.equal(r.puts, 96);
  const same = Array.from({ length: 96 }, (_, i) => `${i + 1}:${i + 1}`).join('\n');
  r = await save(page, same);
  assert.equal(r.msg, '已交接 0 处');
  assert.equal(r.puts, 0);
  await context.close();
});

const rejectCases = [
  ['表号 0', '0:10', ['第1行']],
  ['表号 97', '97:10', ['第1行']],
  ['读数 10000', '1:10000', ['第1行']],
  ['读数负数', '1:-5', ['第1行']],
  ['读数小数', '1:3.5', ['第1行']],
  ['缺冒号', '1', ['第1行']],
  ['多余冒号', '1:2:3', ['第1行']],
  ['非数字', 'a:b', ['第1行']],
  ['重复表号', '1:5\n1:6', ['第1行', '第2行']],
  ['第二行非法整单拒收', '1:5\n99:3', ['第2行']],
  ['多处错误同时报告行号', '0:1\n2:10000\n3:1\n3:2', ['第1行', '第2行', '第4行']],
];

for (const [name, text, lineHints] of rejectCases) {
  await test('拒收：' + name, async (browser) => {
    const { context, page } = await newPage(browser);
    const { msg, puts } = await save(page, text);
    assert.match(msg, /拒收/);
    assert.equal(puts, 0, '拒收单据不应有任何 put 写入');
    for (const hint of lineHints) assert.ok(msg.includes(hint), `错误信息缺少 ${hint}：${msg}`);
    const { vals } = await dump(page);
    assert.ok(vals.every((v) => v === 0), '拒收后库内数据应保持不变');
    await context.close();
  });
}

await test('合法行与非法行同单：合法行也不得落库', async (browser) => {
  const { context, page } = await newPage(browser);
  const { puts } = await save(page, '1:5\n2:10000');
  assert.equal(puts, 0);
  assert.equal(await query(page, 1), '0');
  assert.equal(await query(page, 2), '0');
  await context.close();
});

await test('空白交接单：拒收并指出第 1 行', async (browser) => {
  const { context, page } = await newPage(browser);
  for (const text of ['', '   ', '\n\n']) {
    const { msg, puts } = await save(page, text);
    assert.match(msg, /拒收/);
    assert.ok(msg.includes('第1行'), msg);
    assert.equal(puts, 0);
  }
  await context.close();
});

await test('行内空格：合法带空格行可正常交接', async (browser) => {
  const { context, page } = await newPage(browser);
  const { msg, puts } = await save(page, '  3 : 500  ');
  assert.equal(msg, '已交接 1 处');
  assert.equal(puts, 1);
  assert.equal(await query(page, 3), '500');
  await context.close();
});

await test('拒收后再交合法单：正常写入且刷新保留', async (browser) => {
  const { context, page } = await newPage(browser);
  await save(page, '1:5\n2:10000');
  const r = await save(page, '1:42');
  assert.equal(r.msg, '已交接 1 处');
  assert.equal(r.puts, 1);
  await page.reload();
  await page.waitForFunction(() => (window.__loadSeq || 0) >= 1);
  assert.equal(await query(page, 1), '42');
  assert.equal(await query(page, 2), '0');
  await context.close();
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
