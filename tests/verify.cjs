/* 通道通行说明：意图预取与确认语义的端到端验证
 * 运行：NODE_PATH=<全局 node_modules> node tests/verify.cjs
 * 前置：node site.cjs 已在 127.0.0.1:4199 运行
 */
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:4199';
const HOVER_DELAY = 400;

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra ? ' — ' + extra : '')); }
}

async function freshPage(browser) {
  const ctx = await browser.newContext();
  /* 在页面脚本执行前包一层 fetch，记录每次请求的 URL 与时刻 */
  await ctx.addInitScript(() => {
    window.__net = { calls: [] };
    const orig = window.fetch;
    window.fetch = function (input, init) {
      window.__net.calls.push({ url: String(input), at: performance.now() });
      return orig.call(this, input, init);
    };
  });
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  return { ctx, page };
}

const callsFor = (page, door) =>
  page.evaluate(d => window.__net.calls.filter(c => c.url.endsWith('/door/' + d)), door);
const callCount = page => page.evaluate(() => window.__net.calls.length);
const outText = page => page.locator('#out').textContent();

async function hoverBox(page, loc) {
  const box = await loc.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  return box;
}
async function moveAway(page) {
  const box = await page.locator('h1').boundingBox();
  await page.mouse.move(box.x + 4, box.y + 4);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch();
  try {
    /* 1. 快速扫过 8 个通道再离开：确认前请求数必须为 0 */
    {
      const { ctx, page } = await freshPage(browser);
      for (let i = 1; i <= 8; i++) {
        await hoverBox(page, page.locator(`button[data-door="${i}"]`));
        await sleep(25);
      }
      await moveAway(page);
      await sleep(800);
      check('快速扫过8个通道并离开，预取请求为 0', (await callCount(page)) === 0,
        '实际 ' + await callCount(page));
      await ctx.close();
    }

    /* 2. 中途换通道、提前离开都取消未发出的预取 */
    {
      const { ctx, page } = await freshPage(browser);
      await hoverBox(page, page.locator('button[data-door="3"]'));
      await sleep(200);
      await hoverBox(page, page.locator('button[data-door="4"]'));
      await sleep(200);
      await moveAway(page);
      await sleep(800);
      check('停留不足且换通道/离开，预取请求为 0', (await callCount(page)) === 0,
        '实际 ' + await callCount(page));
      await ctx.close();
    }

    /* 3. 停留 300–600ms 内发起且仅发起一次预取 */
    {
      const { ctx, page } = await freshPage(browser);
      const t0 = await page.evaluate(() => performance.now());
      await hoverBox(page, page.locator('button[data-door="5"]'));
      await page.waitForFunction(() => window.__net.calls.some(c => c.url.endsWith('/door/5')),
        undefined, { timeout: 2000 });
      const calls = await callsFor(page, 5);
      const delay = calls[0].at - t0;
      check('预取在 300–600ms 内触发', delay >= 300 && delay <= 600, delay + 'ms');
      await sleep(300);
      check('停留期间同通道只预取一次', (await callsFor(page, 5)).length === 1);
      await ctx.close();
    }

    /* 4. 确认时预取仍在途：沿用同一请求，不重复发 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.fill('#note', '在途复用');
      await hoverBox(page, page.locator('button[data-door="1"]')); /* 门1 服务端延迟 650ms */
      await sleep(HOVER_DELAY + 80);                           /* 预取已发、仍在途 */
      check('确认前门1仅有预取的 1 个请求', (await callsFor(page, 1)).length === 1);
      await page.locator('button[data-door="1"]').click();
      await sleep(50);
      check('确认复用在途请求，总数仍为 1', (await callsFor(page, 1)).length === 1,
        '实际 ' + (await callsFor(page, 1)).length);
      await page.waitForFunction(
        () => document.querySelector('#out').textContent.includes('步行通行'),
        undefined, { timeout: 3000 });
      const text = await outText(page);
      check('输出含通行说明', text.includes('通道 1 步行通行'), text);
      check('输出含确认时的备注', text.includes('备注：在途复用'), text);
      await ctx.close();
    }

    /* 5. 预取已完成再确认：零新请求 */
    {
      const { ctx, page } = await freshPage(browser);
      await hoverBox(page, page.locator('button[data-door="2"]'));
      await sleep(HOVER_DELAY + 250);
      const before = await callCount(page);
      await page.locator('button[data-door="2"]').click();
      await sleep(200);
      check('缓存命中后确认不产生新请求', (await callCount(page)) === before);
      check('输出展示缓存的通行说明',
        (await outText(page)).includes('通道 2 步行通行'));
      await ctx.close();
    }

    /* 6. 未悬停直接确认：点击本身发起唯一一次请求 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.fill('#note', '直接确认');
      await page.locator('button[data-door="4"]').click();
      await sleep(100);
      check('直接确认只发 1 个请求', (await callsFor(page, 4)).length === 1);
      await page.waitForFunction(
        () => document.querySelector('#out').textContent.includes('步行通行'),
        undefined, { timeout: 2000 });
      const text = await outText(page);
      check('直接确认输出通道与说明', text.includes('通道 4 步行通行'), text);
      check('直接确认输出备注', text.includes('备注：直接确认'), text);
      await ctx.close();
    }

    /* 7. 备注取按下确认那一刻的值，之后改动不影响已确认结果 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.fill('#note', '按下时');
      await page.locator('button[data-door="1"]').click();   /* 650ms 慢响应 */
      await sleep(100);
      await page.fill('#note', '后改的');
      await page.waitForFunction(
        () => document.querySelector('#out').textContent.includes('步行通行'),
        undefined, { timeout: 3000 });
      const text = await outText(page);
      check('备注定格在确认时刻', text.includes('备注：按下时') && !text.includes('后改的'), text);
      await ctx.close();
    }

    /* 8. 乱序保护：先确认的慢响应晚到，不得替换后确认的通道 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.locator('button[data-door="1"]').click();   /* 慢：650ms */
      await sleep(60);
      await page.locator('button[data-door="2"]').click();   /* 快：60ms，先返回 */
      await page.waitForFunction(
        () => document.querySelector('#out').textContent.includes('通道 2 步行通行'),
        undefined, { timeout: 2000 });
      check('后确认的通道2先展示', (await outText(page)).includes('通道 2 步行通行'));
      await sleep(900);                                      /* 等门1慢响应返回 */
      const text = await outText(page);
      check('门1晚到不覆盖门2的确认结果', text.includes('通道 2 步行通行')
        && !text.includes('通道 1'), text);
      await ctx.close();
    }

    /* 9. 键盘可确认（Enter 与 Space） */
    {
      const { ctx, page } = await freshPage(browser);
      await page.fill('#note', '键盘');
      await page.locator('button[data-door="5"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        () => document.querySelector('#out').textContent.includes('通道 5 步行通行'),
        undefined, { timeout: 2000 });
      check('Enter 键确认并展示结果',
        (await outText(page)).includes('通道 5 步行通行 备注：键盘'));

      const ctx2 = await browser.newContext();
      await ctx2.addInitScript(() => {
        window.__net = { calls: [] };
        const orig = window.fetch;
        window.fetch = function (input) {
          window.__net.calls.push({ url: String(input) });
          return orig.call(this, input);
        };
      });
      const page2 = await ctx2.newPage();
      await page2.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page2.locator('button[data-door="6"]').focus();
      await page2.keyboard.press('Space');
      await page2.waitForFunction(
        () => document.querySelector('#out').textContent.includes('通道 6 步行通行'),
        undefined, { timeout: 2000 });
      check('Space 键确认并展示结果',
        (await page2.locator('#out').textContent()).includes('通道 6 步行通行'));
      await ctx2.close();
      await ctx.close();
    }

    /* 10. 悬停预取后再确认，合计请求仍是一次（端到端串联） */
    {
      const { ctx, page } = await freshPage(browser);
      await hoverBox(page, page.locator('button[data-door="7"]'));
      await sleep(HOVER_DELAY + 250);                       /* 预取完成 */
      await page.locator('button[data-door="7"]').click();
      await sleep(150);
      check('预取+确认全程门7仅 1 个请求', (await callsFor(page, 7)).length === 1);
      check('确认输出正确', (await outText(page)).includes('通道 7 步行通行'));
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`\n${passed} 通过, ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
