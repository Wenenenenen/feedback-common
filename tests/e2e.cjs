// 端到端验证：货签送审。运行：NODE_PATH=$(npm root -g) node tests/e2e.cjs
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const BASE = 'http://127.0.0.1:4173';
const STARTER = path.join(__dirname, '..', 'starter');
const A = path.join(STARTER, 'samples', 'A.dat');
const B = path.join(STARTER, 'samples', 'B.dat');
const BIG = path.join(__dirname, 'big-262145.dat');
fs.writeFileSync(BIG, Buffer.alloc(262145, 7));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra ?? ''); }
}

function curl(options) {
  return new Promise((resolve) => {
    const req = http.request(BASE + options.path, { method: 'POST', headers: { 'Content-Length': options.body.length } }, (res) => {
      let chunks = '';
      res.on('data', (d) => (chunks += d));
      res.on('end', () => resolve({ status: res.statusCode, body: chunks }));
    });
    req.on('error', (e) => resolve({ status: 0, body: String(e) }));
    req.end(options.body);
  });
}

(async () => {
  // ---- 服务端直连检查 ----
  const ok = await curl({ path: '/send?name=' + encodeURIComponent('A.dat'), body: Buffer.alloc(262144, 1) });
  check('服务端: 256 KiB 整受理并在回执中带文件名与字节数', ok.status === 200 && ok.body.includes('A.dat') && ok.body.includes('262144'), JSON.stringify(ok));

  const over = await curl({ path: '/send?name=big.dat', body: Buffer.alloc(262145, 2) });
  check('服务端: 超出 256 KiB 返回 413 拒收', over.status === 413, JSON.stringify(over));

  const tricky = '货 签&a=1.dat';
  const trickyRes = await curl({ path: '/send?name=' + encodeURIComponent(tricky), body: Buffer.alloc(10, 3) });
  check('服务端: 文件名经编码后原样回显', trickyRes.body.includes(tricky), JSON.stringify(trickyRes));

  const browser = await chromium.launch({ headless: true });

  // ---- 场景 1：真实服务端，选文件零上传，送审一次只传一份 ----
  {
    const page = await browser.newPage();
    const sends = [];
    page.on('request', (r) => { if (r.url().includes('/send')) sends.push(r.url()); });
    await page.goto(BASE + '/');
    await page.setInputFiles('#pick', A);
    const picked = await page.locator('#out').textContent();
    check('选文件后显示文件名与字节数供核对', picked.includes('A.dat') && picked.includes('262144') && picked.includes('已选货签'), picked);
    check('主动送审前货签正文上传量为 0 字节（无 /send 请求）', sends.length === 0, JSON.stringify(sends));

    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('已送达回执'), null, { timeout: 5000 });
    const receipt = await page.locator('#out').textContent();
    check('回执明确标注货签文件名与实际接收字节数', receipt.includes('A.dat') && receipt.includes('262144'), receipt);
    check('一次送审只产生一个上传请求', sends.length === 1, JSON.stringify(sends));
    await page.close();
  }

  // ---- 场景 2：送审进行中反复点送审，只出一张回执 ----
  {
    const page = await browser.newPage();
    let hits = 0;
    await page.route(/\/send(\?|$)/, async (route) => {
      hits++;
      await new Promise((r) => setTimeout(r, 500));
      await route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: '回执：货签《A.dat》262144 字节已受理' });
    });
    await page.goto(BASE + '/');
    await page.setInputFiles('#pick', A);
    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('送审中'));
    await page.click('#send');
    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('已送达回执'), null, { timeout: 5000 });
    check('送审中反复按送审，实际只发出一次请求', hits === 1, `hits=${hits}`);
    await page.close();
  }

  // ---- 场景 3：送审中撤销，晚到回执不得盖掉“已撤销” ----
  {
    const page = await browser.newPage();
    await page.route(/\/send(\?|$)/, async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: '回执：货签《A.dat》262144 字节已受理' });
    });
    await page.goto(BASE + '/');
    await page.setInputFiles('#pick', A);
    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('送审中'));
    await page.click('#cancel');
    const afterCancel = await page.locator('#out').textContent();
    check('撤销后立即显示撤销状态并带文件名', afterCancel.includes('已撤销') && afterCancel.includes('A.dat'), afterCancel);
    await page.waitForTimeout(1000); // 等晚到回执返回
    const late = await page.locator('#out').textContent();
    check('晚到回执没有盖掉撤销状态', late.includes('已撤销') && !late.includes('回执'), late);
    await page.close();
  }

  // ---- 场景 4：送审中改选 B，A 的晚到回执不得盖掉 B 的状态 ----
  {
    const page = await browser.newPage();
    await page.route(/\/send(\?|$)/, async (route) => {
      const url = route.request().url();
      await new Promise((r) => setTimeout(r, url.includes('A.dat') ? 600 : 200));
      const name = url.includes('B.dat') ? 'B.dat' : 'A.dat';
      await route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: `回执：货签《${name}》262144 字节已受理` });
    });
    await page.goto(BASE + '/');
    await page.setInputFiles('#pick', A);
    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('送审中'));
    await page.setInputFiles('#pick', B);
    const switched = await page.locator('#out').textContent();
    check('改选后显示新货签 B 的文件名与字节数', switched.includes('已选货签') && switched.includes('B.dat'), switched);
    await page.waitForTimeout(1000); // 等 A 的晚到回执
    const late = await page.locator('#out').textContent();
    check('A 的晚到回执没有盖掉 B 的待送状态', late.includes('B.dat') && !late.includes('回执'), late);
    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('已送达回执'), null, { timeout: 5000 });
    const receiptB = await page.locator('#out').textContent();
    check('B 送审后拿到属于 B 的回执', receiptB.includes('B.dat') && !receiptB.includes('A.dat'), receiptB);
    await page.close();
  }

  // ---- 场景 5：失败提示且允许再次送审 ----
  {
    const page = await browser.newPage();
    let hits = 0;
    await page.route(/\/send(\?|$)/, async (route) => {
      hits++;
      if (hits === 1) { await route.abort('failed'); return; }
      await route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: '回执：货签《A.dat》262144 字节已受理' });
    });
    await page.goto(BASE + '/');
    await page.setInputFiles('#pick', A);
    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('送审失败'), null, { timeout: 5000 });
    const err = await page.locator('#out').textContent();
    check('失败时给出提示并标注文件名', err.includes('送审失败') && err.includes('A.dat'), err);
    await page.click('#send');
    await page.waitForFunction(() => document.querySelector('#out').textContent.includes('已送达回执'), null, { timeout: 5000 });
    check('失败后可再次送审并成功', (await page.locator('#out').textContent()).includes('A.dat'));
    await page.close();
  }

  // ---- 场景 6：超限货签客户端拦截，零上传 ----
  {
    const page = await browser.newPage();
    const sends = [];
    page.on('request', (r) => { if (r.url().includes('/send')) sends.push(r.url()); });
    await page.goto(BASE + '/');
    await page.setInputFiles('#pick', BIG);
    const picked = await page.locator('#out').textContent();
    check('超限货签选中即提示 256 KiB 上限', picked.includes('超过 256 KiB') && picked.includes('big-262145.dat'), picked);
    await page.click('#send');
    check('超限货签点击送审也不产生上传', sends.length === 0, JSON.stringify(sends));
    await page.close();
  }

  await browser.close();
  fs.rmSync(BIG, { force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
