'use strict';
// 无头浏览器端到端测试（独立目录，仅通过路径访问页面）
const path = require('path');
const { chromium } = require('playwright');

const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');
let pass = 0, fail = 0;
const ok = (n, c, extra) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); } };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(PAGE);

  console.log('1) 初始渲染与样例');
  await page.click('#sample-btn');
  await page.waitForSelector('#replay-panel:not([hidden])');
  ok('无控制台错误', errors.length === 0, errors);
  const stepCount = await page.textContent('#step-counter');
  ok('步数 0/2', stepCount.trim() === '0 / 2', stepCount);
  ok('区块统计=2', (await page.textContent('#st-chunks')) === '2');
  ok('事件统计=2', (await page.textContent('#st-events')) === '2');

  console.log('2) 关键帧还原与引擎逐帧一致（样例各帧）');
  const sampleChecks = await page.evaluate(() => {
    const A = window.__lightReplay;
    const out = [];
    for (let t = 0; t < A.eng.steps.length; t++) {
      const snap = A.frameAt(t);
      out.push(snap.map(d => [d.loaded, Array.from(d.light)]));
    }
    return out;
  });
  // 用独立引擎逐事件回放对照
  const engineMod = require(path.join(__dirname, '..', 'engine.js'));
  const sample = { "chunks": [{ "at": [0, 0, 0], "cells": [{ "at": [15, 3, 3], "emit": [7, 2, 0] }] }, { "at": [1, 0, 0], "cells": [] }], "events": [{ "op": "unload", "chunk": [0, 0, 0] }, { "op": "load", "chunk": [0, 0, 0] }] };
  const ref = new engineMod.LightEngine(); ref.load(sample);
  // 手动逐帧参考
  const refFrames = [];
  {
    const e = new engineMod.LightEngine(); e.load({ chunks: sample.chunks, events: [] });
    refFrames.push(e.list.map(c => [c.loaded, Array.from(c.light)]));
    sample.events.forEach((ev, i) => {
      const op = ev.op;
      const c = e.ensureChunk(ev.chunk[0], ev.chunk[1], ev.chunk[2], op === 'load');
      if (op === 'unload' || op === 'load') e._eventLoadUnload(i, op, c, ev);
      refFrames.push(e.list.map(cc => [cc.loaded, Array.from(cc.light)]));
    });
  }
  let framesEqual = JSON.stringify(sampleChecks) === JSON.stringify(refFrames);
  ok('三帧 light+loaded 与参考引擎完全一致', framesEqual);

  console.log('3) 切片/卸载可视化：卸载帧邻区灭灯');
  await page.fill('#scrub', '1'); await page.dispatchEvent('#scrub', 'input');
  const unloadLoaded = await page.evaluate(() => window.__lightReplay.frameAt(1).map(d => d.loaded));
  ok('卸载帧 c0.loaded=false', unloadLoaded[0] === false, unloadLoaded);
  const c1Face = await page.evaluate(() => {
    const d = window.__lightReplay.frameAt(1)[1];
    const idx = (x, y, z) => (x & 15) | ((y & 15) << 4) | ((z & 15) << 8);
    return d.light[idx(0, 3, 3)];
  });
  ok('卸载帧邻区贴面灯值为 0', c1Face === 0, c1Face);

  console.log('4) 导出裸 RGB（12288 字节，交错序）');
  const exported = await page.evaluate(() => {
    const e = window.__lightReplay.eng;
    const c = e.list[0];
    const buf = e.exportRawRGB(c);
    return { len: buf.length, first: [buf[0], buf[1], buf[2]], order: buf.length === 4096 * 3 };
  });
  ok('长度 12288', exported.len === 12288, exported.len);
  ok('交错 RGB 三元组', exported.order);

  console.log('5) 压力样本：2 万步加载与随机跳转性能/正确性');
  await page.click('#stress-btn');
  await page.waitForFunction(() => document.querySelector('#step-counter').textContent.includes('20000'), { timeout: 20000 });
  const perf = await page.evaluate(() => ({
    steps: window.__lightReplay.eng.steps.length,
    timeMs: +document.querySelector('#st-time').textContent.replace(' ms', ''),
    keyframes: window.__lightReplay.keyframes.length,
    errs: window.__lightReplay.eng.errors.length
  }));
  ok('20001 帧', perf.steps === 20001, perf.steps);
  ok('主回放 < 8s', perf.timeMs < 8000, perf.timeMs);
  ok('关键帧数量 ~40', perf.keyframes >= 38 && perf.keyframes <= 42, perf.keyframes);
  ok('无引擎错误', perf.errs === 0, perf.errs);

  // 随机 20 个目标帧，验证 frameAt 与「从头重放参考」一致
  const targets = Array.from({ length: 20 }, () => Math.floor(Math.random() * 20001));
  targets.push(0, 20000, 511, 512, 513, 1024);
  const correctness = await page.evaluate(async (ts) => {
    const A = window.__lightReplay;
    const stress = LightEngine.buildStress(20000);
    const ref = new LightEngine(); ref.load({ chunks: stress.chunks, events: [] });
    let next = 0; const bad = [];
    const all = ts.slice().sort((a, b) => a - b);
    for (const t of all) {
      while (next < t) { const ev = stress.events[next]; const c = ref.ensureChunk(ev.chunk[0], ev.chunk[1], ev.chunk[2], true); ref._eventSet(next, 'set', c, ev); next++; }
      const got = A.frameAt(t);
      for (let id = 0; id < ref.list.length; id++) {
        if (got[id].loaded !== ref.list[id].loaded) bad.push([t, id, 'loaded']);
        const a = got[id].light, b = ref.list[id].light;
        for (let p = 0; p < a.length; p++) if (a[p] !== b[p]) { bad.push([t, id, p, a[p], b[p]]); break; }
      }
    }
    return { checked: all.length, bad: bad.slice(0, 5) };
  }, targets);
  ok('随机 ' + correctness.checked + ' 帧全部与参考引擎一致', correctness.bad.length === 0, correctness.bad);

  // 跳转延迟（最坏情况：关键帧边界后第一帧）
  const seekMs = await page.evaluate(() => {
    const t0 = performance.now(); window.__lightReplay.frameAt(19999); return performance.now() - t0;
  });
  ok('最坏单帧还原 < 50ms', seekMs < 50, seekMs.toFixed(1));

  console.log('6) 播放控制与键盘');
  await page.evaluate(() => window.__lightReplay.seek(100));
  await page.click('#first-btn');
  ok('回到首帧', (await page.inputValue('#scrub')) === '0');
  await page.click('#play-btn');
  await page.waitForTimeout(150);
  await page.click('#play-btn');
  const midVal = +(await page.inputValue('#scrub'));
  ok('播放后前进', midVal > 0, midVal);

  console.log('7) 主题与响应式（无横向滚动）');
  await page.click('#theme-btn');
  const theme = await page.getAttribute('html', 'data-theme');
  ok('主题可切换', theme === 'light' || theme === 'dark', theme);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  const noHScroll = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  ok('手机宽度无横向滚动', noHScroll, [await page.evaluate(() => document.documentElement.scrollWidth), 390]);

  ok('全程无控制台错误', errors.length === 0, errors.slice(0, 5));
  await browser.close();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
