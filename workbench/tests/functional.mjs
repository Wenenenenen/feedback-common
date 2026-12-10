// 验收脚本：真实浏览器里检查交接板草稿随标签页保留、说明页地址直达、
// 前进后退回到对应说明、交班后旧备注不可找回，以及交接板文档不重复请求。
// 运行：cd workbench && node tests/functional.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
process.chdir(here);

// Playwright 通常装在全局；优先本目录解析，找不到时退回全局 node_modules。
function loadPlaywright() {
  const candidates = ['playwright', path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'playwright')];
  for (const id of candidates) {
    try { return require(id); } catch (ignored) { /* 继续尝试 */ }
  }
  throw new Error('找不到 playwright，可设 NODE_PATH="$(npm root -g)" 后运行');
}
const { chromium } = loadPlaywright();

// 构建产物
fs.mkdirSync('../dist', { recursive: true });
fs.copyFileSync('../index.html', '../dist/index.html');
const srv = require('../server.cjs');

const failures = [];
const check = (name, cond, extra) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra === undefined ? '' : ' — ' + JSON.stringify(extra)));
  if (!cond) failures.push(name);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + srv.address().port;
const hits = async () => Number(await (await fetch(origin + '/hits')).text());

const boardValue = (p) => p.locator('#draft').inputValue();
const visible = (p, id) => p.locator('#' + id).isVisible();
const currentTitle = (p) => p.locator('#page-title').textContent();

async function newPage(browser) {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  p.setDefaultTimeout(6000);
  return { ctx, p };
}

let browser = await chromium.launch();

try {
  // ---------------- 1. 基本：文档结构、直达地址、标题 ----------------
  {
    const { ctx, p } = await newPage(browser);
    await p.goto(origin + '/board');
    check('交接板为默认文档，显示交接板', (await visible(p, 'view-board')) && (await currentTitle(p)) === '交接板');
    for (const [pathName, id, title] of [['/glossary', 'view-glossary', '温区释义'], ['/limits', 'view-limits', '停窑边界']]) {
      await p.goto(origin + pathName);
      check(`${pathName} 可直达且显示${title}`, (await visible(p, id)) && (await currentTitle(p)) === title);
      check(`${pathName} 不显示交接板输入框`, !(await visible(p, 'draft')));
    }
    await ctx.close();
  }

  // ---------------- 2. 草稿随标签页保留，翻两份说明都接得着写 ----------------
  {
    const before = await hits();
    const { ctx, p } = await newPage(browser);
    await p.goto(origin + '/board');
    const base = await hits();
    await p.locator('#draft').pressSequentially('西侧第三排窑车复检');
    const typed = await boardValue(p);
    check('键盘输入写入草稿', typed === '西侧第三排窑车复检', typed);
    check('输入后状态未被误报为已交班', (await p.locator('#status').textContent()) === '');

    // 先翻温区释义，返回
    await p.click('nav a:has-text("温区释义")');
    check('翻到温区释义后地址为 /glossary', (new URL(p.url())).pathname === '/glossary');
    check('温区释义页不显示交接板', !(await visible(p, 'view-board')));
    await p.goBack();
    check('返回后回到交接板', (await visible(p, 'view-board')) && (await currentTitle(p)) === '交接板');
    check('返回后草稿仍在', (await boardValue(p)) === typed, await boardValue(p));

    // 再翻停窑边界，返回
    await p.click('nav a:has-text("停窑边界")');
    check('翻到停窑边界后地址为 /limits', (new URL(p.url())).pathname === '/limits');
    await p.goBack();
    check('再次返回草稿仍在', (await boardValue(p)) === typed, await boardValue(p));

    // 连续翻两份后返回
    await p.click('nav a:has-text("温区释义")');
    await p.click('nav a:has-text("停窑边界")');
    await p.goBack();
    await p.goBack();
    check('连翻两份后返回仍是交接板且草稿在', (await visible(p, 'view-board')) && (await boardValue(p)) === typed);

    // 继续接着写（把光标放到末尾继续输入）
    await p.locator('#draft').focus();
    await p.locator('#draft').press('End');
    await p.locator('#draft').pressSequentially('，南侧风机待查');
    const longer = await boardValue(p);
    check('回到交接板后可继续接着写', longer.endsWith('，南侧风机待查'), longer);
    await p.click('nav a:has-text("温区释义")');
    await p.goBack();
    check('续写内容也随标签页保留', (await boardValue(p)) === longer);

    check('同一标签页来回浏览说明期间交接板文档零新增请求',
      (await hits()) === base, { base, now: await hits() });
    await ctx.close();
    void before;
  }

  // ---------------- 3. 前进后退回到相应说明 ----------------
  {
    const { ctx, p } = await newPage(browser);
    await p.goto(origin + '/board');
    await p.click('nav a:has-text("温区释义")');
    await p.click('nav a:has-text("停窑边界")');
    check('前进前位于停窑边界', (new URL(p.url())).pathname === '/limits' && (await visible(p, 'view-limits')));
    await p.goBack();
    check('后退一步回到温区释义', (new URL(p.url())).pathname === '/glossary' && (await visible(p, 'view-glossary')) && (await currentTitle(p)) === '温区释义');
    await p.goBack();
    check('再后退回到交接板', (new URL(p.url())).pathname === '/board' && (await visible(p, 'view-board')));
    await p.goForward();
    check('前进一步回到温区释义', (new URL(p.url())).pathname === '/glossary' && (await visible(p, 'view-glossary')));
    await p.goForward();
    check('再前进一步回到停窑边界', (new URL(p.url())).pathname === '/limits' && (await visible(p, 'view-limits')));
    // 页面标题和当前页标记随导航变化
    check('停窑边界页高亮当前项', (await p.locator('nav a[aria-current="page"]').textContent()) === '停窑边界');
    await ctx.close();
  }

  // ---------------- 4. 交班后旧备注清除，历史位置也找不回 ----------------
  {
    const { ctx, p } = await newPage(browser);
    await p.goto(origin + '/board');
    await p.fill('#draft', '三号窑换火嘴');
    await p.click('nav a:has-text("温区释义")');   // 历史里存有交班前的交接板位置
    await p.goBack();
    check('交班前草稿在', (await boardValue(p)) === '三号窑换火嘴');
    await p.click('#send');
    check('交班后输入框清空', (await boardValue(p)) === '');
    check('交班后给出已交班提示', (await p.locator('#status').textContent()).includes('已交班'));
    // 使用历史位置：后退到说明，再前进/后退回到交接板
    await p.click('nav a:has-text("停窑边界")');
    await p.goBack();
    check('交班后返回交接板仍是空', (await boardValue(p)) === '', await boardValue(p));
    await p.goForward(); // limits
    await p.goBack();
    check('再次经历史位置返回仍空', (await boardValue(p)) === '');
    // 交班后重新键入应可继续，但旧字不应回来
    await p.fill('#draft', '夜班补充：二号窑观察');
    await p.click('nav a:has-text("温区释义")');
    await p.goBack();
    check('交班后新备注可保存，旧字未复活', (await boardValue(p)) === '夜班补充：二号窑观察');
    await ctx.close();
  }

  // ---------------- 5. 标签页隔离 ----------------
  {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    const q = await ctx.newPage();
    p.setDefaultTimeout(6000); q.setDefaultTimeout(6000);
    await p.goto(origin + '/board');
    await p.fill('#draft', '甲标签页的未交班备注');
    await q.goto(origin + '/board');
    check('新标签页首次打开交接板是空的', (await q.locator('#draft').inputValue()) === '');
    await q.fill('#draft', '乙标签页的备注');
    await q.click('nav a:has-text("温区释义")'); await q.goBack();
    check('另一标签页的草稿互不串', (await q.locator('#draft').inputValue()) === '乙标签页的备注');
    await p.click('nav a:has-text("温区释义")'); await p.goBack();
    check('甲标签页草稿未被乙覆盖', (await p.locator('#draft').inputValue()) === '甲标签页的未交班备注');
    await ctx.close();
  }

  // ---------------- 6. 浏览器不保留离开的页面时，交接板文档零新增请求 ----------------
  {
    // 关闭前进后退缓存：模拟“浏览器没保留离开的页面”，返回时页面整页重开。
    const b2 = await chromium.launch({ args: ['--disable-features=BackForwardCache'] });
    try {
      const before = await hits();
      const { ctx, p } = await newPage(b2);
      await p.goto(origin + '/board');
      const base = await hits();
      await p.fill('#draft', '关掉缓存也要保留的字');
      for (let i = 0; i < 3; i++) {
        await p.click('nav a:has-text("温区释义")');
        await p.goBack();
        await p.click('nav a:has-text("停窑边界")');
        await p.goBack();
      }
      check('无 bfcache 时往返说明仍回到交接板', (await visible(p, 'view-board')) && (new URL(p.url())).pathname === '/board');
      check('无 bfcache 时草稿仍在', (await boardValue(p)) === '关掉缓存也要保留的字', await boardValue(p));
      check('首次打开后往返说明，交接板文档零新增请求',
        (await hits()) === base, { base, now: await hits() });
      await ctx.close();
      void before;
    } finally {
      await b2.close();
    }
  }

  // ---------------- 6b. 直接改地址往返（整页导航）也不重复取交接板文档 ----------------
  {
    const b2 = await chromium.launch({ args: ['--disable-features=BackForwardCache'] });
    try {
      const { ctx, p } = await newPage(b2);
      await p.goto(origin + '/board');
      const base = await hits();
      await p.fill('#draft', '直接改地址也要保留');
      // 用 location 直接跳到说明页（不经站内链接），再后退回到交接板
      for (const pathName of ['/glossary', '/limits']) {
        await p.evaluate((to) => { location.href = to; }, pathName);
        await p.waitForURL((u) => new URL(u).pathname === pathName);
        check(`直接跳到 ${pathName} 显示对应说明`, (await visible(p, pathName === '/glossary' ? 'view-glossary' : 'view-limits')));
        await p.goBack();
        await p.waitForURL((u) => new URL(u).pathname === '/board' || new URL(u).pathname === '/');
        check(`整页返回交接板后草稿仍在 (${pathName})`, (await boardValue(p)) === '直接改地址也要保留', await boardValue(p));
      }
      check('整页往返两次，交接板文档零新增请求', (await hits()) === base, { base, now: await hits() });
      await ctx.close();
    } finally {
      await b2.close();
    }
  }

  // ---------------- 7. 整页刷新后草稿仍在（同标签页） ----------------
  {
    const { ctx, p } = await newPage(browser);
    await p.goto(origin + '/board');
    await p.fill('#draft', '刷新前的草稿');
    await p.reload();
    check('刷新后仍是交接板', await visible(p, 'view-board'));
    check('刷新后草稿仍保留（同标签页）', (await boardValue(p)) === '刷新前的草稿', await boardValue(p));
    await ctx.close();
  }
} catch (err) {
  console.error(err);
  failures.push('脚本异常：' + err.message);
} finally {
  await browser.close();
  srv.closeAllConnections();
  srv.close();
}

if (failures.length) {
  console.error('\nFAILED:\n - ' + failures.join('\n - '));
  process.exit(1);
}
console.log('\n全部通过');
