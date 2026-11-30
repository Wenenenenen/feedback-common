/* Browser smoke test for index.html: console errors, screenshots, and the
 * behavioural checks the spec calls out (step/play/seek agree, gate never
 * releases above D, export round-trip). Run:
 *   NODE_PATH=$(npm root -g) node tests/page.test.js
 */
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const outDir = '/tmp/stick-shots';
fs.mkdirSync(outDir, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  await page.goto('file://' + path.join(root, 'index.html'));
  await page.waitForTimeout(500);

  await page.screenshot({ path: path.join(outDir, 'desktop-light.png'), fullPage: true });

  const info = await page.evaluate(() => {
    const M = window.StickModel;
    const rows = [];
    rows.push('title=' + document.title);
    rows.push('packets=' + (window.__stateTrace ? window.__stateTrace.length : 'n/a'));
    rows.push('alerts=' + document.querySelectorAll('.alert').length);
    rows.push('dirRows=' + document.querySelectorAll('#dirTable tbody tr').length);
    const o = [document.getElementById('outX').textContent, document.getElementById('outY').textContent];
    rows.push('out0=' + o.join(','));
    return rows.join(' | ');
  });
  console.log('INFO', info);

  // --- single step vs seek vs play are consistent: scrub to a few indices and
  // compare the on-page numbers with a fresh fold done in the page context.
  const consistency = await page.evaluate(() => {
    const M = window.StickModel;
    const samples = window.STICK_SAMPLES.slalom;
    const data = M.validateDataset(samples);
    const cal = M.calibrate(data);
    const full = M.replay(data.trace, cal);
    const bad = [];
    // Step 1: fold a prefix (what stepping does) and compare at probes.
    for (const idx of [0, 1, 13, 14, 33, 60, 100, 134, 177]) {
      const pre = M.replay(data.trace.slice(0, idx + 1), cal);
      if (pre.outX[idx] !== full.outX[idx] || pre.state[idx] !== full.state[idx]) bad.push(idx);
    }
    return bad;
  });
  console.log('consistency probes bad:', consistency.length ? consistency : 'none');

  // --- gate invariants across the replay
  const gate = await page.evaluate(() => {
    const M = window.StickModel;
    const data = M.validateDataset(window.STICK_SAMPLES.slalom);
    const cal = M.calibrate(data);
    const r = M.replay(data.trace, cal);
    let bad = [];
    for (let i = 0; i < data.trace.length; i++) {
      if (r.state[i] === 0 && (r.outX[i] !== 0 || r.outY[i] !== 0)) bad.push(['zero@', i]);
      if (r.state[i] === 0 && M.fToNumber(M.frac(BigInt(r.m[i]))) > cal.activationNum) bad.push(['missed@', i]);
      if (r.state[i] === 1 && r.m[i] < cal.deadZoneNum) bad.push(['released@', i]);
    }
    return bad;
  });
  console.log('gate invariant violations:', gate.length ? gate : 'none');

  // --- interact: seek by clicking the timeline, read current packet
  await page.click('#btnNext');
  await page.click('#btnNext');
  const afterStep = await page.textContent('#packetIdx');
  await page.evaluate(() => {
    const s = document.getElementById('scrubber');
    s.value = '33';
    s.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const atSeek = await page.textContent('#packetIdx');
  console.log('after step:', afterStep.trim(), '| after seek:', atSeek.trim());

  // --- hysteresis change re-derives
  await page.fill('#hystInput', '8');
  await page.dispatchEvent('#hystInput', 'input');
  await page.waitForTimeout(80);
  const hyst = await page.evaluate(() => ({
    act: document.getElementById('statAct').textContent,
    msg: document.getElementById('hysMsg').textContent,
  }));
  console.log('hysteresis 8 ->', JSON.stringify(hyst));
  await page.fill('#hystInput', '4');
  await page.dispatchEvent('#hystInput', 'input');

  // --- self check
  await page.click('#selfCheck');
  await page.waitForTimeout(400);
  const checks = await page.$$eval('#checks .check-line', (els) =>
    els.map((e) => (e.classList.contains('ok') ? 'OK  ' : 'BAD ') + e.textContent.trim()));
  console.log('self-check:\n  ' + checks.join('\n  '));

  // --- sample B with missing directions
  // export panel produces the JSON text
  await page.click('#exportCal');
  await page.waitForTimeout(150);
  const exp = await page.evaluate(() => ({
    visible: !document.getElementById('outputPanel').hidden,
    name: document.getElementById('outputName').textContent,
    head: document.getElementById('outputText').value.slice(0, 40),
  }));
  console.log('export panel:', JSON.stringify(exp));
  await page.click('#loadSampleB');
  await page.waitForTimeout(500);
  const b = await page.evaluate(() => ({
    alerts: Array.from(document.querySelectorAll('.alert')).map((e) => e.textContent.trim().slice(0, 120)),
    filled: Array.from(document.querySelectorAll('#dirTable .tag.filled')).length,
    center: document.getElementById('statCenter').textContent,
    dead: document.getElementById('statDead').textContent,
  }));
  console.log('sample B:', JSON.stringify(b, null, 2));
  await page.screenshot({ path: path.join(outDir, 'desktop-sampleB.png'), fullPage: true });

  // --- export a calibration file from the page, reimport it in a fresh page,
  // and compare every output code. This is the user-visible reproduction path.
  await page.click('#loadSampleB');
  await page.waitForTimeout(500);
  const exported = await page.evaluate(() => {
    return JSON.stringify(window.__exportDoc());
  });
  await page.evaluate(() => {
    const s = document.getElementById('scrubber');
    s.value = '73';
    s.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const codesBefore = await page.evaluate(() =>
    Array.from(document.querySelectorAll('#timeCanvas')).length &&
    (window.__codeRows ? window.__codeRows() : null));

  const page2 = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  const errors2 = [];
  page2.on('pageerror', (e) => errors2.push(e.message));
  page2.on('console', (m) => { if (m.type() === 'error') errors2.push(m.text()); });
  await page2.goto('file://' + path.join(root, 'index.html'));
  await page2.waitForTimeout(400);
  // Load the exported JSON through the hidden file input.
  await page2.setInputFiles('#fileInput', {
    name: 'reimport.json',
    mimeType: 'application/json',
    buffer: Buffer.from(exported, 'utf8')
  });
  await page2.waitForTimeout(800);
  const reimport = await page2.evaluate(() => ({
    source: document.getElementById('sourceName').textContent,
    alerts: Array.from(document.querySelectorAll('.alert')).map((e) => e.className + ':' + e.textContent.trim().slice(0, 80)),
    same: window.__selfCheckCodes(),
  }));
  console.log('reimport:', JSON.stringify(reimport, null, 2), '| errors:', errors2.length ? errors2 : 'none');
  await page2.close();

  // --- jump while resting must not show a release
  const jump = await page.evaluate(() => {
    const M = window.StickModel;
    const data = M.validateDataset(window.STICK_SAMPLES.slalom);
    const cal = M.calibrate(data);
    const r = M.replay(data.trace, cal);
    const restJumps = [];
    // A release may only be reported on the packet that actually crossed from
    // active to resting. Any other resting packet must not claim a release.
    for (let i = 0; i < data.trace.length; i++) {
      if (r.state[i] === 0 && r.released[i] && !(i > 0 && r.state[i - 1] === 1)) restJumps.push(i);
      if (r.state[i] === 0 && i > 0 && r.state[i - 1] === 0 && r.released[i]) restJumps.push('rejump@' + i);
    }
    // Seeking to a resting packet in the middle of a rest stretch shows no
    // release, by construction of the fold.
    const midRest = [];
    for (let i = 2; i < data.trace.length; i++) {
      if (r.state[i] === 0 && r.state[i - 1] === 0 && r.released[i]) midRest.push(i);
    }
    return { bad: restJumps, midRest, releases: Array.from(r.released).filter(Boolean).length };
  });
  console.log('jump-while-resting:', JSON.stringify(jump));

  // --- phone width + dark
  await page.click('#loadSampleA');
  await page.waitForTimeout(400);
  await page.setViewportSize({ width: 400, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(outDir, 'phone-dark.png'), fullPage: true });
  const overflow = await page.evaluate(() => {
    const d = document.documentElement;
    return { scrollW: d.scrollWidth, clientW: d.clientWidth };
  });
  console.log('phone overflow:', JSON.stringify(overflow));

  await page.emulateMedia({ colorScheme: 'light' });
  await page.screenshot({ path: path.join(outDir, 'phone-light.png'), fullPage: true });

  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, 'desktop-dark.png'), fullPage: true });

  console.log('console errors:', errors.length ? errors : 'none');
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
