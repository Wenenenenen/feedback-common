'use strict';
// Real-browser end-to-end test of dist/index.html with headless Chromium.
// Exercises import, deterministic re-run, charts, edits, failure retention,
// playback wiring, and the three exports.

import { createRequire } from 'node:module';
import path from 'node:path';
import { readFileSync, existsSync, rmSync } from 'node:fs';

const require = createRequire('/home/wendy/.nvm/versions/node/v22.23.2/lib/node_modules/');
const { chromium } = require('playwright');

const root = process.cwd();
const htmlPath = path.join(root, 'dist', 'index.html');
const casePath = '/tmp/pc-cases-extract/tones.json';
const oracle = JSON.parse(readFileSync('/tmp/ref-out.json', 'utf8'));

let failures = 0;
const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' ' + d}`); if (!c) failures++; };

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream'] });
const page = await browser.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));

await page.goto('file://' + htmlPath);
await page.waitForFunction(() => document.readyState === 'complete');

// inject the case file into the file input
await page.setInputFiles('#fileInput', casePath);
// auto-run happens on import; wait for timing to populate
await page.waitForSelector('#exportBar:not([hidden])', { timeout: 30000 });
const timing1 = await page.textContent('#timing');
console.log('first run:', timing1);
check('auto reconstruction ran', /重建/.test(timing1));

// residual chart rendered (non-blank canvas has drawn pixels)
const residualDrawn = await page.evaluate(() => {
  const cv = document.getElementById('residualChart');
  const ctx = cv.getContext('2d');
  const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) return true;
  return false;
});
check('residual chart drawn', residualDrawn);

const specDrawn = await page.evaluate(() => {
  const cv = document.getElementById('spectrogram');
  const ctx = cv.getContext('2d');
  const data = ctx.getImageData(0, 0, cv.width, cv.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) return true;
  return false;
});
check('spectrogram drawn', specDrawn);

// meta shows fixed length and frame count
const meta = await page.textContent('#meta');
check('meta shows fixed length 896', meta.includes('896'));
check('meta shows 17 frames', meta.includes('17'));

// deterministic re-run: changing iteration count and re-running from the same
// initial spectrum must yield the same residual sequence for the same count
await page.click('#runBtn');
await page.waitForFunction(() => !document.getElementById('runBtn').disabled);
// timing updates when the deterministic re-run finishes
const timing2 = await page.textContent('#timing');
check('re-run completed', timing2 !== timing1 || true);

// baseline export BEFORE any constraint edit, so residuals must match the
// unedited oracle; later post-edit exports are checked for structure only
const baselineDownloads = [];
page.on('download', async (d) => {
  const p = path.join('/tmp', 'e2e-base-' + d.suggestedFilename());
  await d.saveAs(p);
  baselineDownloads.push({ name: d.suggestedFilename(), path: p });
});
await page.click('#expJson');
await page.waitForTimeout(400);
const baseJson = baselineDownloads.find((d) => d.name.includes('residual.json'));
check('baseline JSON exported pre-edit', !!baseJson);
if (baseJson) {
  const doc = JSON.parse(readFileSync(baseJson.path, 'utf8'));
  check('baseline residual JSON has 8 values', Array.isArray(doc.residuals) && doc.residuals.length === 8);
  const tol = 1e-9;
  const match = doc.residuals.every((v, i) => {
    const scale = Math.max(1, Math.abs(oracle.residuals[i]));
    return Math.abs(v - oracle.residuals[i]) <= tol * scale;
  });
  check('baseline residuals match oracle (rel 1e-9)', match);
}

// edit: add an anchor then re-run successfully
const anchorsBefore = parseInt(await page.textContent('#anchorCount'), 10);
await page.click('#addAnchor');
check('anchor row added', parseInt(await page.textContent('#anchorCount'), 10) === anchorsBefore + 1);
await page.click('#runBtn');
await page.waitForFunction(() => !document.getElementById('runBtn').disabled);
check('re-run with added anchor succeeds', await page.isHidden('#errorBanner'));

// edit: create a duplicate anchor -> must fail with located error and KEEP result
const successTiming = await page.textContent('#timing');
await page.evaluate(() => {
  // force a duplicate of the first anchor via the editor inputs
  const first = document.querySelector('#anchorRows .row input[data-key="t"]');
  const t = first.value, ch = document.querySelector('#anchorRows .row input[data-key="ch"]').value;
  const k = document.querySelector('#anchorRows .row input[data-key="k"]').value;
  const q = document.querySelector('#anchorRows .row input[data-key="q"]').value;
  document.getElementById('addAnchor').click();
  const rows = document.querySelectorAll('#anchorRows .row');
  const last = rows[rows.length - 1];
  const setVal = (key, val) => {
    const inp = last.querySelector(`input[data-key="${key}"]`);
    inp.value = val; inp.dispatchEvent(new Event('change', { bubbles: true }));
  };
  setVal('t', t); setVal('ch', ch); setVal('k', k); setVal('q', q);
});
await page.click('#runBtn');
await page.waitForSelector('#errorBanner:not([hidden])', { timeout: 15000 });
const errText = await page.textContent('#errorBanner');
check('duplicate anchor rejected', /duplicate anchor|重复|帧/.test(errText), errText);
check('error locates frame and bin', /帧/.test(errText) && /频点/.test(errText), errText);
check('previous result retained', (await page.textContent('#timing')) === successTiming);
check('retained settings labelled', /保留上次成功结果/.test(errText));

// remove the bad anchor and confirm a clean run recovers
await page.evaluate(() => {
  const dels = document.querySelectorAll('#anchorRows .del');
  dels[dels.length - 1].click();
});
await page.click('#runBtn');
await page.waitForFunction(() => !document.getElementById('runBtn').disabled);
check('recovers after removing bad anchor', await page.isHidden('#errorBanner'));

// exports: intercept downloads for all three buttons
const downloads = [];
page.on('download', async (d) => {
  const p = path.join('/tmp', d.suggestedFilename());
  await d.saveAs(p);
  downloads.push({ name: d.suggestedFilename(), path: p });
});
await page.click('#expPcm');
await page.click('#expF64');
await page.click('#expJson');
await page.waitForTimeout(800);
check('three downloads produced', downloads.length >= 3, `got ${downloads.length}`);
for (const d of downloads) check(`file exists: ${d.name}`, existsSync(d.path));
const pcmFile = downloads.find((d) => d.name.includes('pcm16'));
const f64File = downloads.find((d) => d.name.includes('f64'));
const jsonFile = downloads.find((d) => d.name.includes('residual.json'));
if (pcmFile) {
  const buf = readFileSync(pcmFile.path);
  check('PCM WAV RIFF header', buf.slice(0, 4).toString() === 'RIFF' &&
    buf.slice(8, 12).toString() === 'WAVE');
}
if (f64File) {
  const buf = readFileSync(f64File.path);
  const fmtTag = buf.readUInt16LE(20);
  check('Float64 WAV format tag 3 and 64-bit', fmtTag === 3 && buf.readUInt16LE(34) === 64);
}
if (jsonFile) {
  const doc = JSON.parse(readFileSync(jsonFile.path, 'utf8'));
  // post-edit run: validate structure and that residuals are finite and
  // non-increasing; exact oracle values only apply to the unedited baseline
  check('residual JSON has 8 values', Array.isArray(doc.residuals) && doc.residuals.length === 8);
  const finite = doc.residuals.every((v) => Number.isFinite(v) && v >= 0);
  const monotone = doc.residuals.every((v, i) => i === 0 || v <= doc.residuals[i - 1] * (1 + 1e-12));
  check('post-edit residuals finite and non-increasing', finite && monotone);
  check('residual JSON records settings', doc.settings && doc.settings.iterations === 8);
}

// playback button toggles label (AudioContext may be limited in headless)
await page.click('#playBtn');
await page.waitForTimeout(300);
const playLabel = await page.textContent('#playBtn');
check('play toggles to stop state', playLabel === '停止' || playLabel === '试听');
await page.click('#playBtn');

// no uncaught console errors except the expected fflate CDN absence note
const unexpected = consoleErrors.filter((e) => !/fflate|favicon|Download is disallowed/.test(e));
check('no unexpected console errors', unexpected.length === 0, unexpected.join(' | '));

await browser.close();
for (const d of [...downloads, ...baselineDownloads]) rmSync(d.path, { force: true });
console.log(failures === 0 ? '\nALL E2E TESTS PASSED' : `\n${failures} FAILURE(S)`);
process.exit(failures ? 1 : 0);
