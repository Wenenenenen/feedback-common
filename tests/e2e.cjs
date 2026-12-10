// 潮滩测线复核 —— 浏览器端验收测试
// 运行：NODE_PATH=<global node_modules> node tests/e2e.cjs
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4391';
const LABELS = { level: '水位', salt: '盐度', note: '记录' };

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

async function freshPage(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  // 记录每次 fetch 的发起时间与 URL
  await page.addInitScript(() => {
    window.__reqs = [];
    const orig = window.fetch;
    window.fetch = function (input, init) {
      window.__reqs.push({ url: String(input), at: performance.now() });
      return orig.call(this, input, init);
    };
  });
  await page.goto(BASE + '/');
  return { context, page };
}

function row(page, type) {
  return page.locator('.item[data-type="' + type + '"]');
}
async function rowState(page, type) {
  const r = row(page, type);
  return {
    status: await r.getAttribute('data-status'),
    text: (await r.locator('.val').textContent()).trim(),
    retryVisible: await r.locator('.retry').isVisible(),
  };
}
async function waitStatus(page, type, status, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if ((await row(page, type).getAttribute('data-status')) === status) return true;
    await page.waitForTimeout(20);
  }
  return false;
}
async function reqs(page) { return page.evaluate(() => window.__reqs); }
async function pickLine(page, n) { await page.selectOption('#line', String(n)); }
async function clickRead(page) { await page.click('#read'); }

(async () => {
  const browser = await chromium.launch();
  try {
    // ---------- 1. 冷开首读：三项请求发起时间跨度 ≤ 120ms（测线 1） ----------
    {
      const { context, page } = await freshPage(browser);
      await clickRead(page);
      for (const t of ['level', 'salt', 'note']) await waitStatus(page, t, 'ok');
      const r = (await reqs(page)).filter(x => x.url.includes('/reading/1/'));
      const span = Math.max(...r.map(x => x.at)) - Math.min(...r.map(x => x.at));
      check('冷开首读发出 3 个请求', r.length === 3, '实际 ' + r.length);
      check('三项发起时间跨度 ≤120ms（实测 ' + span.toFixed(2) + 'ms）', span <= 120);
      for (const t of ['level', 'salt', 'note']) {
        const s = await rowState(page, t);
        check(t + ' 栏成功且内容归位', s.status === 'ok' && s.text.includes('1号') && s.text.includes(LABELS[t] === '记录' ? 'note' : t), JSON.stringify(s));
      }
      await context.close();
    }

    // ---------- 2. 冷开首读慢测线（2 号，520ms）同样满足 120ms ----------
    {
      const { context, page } = await freshPage(browser);
      await pickLine(page, 2);
      await clickRead(page);
      for (const t of ['level', 'salt', 'note']) await waitStatus(page, t, 'ok', 3000);
      const r = (await reqs(page)).filter(x => x.url.includes('/reading/2/'));
      const span = Math.max(...r.map(x => x.at)) - Math.min(...r.map(x => x.at));
      check('慢测线冷开首读 3 个请求', r.length === 3, '实际 ' + r.length);
      check('慢测线发起跨度 ≤120ms（实测 ' + span.toFixed(2) + 'ms）', span <= 120);
      await context.close();
    }

    // ---------- 3. 单项失败：其余可查、失败项可单独重试成功 ----------
    {
      const { context, page } = await freshPage(browser);
      await pickLine(page, 4);
      await clickRead(page);
      await waitStatus(page, 'level', 'ok');
      await waitStatus(page, 'note', 'ok');
      await waitStatus(page, 'salt', 'error');
      const lv = await rowState(page, 'level');
      const nt = await rowState(page, 'note');
      const sa = await rowState(page, 'salt');
      check('盐度失败时水位仍可查', lv.status === 'ok' && lv.text.includes('4号'), JSON.stringify(lv));
      check('盐度失败时记录仍可查', nt.status === 'ok' && nt.text.includes('4号'), JSON.stringify(nt));
      check('盐度显示失败且出现重试按钮', sa.status === 'error' && sa.retryVisible, JSON.stringify(sa));
      check('失败信息不遮盖其他栏', lv.text.includes('level') && nt.text.includes('note'));

      const countOf = (all, re) => all.filter(x => re.test(x.url)).length;
      const beforeAll = await reqs(page);
      const saltBefore = countOf(beforeAll, /\/reading\/4\/salt/);
      const otherBefore = countOf(beforeAll, /\/reading\/4\/(level|note)/);
      await page.click('.item[data-type="salt"] .retry');
      await waitStatus(page, 'salt', 'ok');
      const after = await reqs(page);
      const saltAfter = countOf(after, /\/reading\/4\/salt/);
      const otherAfter = countOf(after, /\/reading\/4\/(level|note)/);
      check('重试只重读盐度一项', saltAfter === saltBefore + 1 && otherAfter === otherBefore, 'salt ' + saltBefore + '→' + saltAfter + ', other ' + otherBefore + '→' + otherAfter);
      check('盐度重试后成功', (await rowState(page, 'salt')).text.includes('4号 salt'));
      check('重试期间水位/记录未被清空', (await rowState(page, 'level')).status === 'ok' && (await rowState(page, 'note')).status === 'ok');
      await context.close();
    }

    // ---------- 4. 切换测线：旧线晚到响应不得混入当前结果 ----------
    {
      const { context, page } = await freshPage(browser);
      await pickLine(page, 2);                 // 2 号线慢（520ms）
      await clickRead(page);
      await page.waitForTimeout(60);           // 等请求发出，但远未返回
      await pickLine(page, 1);                 // 立刻切到 1 号线并读取
      await clickRead(page);
      for (const t of ['level', 'salt', 'note']) await waitStatus(page, t, 'ok');
      // 1 号线约 280ms 先返回；此时 2 号线仍在途
      let shown = await page.locator('.item .val').allTextContents();
      check('当前测线只显示 1号 内容', shown.every(t => t.includes('1号')), JSON.stringify(shown));
      // 等到 2 号线晚到的响应全部落地
      await page.waitForTimeout(450);
      shown = await page.locator('.item .val').allTextContents();
      check('旧线晚到响应未覆盖当前栏位', shown.every(t => t.includes('1号')), JSON.stringify(shown));
      // 切回 2 号线：它自己的结果应已保存在各自栏位
      await pickLine(page, 2);
      const states = [];
      for (const t of ['level', 'salt', 'note']) states.push(await rowState(page, t));
      check('切回旧线后三项结果各自归位', states.every((s, i) => s.status === 'ok' && s.text.includes('2号')), JSON.stringify(states));
      await context.close();
    }

    // ---------- 5. 全部成功后再次读取：不重复发起 ----------
    {
      const { context, page } = await freshPage(browser);
      await pickLine(page, 3);
      await clickRead(page);
      for (const t of ['level', 'salt', 'note']) await waitStatus(page, t, 'ok');
      const n1 = (await reqs(page)).length;
      await clickRead(page);
      await page.waitForTimeout(100);
      const n2 = (await reqs(page)).length;
      check('已成功项不重复请求', n1 === 3 && n2 === 3, 'n1=' + n1 + ' n2=' + n2);
      await context.close();
    }
  } finally {
    await browser.close();
  }
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
