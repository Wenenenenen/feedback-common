/* 浏览器内 12 万规模性能：node test/perf.browser.js */
const path = require('path');
const { chromium } = require(path.join(process.env.HOME,
  '.nvm/versions/node/v22.23.2/lib/node_modules/playwright'));

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('file://' + path.join(__dirname, '..', 'index.html'));

  // 在页面内构造 12 万事件 + 3 万查询并填入
  const payload = await page.evaluate(() => {
    const k = 8, per = 12500;
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const events = [];
    for (let a = 1; a <= k; a++) {
      for (let s = 1; s <= per; s++) {
        const ev = { actor: a, seq: s, after: [] };
        if (s > 1 && a > 1 && rnd() < 0.3) ev.after = [[1 + Math.floor(rnd() * (a - 1)), 1 + Math.floor(rnd() * s)]];
        events.push(ev);
      }
    }
    for (let i = events.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [events[i], events[j]] = [events[j], events[i]];
    }
    const caps = {};
    for (let a = 1; a <= k; a++) caps[a] = 8000 + Math.floor(rnd() * 6000);
    const queries = [];
    for (let i = 0; i < 20000; i++) {
      queries.push([
        [1 + Math.floor(rnd() * k), 1 + Math.floor(rnd() * per)],
        [1 + Math.floor(rnd() * k), 1 + Math.floor(rnd() * per)]
      ]);
    }
    document.getElementById('json-input').value = JSON.stringify({ events, caps, queries });
    return { events: events.length, queries: queries.length, bytes: document.getElementById('json-input').value.length };
  });
  console.log('构造数据：', payload.events, '事件 +', payload.queries, '查询，JSON',
    (payload.bytes / 1048576).toFixed(1), 'MB');

  const t0 = Date.now();
  await page.locator('#btn-parse').click();
  await page.waitForSelector('#sec-lanes canvas', { timeout: 60000 });
  const t1 = Date.now();
  console.log('点击解析到工作区渲染：', t1 - t0, 'ms');

  const stats = await page.evaluate(() => ({
    events: document.getElementById('stat-events').textContent,
    incut: document.getElementById('stat-incut').textContent,
    storage: document.getElementById('stat-storage').textContent,
    canvases: document.querySelectorAll('#lanes canvas').length,
    queryRows: document.querySelectorAll('#query-tbody tr').length,
    cutSummary: document.getElementById('cut-summary').textContent.slice(0, 80)
  }));
  console.log('统计：', JSON.stringify(stats, null, 0));

  // 调一个 cap 触发 recompute + 全量重绘
  const t2 = Date.now();
  await page.locator('.cap-input[data-actor="1"]').fill('2000');
  await page.locator('.cap-input[data-actor="1"]').dispatchEvent('change');
  await page.waitForTimeout(300);
  const t3 = Date.now();
  console.log('cap 调整重算+重绘：', t3 - t2, 'ms，新截面',
    await page.locator('#stat-incut').innerText());

  // 追溯一条依赖链
  const hasFirstCut = await page.locator('.first-cut').count();
  if (hasFirstCut) {
    await page.locator('.first-cut').first().click();
    await page.waitForSelector('.chain-panel', { timeout: 10000 });
    console.log('依赖链：', (await page.locator('.chain-panel h3').innerText()));
  }

  // 导出
  await page.locator('#btn-build-export').click();
  await page.waitForSelector('#export-out:not([hidden])');
  const exportSize = await page.locator('#export-out').evaluate(el => el.textContent.length);
  console.log('导出 JSON 大小：', (exportSize / 1048576).toFixed(2), 'MB');

  // 翻页响应
  const t4 = Date.now();
  await page.locator('#pg-next').click();
  await page.waitForTimeout(100);
  console.log('查询翻页：', Date.now() - t4, 'ms，页信息',
    await page.locator('#pg-info').innerText());

  console.log(errors.length ? '页面错误：' + errors.join(' | ') : '无页面错误');
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
