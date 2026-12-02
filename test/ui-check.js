const { chromium } = require('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright');
const path = require('path');

const file = 'file://' + path.resolve(__dirname, '..', 'build', 'barge-trim-surveyor.html');
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1360, height: 1100 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') pageErrors.push(m.text()); });
  await page.goto(file);
  await page.waitForTimeout(500);

  // helper: import a scene JSON string via paste modal
  async function importScene(obj) {
    await page.click('#btnPaste');
    await page.fill('#pasteText', JSON.stringify(obj));
    await page.click('#btnPasteApply');
    await page.waitForTimeout(250);
  }
  const snapshot = () => page.evaluate(() => ({
    rows: [...document.querySelectorAll('#resultBody tr')].map(tr =>
      [...tr.children].map(td => td.innerText.trim())),
    intervals: [...document.querySelectorAll('#intervalList .interval')].map(x => x.innerText.replace(/\n/g, '|')),
    digest: document.getElementById('digest').innerText,
    strip: document.getElementById('canvasStrip').innerText,
    banner: document.getElementById('errorBanner').hidden ? null : document.getElementById('errorList').innerText
  }));

  // ---- Test 1: flooded vs closed hold ----
  const t1 = {
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
    holds: [{ id: '舱', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }],
    hull: { mass: 12, point: [0, 2] }, cargo: [], density: 1, angles: [0]
  };
  await importScene(t1);
  let s = await snapshot();
  const floodedRow = s.rows[0];
  check('T1 flooded waterline 5/3', Math.abs(parseFloat(floodedRow[2]) - 5 / 3) < 1e-6, floodedRow[2]);
  check('T1 flooded cb.x 2/9', Math.abs(parseFloat(floodedRow[5]) - 2 / 9) < 1e-6, floodedRow[5]);
  await page.click('#holdList .switch');
  await page.waitForTimeout(250);
  s = await snapshot();
  const closedRow = s.rows[0];
  check('T1 closed waterline 1.5', Math.abs(parseFloat(closedRow[2]) - 1.5) < 1e-6, closedRow[2]);
  check('T1 closed cb.x 0', Math.abs(parseFloat(closedRow[5])) < 1e-6, closedRow[5]);

  // ---- Test 2: U-shape disconnected at 180 ----
  const t2 = {
    outer: [[-3, 0], [3, 0], [3, 4], [1, 4], [1, 1], [-1, 1], [-1, 4], [-3, 4]],
    holds: [], hull: { mass: 4, point: [0, 0] }, cargo: [], density: 1, angles: [180]
  };
  await importScene(t2);
  s = await snapshot();
  const uRow = s.rows[0];
  check('T2 U-shape waterline -3', Math.abs(parseFloat(uRow[2]) + 3) < 1e-6, uRow[2]);
  check('T2 U-shape cb (0,-3.5)', Math.abs(parseFloat(uRow[5])) < 1e-6 && Math.abs(parseFloat(uRow[6]) + 3.5) < 1e-6, uRow[5] + ',' + uRow[6]);

  // ---- Test 3: exact full and sunk ----
  const base3 = {
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
    holds: [{ id: '箱', ring: [[-1, 1], [1, 1], [1, 3], [-1, 3]], flooded: true }],
    hull: { mass: 28, point: [0, 2] }, cargo: [], density: 1, angles: [0]
  };
  await importScene(base3);
  s = await snapshot();
  check('T3 m28 exact full waterline 4', Math.abs(parseFloat(s.rows[0][2]) - 4) < 1e-6 && s.rows[0][1] === '漂浮', s.rows[0][2]);
  await page.fill('#hullMass', '29');
  await page.locator('#hullMass').dispatchEvent('change');
  await page.waitForTimeout(250);
  s = await snapshot();
  check('T3 m29 sunk', s.rows[0][1] === '沉没' && s.rows[0][2] === '—', s.rows[0].join('/'));
  check('T3 sunk digest', /沉没/.test(s.digest), s.digest.replace(/\n/g, '|'));
  // close hold -> floats again
  await page.click('#holdList .switch');
  await page.waitForTimeout(250);
  s = await snapshot();
  check('T3 closed m29 floats', s.rows[0][1] === '漂浮' && Math.abs(parseFloat(s.rows[0][2]) - 3.625) < 1e-6, s.rows[0].join('/'));

  // ---- Test 4: moment zone grouping (positive / near-zero / negative) ----
  const t4 = {
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
    holds: [{ id: '舱', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }],
    hull: { mass: 12, point: [0, 2] }, cargo: [], density: 1, angles: [-20, -10, 0, 10, 20]
  };
  await importScene(t4);
  s = await snapshot();
  // moment: +5.60(‑10°), +2.67(0°), ‑0.35(10°), ‑3.90(20°) → 回正 = 0°…10°
  check('T4 sample zones', s.intervals.join(' / ') === '正|-20° … -10°|2 角 / 回正|0° … 10°|2 角 / 负|20°|1 角', s.intervals.join(' / '));

  // ---- Test 5: moment values ----
  const t5 = {
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
    holds: [{ id: 'h', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }],
    hull: { mass: 12, point: [1, 2] }, cargo: [], density: 1, angles: [0]
  };
  await importScene(t5);
  s = await snapshot();
  check('T5 cg.x=1 moment -28/3', Math.abs(parseFloat(s.rows[0][7]) + 28 / 3) < 1e-6, s.rows[0][7]);
  const t5b = JSON.parse(JSON.stringify(t5)); t5b.hull.point = [-1, 2];
  await importScene(t5b);
  s = await snapshot();
  check('T5 cg.x=-1 moment 44/3', Math.abs(parseFloat(s.rows[0][7]) - 44 / 3) < 1e-6, s.rows[0][7]);
  check('T5 waterline unchanged 5/3', Math.abs(parseFloat(s.rows[0][2]) - 5 / 3) < 1e-6, s.rows[0][2]);

  // ---- Test 6: 2000-point outer + 32 cargo + 360 angles, timing ----
  function rectRing(n) {
    const pts = []; const corners = [[-8, -4], [8, -4], [8, 4], [-8, 4]];
    for (let k = 0; k < 4; k++) {
      const a = corners[k], b = corners[(k + 1) % 4];
      for (let i = 0; i < n / 4; i++) {
        const t = i / (n / 4);
        pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
    return pts;
  }
  const big = { outer: rectRing(2000), holds: [], hull: { mass: 200, point: [0, 0] }, cargo: [], density: 1, angles: [] };
  for (let i = 0; i < 32; i++) {
    const a = i / 32 * Math.PI * 2;
    big.cargo.push({ id: 'c' + i, mass: 2, point: [6 * Math.cos(a), 2.5 * Math.sin(a)] });
  }
  for (let a = -180; a < 180; a++) big.angles.push(a);
  await importScene(big);
  s = await snapshot();
  const perf = await page.evaluate(() => document.getElementById('perfNote').innerText);
  check('T6 360 rows', s.rows.length === 360, String(s.rows.length));
  const ms = parseFloat((perf.match(/([\d.]+)\s*ms/) || [])[1]);
  check('T6 under 12s', isFinite(ms) && ms < 12000, perf);

  // ---- Test 7: bad contour keeps last result and names edges ----
  const before = await snapshot();
  const bowtie = JSON.parse(JSON.stringify(big));
  bowtie.outer = [[-4, -4], [4, 4], [-4, 4], [4, -4]];
  await importScene(bowtie);
  s = await snapshot();
  check('T7 banner shown', !!s.banner, s.banner);
  check('T7 names edge 1 & 3', /边 1/.test(s.banner) && /边 3/.test(s.banner), s.banner);
  check('T7 result preserved', s.rows.length === before.rows.length && s.rows.length === 360, String(s.rows.length));

  // ---- Test 8: drag a cargo and confirm moment changes ----
  await importScene({
    outer: [[-5, 0], [5, 0], [4, 4], [-4, 4]],
    holds: [{ id: '侧舱', ring: [[-3, 1], [-1, 1], [-1, 2], [-3, 2]], flooded: false }],
    hull: { mass: 8, point: [0, 1] },
    cargo: [{ id: '货箱', mass: 3, point: [1, 2] }], density: 1, angles: [0]
  });
  const beforeDrag = await snapshot();
  const pos = await page.evaluate(() => {
    const c = document.getElementById('sectionCanvas');
    const r = c.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  // Find cargo screen point from the app's internal view via canvas hit probing: click around known cargo location.
  const dragInfo = await page.evaluate(() => {
    // Recompute with same formula as app: cargo local (1,2), angle 0
    const c = document.getElementById('sectionCanvas');
    const r = c.getBoundingClientRect();
    return { w: r.width, h: r.height };
  });
  // drag from a computed guessed position: use canvas element box and app view stored? Not exposed. Use pointer sweep to find.
  let found = null;
  for (let py = 0.2; py <= 0.9 && !found; py += 0.02) {
    for (let px = 0.15; px <= 0.85; px += 0.02) {
      const x = pos.x + dragInfo.w * px, y = pos.y + dragInfo.h * py;
      const cursor = await page.evaluate(({ x, y }) => {
        const c = document.getElementById('sectionCanvas');
        const r = c.getBoundingClientRect();
        const ev = new PointerEvent('pointermove', { clientX: x, clientY: y, bubbles: true });
        c.dispatchEvent(ev);
        return c.style.cursor;
      }, { x, y });
      if (cursor === 'grab') { found = { x, y }; break; }
    }
  }
  check('T8 cargo grabbable', !!found, JSON.stringify(found));
  if (found) {
    await page.mouse.move(found.x, found.y);
    await page.mouse.down();
    await page.mouse.move(found.x + 90, found.y, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const afterDrag = await snapshot();
    check('T8 moment changed after drag', afterDrag.rows[0][7] !== beforeDrag.rows[0][7],
      beforeDrag.rows[0][7] + ' -> ' + afterDrag.rows[0][7]);
  }

  // ---- Test 9: CSV export contents ----
  await importScene({
    outer: [[-4, 0], [4, 0], [4, 4], [-4, 4]],
    holds: [{ id: 'h', ring: [[-3, 1], [-1, 1], [-1, 3], [-3, 3]], flooded: true }],
    hull: { mass: 12, point: [1, 2] }, cargo: [], density: 1, angles: [-10, 0, 10]
  });
  await page.click('#btnExportCsv');
  await page.waitForTimeout(200);
  await page.click('#btnCsvClose');
  await page.waitForTimeout(150);
  const csv = await page.evaluate(() => document.getElementById('csvText').value);
  const lines = csv.replace(/\uFEFF/g, '').split(/\r?\n/).filter(Boolean);
  check('T9 CSV header', lines[0] === '角度,状态,水线,净排水面积,重心x,重心y,浮心x,浮心y,力矩,力矩区间', JSON.stringify(lines[0]));
  check('T9 integer angles ascending', lines.slice(1).map(l => l.split(',')[0]).join(',') === '-10,0,10', lines.slice(1).map(l => l.split(',')[0]).join(','));
  check('T9 moment in CSV matches table', Math.abs(parseFloat((lines[2] || '').split(',')[8]) + 28 / 3) < 1e-6, lines[2]);

  // ---- Test 10: bad JSON import (not an object) keeps last result ----
  await page.click('#btnPaste');
  await page.fill('#pasteText', '{"outer": [[0,0],[1,0]]}');
  await page.click('#btnPasteApply');
  await page.waitForTimeout(200);
  s = await snapshot();
  check('T10 short ring rejected, banner shown', !!s.banner, s.banner);
  check('T10 last result kept', s.rows.length === 3, String(s.rows.length));

  console.log('\nPAGE ERRORS:', pageErrors);
  const failed = results.filter(r => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
  await browser.close();
  if (failed.length) process.exitCode = 1;
})();
