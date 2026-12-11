'use strict';
/*
 * 端到端验证：植物名复核的输入法确认语义与查询次数。
 * 运行：NODE_PATH=$(npm root -g) node tests/e2e.cjs
 * 脚本自行启动 site.cjs 的临时端口，再用 Chromium 的原生组词事件驱动页面。
 */
const { chromium } = require('playwright');
const path = require('node:path');
const { once } = require('node:events');

const sitePath = path.join(__dirname, '..', 'starter', 'site.cjs');
/* site.cjs 以当前目录读取 dist/index.html：与 README 一致，在 starter 目录内运行时页面才可访问 */
process.chdir(path.join(__dirname, '..', 'starter'));
const IDS = { '银杏': 'GY-17', '银叶菊': 'SY-28', '榆树': 'YS-14', '银杏叶': 'GY-31' };
const IDLE = '请输入植物名';

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra === undefined ? '' : ' — ' + extra)); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withPage(browser, base, fn) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  const requests = [];
  page.on('request', (r) => {
    if (r.url().includes('/name?')) {
      requests.push(decodeURIComponent(new URL(r.url()).search));
    }
  });
  try {
    await page.goto(base);
    await page.locator('#namefield').focus();
    const ime = await ctx.newCDPSession(page);
    await fn({ page, ime, requests });
  } finally {
    await ctx.close();
  }
}

const outText = (page) => page.locator('#out').textContent();
const waitOut = (page, text) =>
  page.waitForFunction((t) => document.querySelector('#out').textContent === t, text);

/* 组合出拼音但不上屏：必须先产生候选，再决定提交或取消 */
async function compose(ime, text) {
  await ime.send('Input.imeSetComposition', {
    text, selectionStart: text.length, selectionEnd: text.length,
  });
}

/* Chromium 的候选上屏：先有组词，再 insertText 提交。
 * 输入框已有内容时先全选，像真实录入一样让新词替换旧词。 */
async function commit(ime, pinyin, word, page) {
  if (page && (await page.inputValue('#namefield')) !== '') {
    await page.locator('#namefield').press('Control+a');
  }
  await compose(ime, pinyin);
  await ime.send('Input.insertText', { text: word });
}

/* 用空组词模拟取消候选项：compositionend 的 data 为空，输入回到组词前 */
async function cancel(ime) {
  await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
}

async function checkCount(name, requests, expected, extra) {
  await sleep(60);
  check(name, requests.length === expected,
    '期望 ' + expected + ' 次，实际 ' + requests.length + ' 次 ' + JSON.stringify(requests)
    + (extra ? ' ' + extra : ''));
}

(async () => {
  const server = require(sitePath)(0);
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();

  try {
    /* 1. 组词过程零查询，匹配栏保持初始文案 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await compose(ime, 'yin');
      await compose(ime, 'yinxing');
      await checkCount('组词中出现多个候选拼音，查询为 0 次', requests, 0);
      check('组词中匹配栏不显示半截拼音', (await outText(page)) === IDLE, await outText(page));
    });

    /* 2. 候选上屏：一次完整词只查 1 次，显示词与编号 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await commit(ime, 'yinxing', '银杏', page);
      await waitOut(page, '银杏 GY-17');
      await checkCount('上屏银杏只查询 1 次并显示银杏 GY-17', requests, 1);
    });

    /* 3. 依次上屏两个词：各查询 1 次 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await commit(ime, 'yinxing', '银杏', page);
      await waitOut(page, '银杏 GY-17');
      await commit(ime, 'yinyeju', '银叶菊', page);
      await waitOut(page, '银叶菊 SY-28');
      await checkCount('连续上屏银杏、银叶菊，共查询 2 次', requests, 2);
      check('末次匹配为银叶菊 SY-28', (await outText(page)) === '银叶菊 SY-28', await outText(page));
    });

    /* 4. 取消组词：0 次查询，保留原有匹配 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await commit(ime, 'yinyeju', '银叶菊', page);
      await waitOut(page, '银叶菊 SY-28');
      const before = requests.length;
      await compose(ime, 'yu');
      await compose(ime, 'yushu');
      await checkCount('取消前组词过程查询为 0 次', requests, before);
      await cancel(ime);
      await sleep(200);
      await checkCount('取消组词后查询仍为 0 次', requests, before);
      check('取消组词保留原有匹配银叶菊 SY-28', (await outText(page)) === '银叶菊 SY-28', await outText(page));
      check('取消组词后输入恢复为原词', (await page.inputValue('#namefield')) === '银叶菊',
        await page.inputValue('#namefield'));
    });

    /* 5. 清空输入：0 次查询，匹配清掉 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await commit(ime, 'yinyeju', '银叶菊', page);
      await waitOut(page, '银叶菊 SY-28');
      const before = requests.length;
      await page.locator('#namefield').fill('');
      await sleep(200);
      await checkCount('清空输入查询为 0 次', requests, before);
      check('清空输入后匹配栏归空', (await outText(page)) === IDLE, await outText(page));
    });

    /* 6. 直接粘贴完整名称：只查 1 次 */
    await withPage(browser, base, async ({ page, requests }) => {
      await page.locator('#namefield').focus();
      await page.evaluate(async () => {
        const dt = new DataTransfer();
        dt.setData('text/plain', '银杏叶');
        const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
        document.querySelector('#namefield').dispatchEvent(ev);
        document.execCommand('insertText', false, '银杏叶');
      });
      await waitOut(page, '银杏叶 GY-31');
      await checkCount('粘贴完整名称查询 1 次并显示银杏叶 GY-31', requests, 1);
    });

    /* 7. 查不到的词也要显示正在查的词 */
    await withPage(browser, base, async ({ page, requests }) => {
      await page.locator('#namefield').fill('紫杉');
      await waitOut(page, '无结果 紫杉');
      await checkCount('查不到的词只查询 1 次并显示无结果 紫杉', requests, 1);
    });

    /* 8. 查询未完时改词：旧回复不得覆盖新词 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await page.route('**/name?*', async (route) => {
        const term = decodeURIComponent(new URL(route.request().url()).search.slice(1));
        if (term === '榆树') await sleep(600);           /* 人为让榆树回复晚到 */
        const id = IDS[term];
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ text: id ? term + ' ' + id : '无结果 ' + term }),
        });
      });
      await commit(ime, 'yushu', '榆树', page);
      await sleep(80);                                    /* 榆树请求在途 */
      await page.locator('#namefield').fill('银杏叶');
      await waitOut(page, '银杏叶 GY-31');
      await sleep(700);                                   /* 榆树迟到回复已到 */
      await checkCount('榆树与银杏叶各查询 1 次', requests, 2);
      check('迟到的榆树回复不覆盖银杏叶 GY-31', (await outText(page)) === '银杏叶 GY-31', await outText(page));
    });

    /* 9. 清空后两份回复都不得恢复匹配栏 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await page.route('**/name?*', async (route) => {
        const term = decodeURIComponent(new URL(route.request().url()).search.slice(1));
        if (term === '榆树' || term === '银杏叶') await sleep(500);
        const id = IDS[term];
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ text: id ? term + ' ' + id : '无结果 ' + term }),
        });
      });
      await commit(ime, 'yushu', '榆树', page);
      await sleep(60);
      await page.locator('#namefield').fill('银杏叶');
      await sleep(60);
      await page.locator('#namefield').fill('');
      await sleep(900);
      await checkCount('榆树、银杏叶各查询 1 次，清空不查询', requests, 2);
      check('清空后两份迟到回复都不能恢复匹配栏', (await outText(page)) === IDLE, await outText(page));
    });

    /* 10. 上屏后补发的同值 input 不产生第二笔查询 */
    await withPage(browser, base, async ({ page, ime, requests }) => {
      await commit(ime, 'yinxing', '银杏', page);
      await waitOut(page, '银杏 GY-17');
      await page.evaluate(() => {
        const f = document.querySelector('#namefield');
        f.dispatchEvent(new InputEvent('input', { bubbles: true, data: f.value, inputType: 'insertText' }));
      });
      await sleep(200);
      await checkCount('上屏后补发同值 input，查询仍为 1 次', requests, 1);
      check('补发 input 后匹配仍为银杏 GY-17', (await outText(page)) === '银杏 GY-17', await outText(page));
    });
  } finally {
    await browser.close();
    server.close();
  }

  console.log('\n' + pass + ' 通过，' + fail + ' 失败');
  process.exitCode = fail ? 1 : 0;
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
