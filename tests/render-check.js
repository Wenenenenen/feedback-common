/* 页面渲染检查：控制台错误、画布、交互、主题、手机宽度、横向溢出 */
const { chromium } = require('playwright');

const URL = 'file://' + process.argv[2] + '/index.html';

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const checks = [];
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  await page.goto(URL);
  await page.waitForTimeout(600);

  // 首帧：样本已自动加载
  const meta = await page.locator('#mActors').textContent();
  checks.push(['首帧自动载入样本(角色数=3)', meta.trim() === '3']);
  const canvasW = await page.locator('#chart').evaluate((c) => c.width);
  checks.push(['画布已绘制(宽度>0)', canvasW > 100]);

  // 目标芯片随拍变化
  await page.fill('#beatInput', '5');
  await page.click('#btnGo');
  const chip5 = await page.locator('#targetChipText').textContent();
  checks.push(['第5拍目标=角色2', chip5.includes('角色2')]);
  await page.fill('#beatInput', '10');
  await page.click('#btnGo');
  const chip10 = await page.locator('#targetChipText').textContent();
  checks.push(['第10拍嘲讽强制角色3', chip10.includes('角色3') && chip10.includes('嘲讽')]);
  await page.fill('#beatInput', '13');
  await page.click('#btnGo');
  const chip13 = await page.locator('#targetChipText').textContent();
  checks.push(['第13拍嘲讽到期', !chip13.includes('嘲讽')]);

  // 非法拍号
  await page.fill('#beatInput', '-3');
  await page.click('#btnGo');
  const errVisible = await page.locator('#errorBanner').isVisible();
  checks.push(['非法拍号显示内联错误', errVisible]);

  // 区间表当前行高亮 + 点击行跳转
  const rowCount = await page.locator('#segTable tbody tr').count();
  checks.push(['区间表有数据行', rowCount >= 4]);

  // 固定角色
  await page.locator('#actorTable tbody tr').nth(0).click();
  const legendCount = await page.locator('#legend .legend-chip').count();
  checks.push(['点击角色行固定曲线', legendCount === 1]);

  // 导出弹窗
  await page.click('#btnExport');
  const modalOpen = await page.locator('#exportModal.show').count();
  const exportText = await page.locator('#exportText').textContent();
  let parsed = null;
  try { parsed = JSON.parse(exportText); } catch (_) { /* */ }
  checks.push(['导出弹窗打开', modalOpen === 1]);
  checks.push(['导出 JSON 合法且含截止拍', !!parsed && parsed.intervals.length >= 4 &&
    parsed.intervals[parsed.intervals.length - 1].endBeat === 20]);
  const halfOpen = parsed.intervals.every((iv, i, arr) => i === 0 || iv.start === arr[i - 1].end);
  checks.push(['半开区间首尾相接', halfOpen]);
  await page.click('#btnCloseExport');

  // 主题切换不报错且颜色生效
  await page.click('#btnTheme');
  await page.waitForTimeout(150);
  const bgDark = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await page.click('#btnTheme');
  await page.waitForTimeout(150);
  const bgLight = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  checks.push(['浅深主题背景不同', bgDark !== bgLight]);
  await page.click('#btnTheme'); // 回到系统

  // 悬停 tooltip
  const box = await page.locator('#chart').boundingBox();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.waitForTimeout(200);
  const ttVisible = await page.locator('#tooltip.show').count();
  const ttRows = await page.locator('#tooltip .tt-row').count();
  checks.push(['悬停出现十字提示且列出全部3角色', ttVisible === 1 && ttRows === 3]);

  // 播放（按切换点步进）
  await page.selectOption('#speed', 'boundary');
  await page.click('#btnPlay');
  await page.waitForTimeout(800);
  const playingBeat = await page.locator('#beatInput').inputValue();
  checks.push(['播放后拍号推进', playingBeat !== '0']);
  await page.click('#btnPlay');

  // 手机宽度：无横向溢出，表格在容器内滚动
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  checks.push(['手机宽度无页面横向溢出', !overflow]);
  const tableScroll = await page.locator('#segTable').evaluate((t) => {
    const sc = t.closest('.table-scroll');
    return sc.scrollWidth >= t.scrollWidth - 1;
  });
  checks.push(['宽表格位于滚动容器内', tableScroll]);
  const gutter = await page.evaluate(() => {
    const s = getComputedStyle(document.body);
    return s.paddingLeft;
  });
  checks.push(['手机侧栏间距 >=16px', parseFloat(gutter) >= 16]);

  // 重新导入内嵌样本（样本按钮）
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.click('#btnSample');
  await page.waitForTimeout(300);
  const afterReload = await page.locator('#mSegments').textContent();
  checks.push(['重新载入样本正常', afterReload.trim() === '4']);

  // 大数据集：10^12 拍、64 角色、20 万事件
  const big = buildBig();
  await page.evaluate((data) => {
    window.__big = JSON.stringify(data);
  }, big);
  const t0 = Date.now();
  await page.evaluate(() => window.Engine && null); // 确保引擎在页面内
  const bigResult = await page.evaluate((text) => {
    const t1 = performance.now();
    const m = window.Engine.parseInput(text);
    const r = window.Engine.simulate(m);
    const ms = performance.now() - t1;
    // 模拟页面预采样
    const K = 1400;
    for (let k = 0; k <= K; k++) {
      const t = m.until * BigInt(k) / BigInt(K);
      window.Engine.snapshot(m, r, t);
    }
    return { ms, segments: r.segments.length, actors: m.actorIds.length, until: m.until.toString() };
  }, JSON.stringify(big));
  checks.push([`20万事件/10^12拍演算 <6s（实测 ${Math.round(bigResult.ms)}ms，${bigResult.segments} 段）`, bigResult.ms < 6000]);

  console.log('--- 检查结果 ---');
  let fail = 0;
  for (const [name, ok] of checks) {
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + name);
    if (!ok) fail++;
  }
  console.log('--- 控制台错误 ---');
  console.log(errors.length ? errors.join('\n') : '(无)');
  await browser.close();
  process.exit(fail || errors.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

function buildBig() {
  const N = 64, T = 1e12;
  const events = [];
  for (let i = 1; i <= N; i++) {
    events.push({ op: 'set', at: 0, id: i, score: 50, rate: (i % 7) - 3, enabled: true });
  }
  let seed = 42;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let k = 0; k < 200000 - N; k++) {
    const at = Math.floor(rand() * T);
    const id = 1 + Math.floor(rand() * N);
    if (rand() < 0.85) {
      events.push({
        op: 'set', at, id,
        score: Math.floor(rand() * 1000) - 500,
        rate: Math.floor(rand() * 11) - 5,
        enabled: rand() < 0.92,
      });
    } else {
      events.push({ op: 'taunt', at, end: at + 1 + Math.floor(rand() * 1000), id });
    }
  }
  return { until: T, threshold: 3, actors: Array.from({ length: N }, (_, i) => i + 1), events };
}
