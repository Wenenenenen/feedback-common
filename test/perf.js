#!/usr/bin/env node
/* 满额输入（2000 点 + 32 载荷 + 360 角）在真实浏览器里的端到端耗时 */
'use strict';
const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
const path = require('path');

function rectRing(n) {
  const pts = [];
  const corners = [[-8, -4], [8, -4], [8, 4], [-8, 4]];
  for (let k = 0; k < 4; k++) {
    const a = corners[k], b = corners[(k + 1) % 4];
    for (let i = 0; i < n / 4; i++) {
      const t = i / (n / 4);
      pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return pts;
}

(async () => {
  const scene = {
    outer: rectRing(2000),
    holds: [],
    hull: { mass: 40, point: [0, 0] },
    cargo: [],
    density: 1,
    angles: []
  };
  for (let i = 0; i < 32; i++) {
    const a = i / 32 * Math.PI * 2;
    scene.cargo.push({ id: 'c' + i, mass: 2, point: [5.5 * Math.cos(a), 2.2 * Math.sin(a)] });
  }
  for (let a = -180; a < 180; a++) scene.angles.push(a);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
  const errs = [];
  page.on('pageerror', e => errs.push(String(e)));
  await page.goto('file://' + path.resolve(__dirname, '..', 'build', 'barge-trim-surveyor.html'));
  await page.waitForTimeout(400);
  const t0 = Date.now();
  const result = await page.evaluate(async (scene) => {
    const started = performance.now();
    const v = window.BargeEngine.validateScene(scene);
    if (v.errors.length) return { error: v.errors };
    const res = window.BargeEngine.solveScene(v.scene);
    return {
      ms: performance.now() - started,
      rows: res.rows.length,
      sunk: res.rows.filter(r => r.status === 'sunk').length,
      intervals: res.intervals.length,
      points: v.scene.totalPoints,
      float: res.rows.filter(r => r.status === 'float').length
    };
  }, scene);
  const wall = Date.now() - t0;
  console.log(JSON.stringify({ ...result, pageWallMs: wall, errors: errs }, null, 2));
  await browser.close();
  if (result.error || result.ms > 12000 || result.rows !== 360) process.exit(1);
})();
