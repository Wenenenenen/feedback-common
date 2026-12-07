'use strict';
/*
 * Real-browser end-to-end check for Tonewheel Contact Reel.
 * Spawns `python3 -m http.server` on the repo, drives the page with the
 * globally installed Playwright + cached Chromium, verifies:
 *   - auto-load of samples/wheel-contacts.json with no JS errors
 *   - frame-state values vs the independent Python reference trace
 *   - DOM inspector updates and virtual ledger scale
 *   - exported WAV download byte/segment-checksum parity with the engine PCM
 *   - audition AudioBuffer round-trip identity with the same PCM segment
 *   - file import of edge + 160k/30s stress fixtures
 *   - desktop dark/light + mobile screenshots for visual review
 *
 * Run: node tools/browser-check.cjs
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const OUT = process.env.TW_OUT || '/tmp/tw-check';
const SHOTS = path.join(OUT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });

const PW_PATH = '/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/playwright';
const { chromium } = require(PW_PATH);

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, detail: detail || '' });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

function fnv1aSamples(buf, startSample, endSample) {
  let h = 0x811c9dc5;
  for (let i = startSample; i < endSample; i += 1) {
    const v = buf.readInt16LE(44 + i * 2) | 0;
    h ^= v & 0xff; h = Math.imul(h, 0x01000193);
    h ^= (v >>> 8) & 0xff; h = Math.imul(h, 0x01000193);
    h ^= (v >>> 16) & 0xff; h = Math.imul(h, 0x01000193);
    h ^= (v >>> 24) & 0xff; h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

async function waitForServer(url, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function findChromium() {
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  const candidates = [];
  for (const d of fs.readdirSync(base).filter((x) => x.startsWith('chromium-') && !x.includes('headless'))) {
    candidates.push(path.join(base, d, 'chrome-linux64', 'chrome'));
    candidates.push(path.join(base, d, 'chrome-linux', 'chrome'));
  }
  // Prefer the newest revision (directories sort lexically with fixed widths).
  candidates.sort().reverse();
  return candidates.find((exe) => fs.existsSync(exe));
}

async function main() {
  const externalPort = process.env.TW_PORT ? Number(process.env.TW_PORT) : 0;
  const port = externalPort || await findFreePort();
  const httpLog = fs.openSync(path.join(OUT, 'http-server.log'), 'w');
  const server = externalPort ? null : spawn('python3',
    ['-I', '-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', REPO], {
      cwd: REPO, stdio: ['ignore', httpLog, httpLog],
    });
  let browser;
  try {
    const up = await waitForServer(`http://127.0.0.1:${port}/samples/wheel-contacts.json`);
    if (!up) {
      throw new Error('static server did not become ready on port ' + port +
        (server ? '; log: ' + fs.readFileSync(path.join(OUT, 'http-server.log'), 'utf8').slice(-500) : ' (external TW_PORT server)'));
    }
    check('static server ready on port ' + port + (externalPort ? ' (external)' : ' (spawned)'), true);

    const exe = findChromium();
    browser = await chromium.launch({
      headless: true,
      executablePath: exe,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
    });
    check('chromium launched', !!browser, exe || 'playwright default');

    const consoleErrors = [];
    const pageErrors = [];

    /* ---------------- desktop dark context ---------------- */
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 940 },
      deviceScaleFactor: 1,
      colorScheme: 'dark',
    });
    const page = await ctx.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const t = msg.text();
        if (!/fonts\.googleapis|fonts\.gstatic|favicon/i.test(t)) consoleErrors.push(t);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

    await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    try {
      await page.waitForFunction(() => window.TonewheelReel && window.TonewheelReel.loaded === true, null, { timeout: 15000 });
    } catch (e) {
      const diag = await page.evaluate(() => ({
        title: document.title, url: location.href,
        hasEngine: !!window.TonewheelEngine, hasReel: !!window.TonewheelReel,
        bodyStart: document.body ? document.body.innerText.slice(0, 200) : '',
      })).catch(() => null);
      throw new Error('app did not become ready: ' + JSON.stringify(diag) +
        ' consoleErrors=' + JSON.stringify(consoleErrors.slice(0, 5)) + ' pageErrors=' + JSON.stringify(pageErrors.slice(0, 5)));
    }
    check('page auto-loaded sample via fetch', true);

    const summary = await page.evaluate(() => ({
      N: TonewheelReel.getModel().N,
      events: TonewheelReel.getModel().events.length,
      instances: TonewheelReel.getModel().instances.length,
      strikes: TonewheelReel.getModel().strikes.length,
      source: document.getElementById('stat-source').textContent,
    }));
    check('sample summary 48000/4/3/1', summary.N === 48000 && summary.events === 4 &&
      summary.instances === 3 && summary.strikes === 1, JSON.stringify(summary));

    /* frame values (hand-derived + reference cross-check) */
    const pulse20 = await page.evaluate(() => TonewheelReel.getModel().pulse[20]);
    const frameChecks = await page.evaluate(() => {
      const g = (f) => TonewheelReel.getFrame(f).mix.pcm;
      return {
        f0: g(0), f1199: g(1199), f1200: g(1200), f1208: g(1208),
        f1220: g(1220), f18000: g(18000), f24000: g(24000), f36000: g(36000), f47999: g(47999),
        strike1200: TonewheelReel.getFrame(1200).strike.startedHere,
        closed1220: TonewheelReel.getFrame(1220).closedContacts.length,
        pending1200Left: TonewheelReel.getFrame(1200).pendingReservations[0].framesLeft,
      };
    });
    check('f=1200 pcm=3622 (1061*2+1500)', frameChecks.f1200 === 3622, String(frameChecks.f1200));
    check('f=1208 pcm=2598', frameChecks.f1208 === 2598, String(frameChecks.f1208));
    check('f=1220 pcm=574+pulse[20]', frameChecks.f1220 === 574 + pulse20, `${frameChecks.f1220} vs ${574 + pulse20}`);
    check('f=18000 pcm=-622', frameChecks.f18000 === -622, String(frameChecks.f18000));
    check('f=24000/36000/47999 silent', frameChecks.f24000 === 0 && frameChecks.f36000 === 0 && frameChecks.f47999 === 0);
    check('strike at 1200, 2 closed at 1220, pending left 20',
      frameChecks.strike1200 === true && frameChecks.closed1220 === 2 && frameChecks.pending1200Left === 20,
      JSON.stringify(frameChecks));

    /* DOM inspector follows frame input */
    await page.$eval('#frame-num', (el) => { el.value = '1220'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitForTimeout(120);
    const dom = await page.evaluate(() => ({
      pcm: document.getElementById('pcm-value').textContent,
      closedRows: document.querySelectorAll('#closed-tbody tr').length,
      time: document.getElementById('frame-time').textContent,
      slider: document.getElementById('frame-range').value,
      eventsCount: document.getElementById('events-count').textContent,
    }));
    check('DOM inspector at #1220 shows pcm + 2 closed rows + timecode',
      dom.pcm === String(574 + pulse20) && dom.closedRows === 2 && dom.time === '00:00.025' && dom.slider === '1220',
      JSON.stringify(dom));

    /* ledger virtualization for sample (4 rows) */
    await page.click('.tab[data-tab="instances"]');
    await page.waitForTimeout(120);
    const instRows = await page.locator('#ledger-rows .ledger-row').count();
    check('instance ledger renders rows', instRows >= 3, `rows=${instRows}`);
    await page.click('.tab[data-tab="events"]');
    await page.waitForTimeout(120);

    /* audition segment identity (AudioBuffer round-trip vs PCM) */
    const verify = await page.evaluate(() => TonewheelReel.verifyAuditionSegment(1200, 2400));
    check('audition buffer sample-identical to PCM segment [1200,2400)',
      verify.mismatches === 0 && verify.count === 1200, JSON.stringify(verify));
    const browserChecksum = await page.evaluate(() => TonewheelReel.segmentChecksum(1200, 2400));

    /* play/stop transport (use a ~1 s segment so it is still playing) */
    await page.evaluate(() => TonewheelReel.setRange(0, 48000));
    await page.click('#btn-play-range');
    await page.waitForSelector('#btn-stop:not([disabled])', { timeout: 5000 });
    const playing = await page.evaluate(() => TonewheelReel.isPlaying());
    await page.click('#btn-stop');
    await page.waitForTimeout(150);
    const stopped = await page.evaluate(() => !TonewheelReel.isPlaying() && document.getElementById('btn-stop').disabled);
    check('audition play starts and stop halts', playing === true && stopped === true, `playing=${playing} stopped=${stopped}`);

    /* export WAV via real download */
    const downloadPromise = page.waitForEvent('download', { timeout: 15000 });
    await page.click('#btn-export');
    const download = await downloadPromise;
    const wavPath = path.join(OUT, 'browser-sample.wav');
    await download.saveAs(wavPath);
    const wavBuf = fs.readFileSync(wavPath);
    check('exported WAV is 44 + 48000*2 bytes', wavBuf.length === 44 + 48000 * 2, `len=${wavBuf.length}`);
    check('exported WAV header RIFF/WAVE/PCM/mono/48k',
      wavBuf.toString('ascii', 0, 4) === 'RIFF' && wavBuf.toString('ascii', 8, 12) === 'WAVE' &&
      wavBuf.readUInt16LE(20) === 1 && wavBuf.readUInt16LE(22) === 1 && wavBuf.readUInt32LE(24) === 48000);
    const nodeChecksum = fnv1aSamples(wavBuf, 1200, 2400);
    check('WAV segment [1200,2400) checksum equals audition/PCM segment checksum',
      nodeChecksum === browserChecksum, `node=${nodeChecksum} browser=${browserChecksum}`);
    const refWav = fs.readFileSync(path.join(OUT, 'sample', 'eng.wav'));
    check('browser-exported WAV byte-identical to engine dump WAV', wavBuf.equals(refWav));

    /* screenshots: dark desktop at frame 1200 */
    await page.evaluate(() => TonewheelReel.setFrame(1200));
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(SHOTS, 'desktop-dark.png') });
    await page.screenshot({ path: path.join(SHOTS, 'desktop-dark-full.png'), fullPage: true });

    /* theme toggle -> explicit light */
    await page.click('#btn-theme');
    await page.waitForTimeout(250);
    const themeAfter = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.screenshot({ path: path.join(SHOTS, 'desktop-light.png') });
    check('theme toggle sets explicit light', themeAfter === 'light', themeAfter);

    /* ---------------- edge fixture via file input ---------------- */
    await page.setInputFiles('#file-input', path.join(OUT, 'edge.json'));
    await page.waitForFunction(() => TonewheelReel.getModel() && TonewheelReel.getModel().events.length === 26, null, { timeout: 15000 });
    const refEdge = JSON.parse(fs.readFileSync(path.join(OUT, 'edge', 'ref.trace.json'), 'utf8'));
    const edgeProbe = await page.evaluate(() => {
      const g = (f) => TonewheelReel.getFrame(f);
      return {
        f130events: g(130).events.map((e) => [e.order, e.kind, e.applied, e.reason]),
        f130pcm: g(130).mix.pcm,
        f800: { pcm: g(800).mix.pcm, started: g(800).strike.startedHere, held: g(800).heldCountAfter, events: g(800).events.length },
        f450replacedPrev: g(450).strike.record && g(450).strike.record.replacedPrev,
        f910pcm: g(910).mix.pcm,
        strikes: TonewheelReel.getModel().strikes.length,
      };
    });
    check('edge f=130 same-frame release+press in file order',
      JSON.stringify(edgeProbe.f130events) === JSON.stringify([
        [2, 'release', true, 'release'], [3, 'press', true, 'press'],
      ]), JSON.stringify(edgeProbe.f130events));
    check('edge f=800 press+release same frame => silence & no strike',
      edgeProbe.f800.pcm === 0 && edgeProbe.f800.started === false && edgeProbe.f800.held === 0 && edgeProbe.f800.events === 2,
      JSON.stringify(edgeProbe.f800));
    check('edge f=450 strike replaces previous (replacedPrev)', edgeProbe.f450replacedPrev === true);
    check('edge browser states match Python reference probes',
      edgeProbe.f130pcm === refEdge.probes['130'].mix.pcm &&
      edgeProbe.f800.pcm === refEdge.probes['800'].mix.pcm &&
      edgeProbe.f910pcm === refEdge.probes['910'].mix.pcm &&
      edgeProbe.strikes === refEdge.strikes.length,
      `130:${edgeProbe.f130pcm}/${refEdge.probes['130'].mix.pcm} 910:${edgeProbe.f910pcm}/${refEdge.probes['910'].mix.pcm}`);

    /* ---------------- stress fixture via file input ---------------- */
    const tImp = Date.now();
    await page.setInputFiles('#file-input', path.join(OUT, 'stress.json'));
    await page.waitForFunction(() => TonewheelReel.getModel() && TonewheelReel.getModel().events.length === 160000, null, { timeout: 30000 });
    const impMs = Date.now() - tImp;
    const stressDom = await page.evaluate(() => {
      document.getElementById('ledger-scroll').scrollTop = 5000000;
      return {
        N: TonewheelReel.getModel().N,
        events: TonewheelReel.getModel().events.length,
        spacerH: document.getElementById('ledger-spacer').style.height,
        spacerPx: parseFloat(document.getElementById('ledger-spacer').style.height),
        source: document.getElementById('stat-source').textContent,
      };
    });
    await page.waitForTimeout(250);
    const ledgerRows = await page.locator('#ledger-rows .ledger-row').count();
    check('stress imported: 160k events / 1.44M frames', stressDom.N === 1440000 && stressDom.events === 160000,
      JSON.stringify({ N: stressDom.N, events: stressDom.events, ms: impMs }));
    check('virtual ledger spacer = 160000*30px and slice rendered after scroll',
      stressDom.spacerPx === 160000 * 30 && ledgerRows > 0, `spacer=${stressDom.spacerH} rows=${ledgerRows}`);
    const stressFrame = await page.evaluate(() => {
      const t0 = performance.now();
      const s = TonewheelReel.getFrame(1234567);
      return { frame: s.frame, ms: performance.now() - t0, closed: s.closedContacts.length };
    });
    check('stress arbitrary frame query works', stressFrame.frame === 1234567 && stressFrame.ms < 50,
      JSON.stringify(stressFrame));

    /* ---------------- mobile context screenshot ---------------- */
    const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: 'dark', isMobile: true, hasTouch: true });
    const mpage = await mctx.newPage();
    mpage.on('pageerror', (err) => pageErrors.push('mobile: ' + (err.message || String(err))));
    await mpage.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await mpage.waitForFunction(() => window.TonewheelReel && window.TonewheelReel.loaded === true, null, { timeout: 15000 });
    await mpage.evaluate(() => TonewheelReel.setFrame(1200));
    await mpage.waitForTimeout(400);
    await mpage.screenshot({ path: path.join(SHOTS, 'mobile-dark.png') });
    const mobileOverflow = await mpage.evaluate(() => ({
      docW: document.documentElement.scrollWidth,
      clientW: document.documentElement.clientWidth,
      innerW: window.innerWidth,
    }));
    check('mobile has no horizontal page overflow', mobileOverflow.docW <= mobileOverflow.clientW + 1,
      JSON.stringify(mobileOverflow));
    await mctx.close();

    check('no unexpected console errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
    check('no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));

    await ctx.close();
  } catch (err) {
    check('browser-check exception: ' + (err.message || err), false, err.stack ? err.stack.split('\n').slice(0, 3).join(' / ') : '');
    console.error(err);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) server.kill('SIGTERM');
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} browser checks passed; screenshots in ${SHOTS}`);
  if (failed.length) {
    console.error('FAILED:', failed.map((f) => f.name).join('; '));
    process.exit(1);
  }
}

main();
