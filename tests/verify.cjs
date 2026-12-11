/* 泊位交接抄录 + 交接回执：端到端验证
 * 运行：NODE_PATH=$(npm root -g) node tests/verify.cjs
 * 每题独立起一份全新服务，写备注请求在服务端计数，跨导航不丢。
 */
const path = require('node:path');
const { once } = require('node:events');
const { chromium } = require('playwright');

const STARTER = path.join(__dirname, '..', 'starter');
const siteFactory = require(path.join(STARTER, 'site.cjs'));

/* 服务端按相对路径读 dist/，验证全程把 cwd 固定在 starter */
process.chdir(STARTER);
require('node:child_process').execFileSync(process.execPath, ['site.cjs', 'build'], { cwd: STARTER });

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function startServer() {
  const server = siteFactory(0);
  const hits = [];                       // 实际到达服务端的写请求 {at, body}
  server.on('request', (req) => {
    if (req.method === 'POST' && req.url.startsWith('/save?')) {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', b => { body += b; });
      req.on('end', () => hits.push({ at: Date.now(), body, dock: req.url.slice(6) }));
    }
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return { server, base, hits };
}

async function openPage(browser, base) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  return { ctx, page };
}

const outText = async page => ((await page.locator('#out').textContent()) || '');
async function typeValues(page, values) {
  await page.locator('#edit').evaluate((el, vals) => {
    for (const v of vals) { el.value = v; el.dispatchEvent(new InputEvent('input', { bubbles: true })); }
  }, values);
}
async function clickReceipt(page) {
  await page.getByRole('link', { name: '交接回执' }).click();
  await page.waitForURL(u => new URL(u).pathname === '/receipt');
}
async function clickBack(page) {
  await page.getByRole('link', { name: '返回抄录' }).click();
  await page.waitForURL(u => new URL(u).pathname === '/');
}
async function receiptReady(page) {
  await page.waitForFunction(() => document.querySelector('#out').dataset.ready === '1');
  return outText(page);
}

(async () => {
  const browser = await chromium.launch();
  try {
    /* ---- 1. 两个泊位各自保留最后备注，回执都带泊位名，返回可继续写 ---- */
    {
      const { server, base } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      await page.locator('#edit').fill('一号靠泊');
      await sleep(500);
      await page.selectOption('#dock', 'B');
      await page.locator('#edit').fill('二号离泊');
      await sleep(500);
      await clickReceipt(page);
      const text = await receiptReady(page);
      check('回执含 A 泊位与完整备注', /(^|\n)A\s+一号靠泊(\n|$)/.test(text), JSON.stringify(text));
      check('回执含 B 泊位与完整备注', /(^|\n)B\s+二号离泊(\n|$)/.test(text), JSON.stringify(text));
      await clickBack(page);
      await page.selectOption('#dock', 'A');
      check('返回抄录后 A 值仍在', (await page.locator('#edit').inputValue()) === '一号靠泊');
      await page.locator('#edit').fill('一号靠泊补充');
      await sleep(500);
      await clickReceipt(page);
      const text2 = await receiptReady(page);
      check('返回后继续编辑并落盘', text2.includes('一号靠泊补充'), JSON.stringify(text2));
      await ctx.close(); server.close();
    }

    /* ---- 2. 500ms 内连续改 10 次并立即开回执：写请求 ≤ 2 ---- */
    {
      const { server, base, hits } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      await page.locator('#edit').fill('起');
      await sleep(500);
      const before = hits.length;
      const vals = ['乙', '乙班', '乙班复', '乙班复核', '乙班复核中', '乙班复核待', '乙班复核待签', '乙班复核已签', '乙班复核已签完', '乙班复核完成'];
      await typeValues(page, vals);        // 同一瞬 10 笔
      await clickReceipt(page);            // 立即打开回执
      const text = await receiptReady(page);
      await sleep(400);                    // 让可能迟到的请求也记进来
      const used = hits.length - before;
      check('10 笔突发内写备注请求 ≤ 2（实际 ' + used + '）', used <= 2, used);
      check('回执显示最后输入', text.includes('乙班复核完成'), JSON.stringify(text));
      check('回执不残留更短旧值', !/(^|\n)A\s+乙(\n|$)/.test(text), JSON.stringify(text));
      await ctx.close(); server.close();
    }

    /* ---- 3. 首笔一字（慢 450ms），旧请求晚到不得改短 ---- */
    {
      const { server, base } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      await page.locator('#edit').evaluate(el => { el.value = '甲'; el.dispatchEvent(new InputEvent('input', { bubbles: true })); });
      await sleep(60);
      await page.locator('#edit').evaluate(el => { el.value = '甲泊位交接完成'; el.dispatchEvent(new InputEvent('input', { bubbles: true })); });
      await clickReceipt(page);
      let text = await receiptReady(page);
      check('立即看回执即是完整句', text.includes('甲泊位交接完成'), JSON.stringify(text));
      await sleep(800);
      await page.reload({ waitUntil: 'domcontentloaded' });
      text = await receiptReady(page);
      check('慢旧请求返回后回执仍完整', text.includes('甲泊位交接完成') && !/(^|\n)A\s+甲(\n|$)/.test(text), JSON.stringify(text));
      await ctx.close(); server.close();
    }

    /* ---- 4. 清空是有效修改；B 空、A 不变；旧请求不改回 ---- */
    {
      const { server, base } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      await page.locator('#edit').fill('A保持');
      await sleep(500);
      await page.selectOption('#dock', 'B');
      await page.locator('#edit').fill('B将被清');
      await sleep(500);
      await typeValues(page, ['B将被清空', 'B将被清', 'B将被', 'B将', 'B', '']);
      await clickReceipt(page);
      let text = await receiptReady(page);
      check('清空后回执 A 不变', /(^|\n)A\s+A保持(\n|$)/.test(text), JSON.stringify(text));
      check('清空后回执 B 为空', /(^|\n)B\s*(\n|$)/.test(text), JSON.stringify(text));
      await sleep(800);
      await page.reload({ waitUntil: 'domcontentloaded' });
      text = await receiptReady(page);
      check('晚到旧请求不会把 B 改回', !/(^|\n)B\s+B/.test(text), JSON.stringify(text));
      await ctx.close(); server.close();
    }

    /* ---- 5. 切换泊位时，初次读回不覆盖已输入的字 ---- */
    {
      const { server, base } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      await page.selectOption('#dock', 'B');
      await page.locator('#edit').evaluate(el => { el.value = '抢先输入'; el.dispatchEvent(new InputEvent('input', { bubbles: true })); });
      await sleep(400);
      check('快速输入的值不被读回覆盖', (await page.locator('#edit').inputValue()) === '抢先输入',
        await page.locator('#edit').inputValue());
      await sleep(400);
      await clickReceipt(page);
      const text = await receiptReady(page);
      check('抢先输入最终落盘', text.includes('抢先输入'), JSON.stringify(text));
      await ctx.close(); server.close();
    }

    /* ---- 6. 有未落盘尾笔时明确提示“正在等待最后一次交接完成” ---- */
    {
      const { server, base } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      // 单字写入服务端延迟 450ms，点击回执后 drain 需要时间
      await page.locator('#edit').fill('甲');
      // 点击同时开始观察提示（点击 -> 提示 -> 导航，有约 450ms 窗口）
      const sawWaiting = page.waitForFunction(
        () => document.querySelector('#out').textContent.includes('正在等待最后一次交接完成'),
        undefined, { timeout: 3000 }
      ).then(() => true).catch(() => false);
      await page.getByRole('link', { name: '交接回执' }).click();
      const waiting = await sawWaiting;
      await page.waitForURL(u => new URL(u).pathname === '/receipt');
      const text = await receiptReady(page);
      check('等待最后一次交接时给出明确提示', waiting === true);
      check('提示结束后给出完整回执', /(^|\n)A\s+甲(\n|$)/.test(text), JSON.stringify(text));
      await ctx.close(); server.close();
    }

    /* ---- 7. 合并窗口内的多笔只落最后值 ---- */
    {
      const { server, base, hits } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      const before = hits.length;
      await typeValues(page, ['a', 'ab', 'abc', 'abcd', 'abcde']);
      await sleep(600);
      const used = hits.length - before;
      check('500ms 内 5 笔只落一次请求', used === 1, used);
      check('落盘的是最后值', hits.at(-1).body === 'abcde', hits.at(-1).body);
      await ctx.close(); server.close();
    }

    /* ---- 8. 验收口径：3 轮独立运行，首笔输入到回执显示，写请求 ≤ 2 ---- */
    {
      const vals = ['乙', '乙班', '乙班复', '乙班复核', '乙班复核中', '乙班复核待', '乙班复核待签', '乙班复核已签', '乙班复核已签完', '乙班复核完成'];
      for (let round = 1; round <= 3; round++) {
        const { server, base, hits } = await startServer();
        const { ctx, page } = await openPage(browser, base);
        await sleep(100);                       // 已空闲抄录页
        const before = hits.length;
        const t0 = Date.now();
        await typeValues(page, vals);           // 500ms 内 10 笔
        await clickReceipt(page);
        const text = await receiptReady(page);
        const elapsed = Date.now() - t0;
        await sleep(300);
        const used = hits.length - before;
        check(`第${round}轮 10 笔突发写请求 ≤ 2（实际 ${used}）`, used <= 2, used);
        check(`第${round}轮回执为最后输入且耗时 ${elapsed}ms`,
          text.includes('乙班复核完成') && elapsed < 3000, { text, elapsed });
        await ctx.close(); server.close();
      }
    }

    /* ---- 9. 交叉复测：B 先存，再 500ms 内含末次清空的 10 笔，A 不变 ---- */
    {
      const { server, base, hits } = await startServer();
      const { ctx, page } = await openPage(browser, base);
      await page.locator('#edit').fill('A原值');
      await sleep(500);
      await page.selectOption('#dock', 'B');
      await page.locator('#edit').fill('B先存一句');
      await sleep(500);
      const before = hits.length;
      await typeValues(page, ['B先存', 'B先', 'B先存一句改', 'B先存一句改二', 'B先存一句改二三', 'B先存一句改二三四', 'B先存一句改二三四五', 'B先存一句改二三四五六', 'B先存一句改二三四五六七', '']);
      await clickReceipt(page);
      const text = await receiptReady(page);
      await sleep(400);
      const used = hits.length - before;
      check('交叉复测写请求 ≤ 2（实际 ' + used + '）', used <= 2, used);
      check('交叉复测 A 不变', /(^|\n)A\s+A原值(\n|$)/.test(text), JSON.stringify(text));
      check('交叉复测 B 末次清空为空', /(^|\n)B\s*(\n|$)/.test(text), JSON.stringify(text));
      await sleep(600);
      await page.reload({ waitUntil: 'domcontentloaded' });
      const after = await receiptReady(page);
      check('交叉复测晚到旧请求不改回 B', !/(^|\n)B\s+B先/.test(after), JSON.stringify(after));
      await ctx.close(); server.close();
    }

    /* ---- 10. 全程无页面脚本错误 ---- */
    {
      const { server, base } = await startServer();
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
      await page.locator('#edit').fill('无报错');
      await sleep(400);
      await page.getByRole('link', { name: '交接回执' }).click();
      await page.waitForURL(u => new URL(u).pathname === '/receipt');
      await receiptReady(page);
      check('抄录与回执往返无脚本错误', errors.length === 0, errors.join(' | '));
      await ctx.close(); server.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
