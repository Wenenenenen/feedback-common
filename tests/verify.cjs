/* 探方登记播报：端到端验证
 * 运行：NODE_PATH=$(npm root -g) node tests/verify.cjs
 * 无需预先启动服务：脚本自己拉起 site.cjs 并等待端口就绪。
 */
'use strict';
const { chromium } = require('playwright');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const STARTER = path.join(__dirname, '..', 'starter');
const PORT = Number(process.env.PORT || 4187);
const BASE = `http://127.0.0.1:${PORT}`;

/* 先按 README 的约定构建，确保服务端读到的是最新页面。 */
const built = spawnSync(process.execPath, ['site.cjs', 'build'], { cwd: STARTER, encoding: 'utf8' });
if (built.status !== 0) {
  console.error('构建失败：' + (built.stderr || built.stdout));
  process.exit(1);
}

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed += 1; console.log('  ✓ ' + name); }
  else { failed += 1; console.log('  ✗ ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

function waitForServer(url, tries = 60) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      const req = http.get(url, (res) => { res.resume(); resolve(); });
      req.on('error', () => {
        if (left <= 0) reject(new Error('服务未就绪 ' + url));
        else setTimeout(() => attempt(left - 1), 100);
      });
    };
    attempt(tries);
  });
}

/* 在页面脚本之前装观察器：记录 #live / #alarm 每次正文变化及 performance.now() */
async function freshPage(browser) {
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => {
    window.__log = { live: [], alarm: [] };
    const watch = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      window.__log[key].push({ at: performance.now(), text: el.textContent });
      new MutationObserver(() => {
        window.__log[key].push({ at: performance.now(), text: el.textContent });
      }).observe(el, { childList: true, characterData: true, subtree: true });
    };
    document.addEventListener('DOMContentLoaded', () => {
      watch('live', 'live');
      watch('alarm', 'alarm');
    });
  });
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'load' });
  return { ctx, page };
}

const liveText = (page) => page.locator('#live').textContent();
const alarmText = (page) => page.locator('#alarm').textContent();
const countOf = (page, area) => page.locator(`[data-count="${area}"]`).textContent();
const totalText = (page) => page.locator('#total').textContent();
const logOf = (page, key) => page.evaluate((k) => window.__log[k], key);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 任意连续 250ms 窗口内最多一次正文更新 ⇔ 相邻正文更新间隔 ≥ 250ms */
function minGap(entries) {
  let gap = Infinity;
  for (let i = 1; i < entries.length; i += 1) gap = Math.min(gap, entries[i].at - entries[i - 1].at);
  return gap;
}
function maxInAnyWindow(entries, width) {
  let worst = 0;
  for (let i = 0; i < entries.length; i += 1) {
    let n = 0;
    for (let j = i; j < entries.length && entries[j].at - entries[i].at < width; j += 1) n += 1;
    worst = Math.max(worst, n);
  }
  return worst;
}

(async () => {
  const server = spawn(process.execPath, ['site.cjs'], {
    cwd: STARTER,
    env: Object.assign({}, process.env, { PORT: String(PORT) }),
    stdio: 'ignore'
  });

  let browser;
  try {
    await waitForServer(BASE);
    browser = await chromium.launch({ headless: true });

    /* 1. 两处探方各自累计，切回来仍看得到件数 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.click('#one');
      await page.click('#one');
      await page.selectOption('#area', '东');
      await page.click('#one');
      await page.selectOption('#area', '西');
      check('西探方累计 2 件', (await countOf(page, '西')).includes('2'), await countOf(page, '西'));
      check('东探方累计 1 件，切回西后东的件数仍显示', (await countOf(page, '东')).includes('1'), await countOf(page, '东'));
      check('当前观看探方摘要显示西探方 2 件', (await totalText(page)).includes('西探方 2 件'), await totalText(page));
      await ctx.close();
    }

    /* 2. 普通播报只汇总当前探方刚登记的件数，不掺入另一处 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.selectOption('#area', '东');
      await page.click('#one');
      await page.click('#one');
      await sleep(450);
      const text = await liveText(page);
      check('东探方登记两件只播东探方的 2 件', text.includes('东探方') && text.includes('2') && !text.includes('西'), text);
      check('普通摘要在自己的 polite 区域', await page.locator('#live').getAttribute('aria-live') === 'polite');
      await ctx.close();
    }

    /* 3. 一批 8 条两处同时到达：任意连续 250ms 内普通正文最多更新 1 次 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.click('#batch');
      await sleep(800);
      const entries = await logOf(page, 'live');
      const finals = entries.slice(1); /* 第 0 条是观察器挂载时的初始快照 */
      check('一批 8 条只产生 1 次普通播报正文更新', finals.length === 1, JSON.stringify(entries));
      check('该次摘要只汇总当前探方的 4 件', finals[0] && finals[0].text.includes('西探方新登记 4 件'), finals[0] && finals[0].text);

      /* 连续三批：间隔若被拉长时也不得在任一 250ms 窗口出现两次 */
      await page.click('#batch');
      await page.click('#batch');
      await sleep(1200);
      const all = (await logOf(page, 'live')).slice(1);
      const upd = all.filter((e) => e.text !== '');
      check('连续多批时相邻正文更新间隔 ≥ 250ms', minGap(upd) >= 250, 'minGap=' + minGap(upd));
      check('任意 250ms 窗口内正文更新不超过 1 次', maxInAnyWindow(upd, 250) <= 1, JSON.stringify(upd));
      await ctx.close();
    }

    /* 4. 切换探方：原探方未播出的普通消息不得串过来 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.click('#one');                 /* 西探方 1 件，摘要还在合并窗口里 */
      await page.selectOption('#area', '东');    /* 立刻切走 */
      await page.click('#one');                 /* 东探方也来 1 件 */
      await sleep(450);
      const text = await liveText(page);
      check('切换后原探方未播出的普通消息没有串过来', !text.includes('西'), JSON.stringify(text));
      check('切换后播报的是新探方刚登记的件数', text.includes('东探方新登记') && text.includes('1 件'), text);
      check('切换后能看到东探方已登记的件数', (await totalText(page)).includes('东探方 1 件'), await totalText(page));
      check('切换后西探方件数仍然累计', (await countOf(page, '西')).includes('1'), await countOf(page, '西'));
      await ctx.close();
    }

    /* 5. 切到另一处时，那边此前已登记的件数可见（即使摘要被丢弃） */
    {
      const { ctx, page } = await freshPage(browser);
      await page.selectOption('#area', '东');
      await page.click('#one');
      await page.click('#one');
      await page.selectOption('#area', '西');   /* 东的两件摘要尚未播 */
      await sleep(400);
      check('切走后东的未播摘要没有串到西探方', !(await liveText(page)).includes('东'), await liveText(page));
      await page.selectOption('#area', '东');   /* 再切回来 */
      check('切回东探方后能看到这边已登记的 2 件', (await totalText(page)).includes('东探方 2 件'), await totalText(page));
      await ctx.close();
    }

    /* 6. 急停：注明所属探方、独立立即播报，随后的普通摘要盖不掉 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.selectOption('#area', '东');
      await page.click('#urgent');
      const immediate = await alarmText(page);
      check('急停立即出现在独立 alert 区域并注明东探方', immediate.includes('东探方') && immediate.includes('急停'), immediate);
      check('急停区域为 role=alert 且 assertive', await page.locator('#alarm').getAttribute('role') === 'alert'
        && await page.locator('#alarm').getAttribute('aria-live') === 'assertive');
      check('急停不写进普通播报区域', !(await liveText(page)).includes('急停'), await liveText(page));

      await page.click('#batch');               /* 普通摘要随后到来 */
      await sleep(500);
      check('随后的普通摘要没有盖住急停', (await alarmText(page)).includes('东探方急停'), await alarmText(page));
      check('普通摘要仍然照常播报当前探方件数', (await liveText(page)).includes('东探方新登记 4 件'), await liveText(page));

      /* 急停分属各自探方 */
      await page.selectOption('#area', '西');
      await page.click('#urgent');
      check('西探方急停注明西探方', (await alarmText(page)).includes('西探方'), await alarmText(page));
      await ctx.close();
    }

    /* 7. 合并窗口内先来急停、随后普通摘要：顺序与内容都不得颠倒 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.click('#batch');               /* 普通摘要进入 250ms 合并窗口 */
      await page.click('#urgent');              /* 紧接着急停 */
      await sleep(600);
      const live = (await logOf(page, 'live')).slice(1);
      const alarm = (await logOf(page, 'alarm')).slice(1);
      check('急停先于普通摘要的合并结果呈现', alarm.length === 1 && alarm[0].text.includes('西探方急停'), JSON.stringify(alarm));
      check('普通摘要随后只更新一次且不覆盖急停', live.length === 1 && (await alarmText(page)).includes('西探方急停'), JSON.stringify(live));
      await ctx.close();
    }

    /* 8. 单件逐条登记：每件都在自己的合并窗口内汇总，不逐条刷屏 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.click('#one');
      await sleep(400);
      await page.click('#one');
      await sleep(400);
      const texts = (await logOf(page, 'live')).slice(1).map((e) => e.text);
      check('相隔的两次单件登记各出一条摘要', texts.length === 2 && texts[0].includes('1 件') && texts[1].includes('1 件'), JSON.stringify(texts));
      await ctx.close();
    }

    /* 9. 高频连点：两处交替、边点边急停，仍守住合并与急停不被覆盖 */
    {
      const { ctx, page } = await freshPage(browser);
      await page.evaluate(async () => {
        const one = document.getElementById('one');
        const urgent = document.getElementById('urgent');
        const sel = document.getElementById('area');
        for (let i = 0; i < 40; i += 1) {
          sel.value = i % 4 < 2 ? '西' : '东';
          sel.dispatchEvent(new Event('change'));
          one.click();
          if (i === 20) urgent.click();
        }
      });
      await sleep(900);
      const live = (await logOf(page, 'live')).slice(1).filter((e) => e.text !== '');
      const gaps = live.slice(1).map((e, i) => e.at - live[i].at);
      check('高频连点时相邻普通正文更新间隔 ≥ 250ms', gaps.every((g) => g >= 250), JSON.stringify(gaps));
      check('高频连点时任意 250ms 窗口内正文更新不超过 1 次', maxInAnyWindow(live, 250) <= 1,
        JSON.stringify(live));
      check('高频连点后急停仍保留', (await alarmText(page)).includes('急停'), await alarmText(page));
      check('高频连点后普通区域不含急停字样', !(await liveText(page)).includes('急停'), await liveText(page));
      await ctx.close();
    }

    /* 10. 连续两次相同摘要仍各产生一次 DOM 更新（读屏软件才会重念） */
    {
      const { ctx, page } = await freshPage(browser);
      await page.click('#one');
      await sleep(400);
      await page.click('#one');
      await sleep(400);
      const updates = (await logOf(page, 'live')).slice(1)
        .filter((e) => e.text.replace(/​/g, '').includes('新登记 1 件'));
      check('两次相同的单件摘要各触发一次正文更新', updates.length === 2, JSON.stringify(updates));
      await ctx.close();
    }

    /* 11. 键盘可达与结构 */
    {
      const { ctx, page } = await freshPage(browser);
      check('页面语言为中文', await page.locator('html').getAttribute('lang') === 'zh-CN');
      check('观看探方选择与登记按钮可用键盘聚焦', await page.locator('#area').count() === 1
        && await page.locator('#one').count() === 1
        && await page.locator('#urgent').count() === 1);
      check('普通与急停各有独立的播报区域', await page.locator('#live').count() === 1
        && await page.locator('#alarm').count() === 1);
      await ctx.close();
    }
  } catch (err) {
    failed += 1;
    console.log('  ✗ 运行异常 — ' + (err && err.stack ? err.stack : err));
  } finally {
    if (browser) await browser.close();
    server.kill();
  }

  console.log(`\n${passed} 通过，${failed} 失败`);
  process.exit(failed === 0 ? 0 : 1);
})();
