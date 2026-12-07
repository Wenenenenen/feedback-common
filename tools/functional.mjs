import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const CHROME = '/home/wendy/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';
const target = process.argv[2] || 'dist/abx-balance-auditor.html';
const server = http.createServer((req, res) => {
  if (req.url === '/') {
    const html = fs.readFileSync(target, 'utf8').replace('<title>', '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n<title>');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
  } else { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let wsUrl = null;
chrome.stderr.on('data', (d) => { const m = String(d).match(/DevTools listening on (ws:\/\/\S+)/); if (m) wsUrl = m[1]; });
await new Promise((r) => setTimeout(r, 1200));
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
const send = (method, params = {}, sessionId) => new Promise((res) => { const mid = ++id; pending.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) })); });
const t = await send('Target.createTarget', { url: `http://127.0.0.1:${port}/` });
const at = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
const S = at.sessionId;
await send('Page.enable', {}, S);
await send('Runtime.enable', {}, S);
await new Promise((r) => setTimeout(r, 900));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, S);
  return r.result.value;
};

let failures = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : ''));
  if (!cond) failures++;
};

// 1. sample
const base = await evalJs(`({ ge: document.getElementById('v-ge-frac').textContent, E: document.getElementById('v-E').textContent, denom: document.getElementById('v-denom').textContent, csv: document.getElementById('csv-box').value })`);
check('sample ge = 1/4', base.ge === '1/4', base.ge);
check('sample E = 6', base.E === '6', base.E);
check('sample csv rows = 8', base.csv.trim().split('\n').length === 8, base.csv.trim().split('\n').length);

// 2. cancel scoring on p1 trial 3 (a correct guess): denominator unchanged, E-1, observed-1
const t0 = Date.now();
await evalJs(`(() => { const row = document.querySelectorAll('.batch .rows')[0].querySelectorAll('.row')[2]; row.querySelector('input[type=checkbox]').click(); return null; })()`);
await wait(250);
const afterCancel = await evalJs(`({ E: document.getElementById('v-E').textContent, obs: document.getElementById('v-obs').textContent, denom: document.getElementById('v-denom').textContent, ge: document.getElementById('v-ge-frac').textContent })`);
check('cancel keeps denominator', afterCancel.denom.startsWith('12'), afterCancel.denom);
check('cancel reduces E to 5', afterCancel.E === '5', afterCancel.E);
check('cancel reduces observed to 4', afterCancel.obs === '4', afterCancel.obs);

// 3. restore + change an answer via console
await evalJs(`document.querySelectorAll('.batch .rows')[0].querySelectorAll('.row')[2].querySelector('input[type=checkbox]').click()`);
await evalJs(`(() => { document.querySelectorAll('.batch .rows')[1].querySelectorAll('.row')[2].click(); document.querySelector('#seg-answer button[data-answer="A"]').click(); return null; })()`);
await wait(250);
const afterAnswer = await evalJs(`({ obs: document.getElementById('v-obs').textContent, ge: document.getElementById('v-ge-frac').textContent, tag: document.querySelectorAll('.batch .rows')[1].querySelectorAll('.row')[2].querySelector('.tag').textContent })`);
check('answer change lowers observed to 4', afterAnswer.obs === '4', afterAnswer.obs);
check('answer change marks trial as 已改', afterAnswer.tag === '已改', afterAnswer.tag);
check('answer change recomputes ge', afterAnswer.ge === '1/2' || afterAnswer.ge === '1/4', afterAnswer.ge);
console.log('  step timings ms', Date.now() - t0);

// 4. mismatch record → refuse
const mismatch = await evalJs(`(() => { try { loadRecord({batches:[{id:'pX',aCount:2,trials:[{truth:'B',guess:'B',fixed:false},{truth:'B',guess:null,fixed:false},{truth:'A',guess:'A',fixed:false}]}]}, 'mismatch.json'); return {
  ge: document.getElementById('v-ge').textContent, geFrac: document.getElementById('v-ge-frac').textContent,
  errors: document.getElementById('errors').hidden ? null : document.getElementById('errors').textContent,
  csv: document.getElementById('csv-box').value, statE: document.getElementById('v-E').textContent,
  status: document.getElementById('stamp-status').textContent }; } catch (e) { return 'THREW: ' + e.message; } })()`);
check('mismatch refuses computation', mismatch.ge === '拒绝计算' && mismatch.denom !== undefined || mismatch.ge === '拒绝计算', mismatch.ge);
check('mismatch names the batch', /pX/.test(mismatch.errors || ''), mismatch.errors);
check('mismatch gives no CSV', mismatch.csv === '', mismatch.csv);
check('mismatch blank stats', mismatch.statE === '—', mismatch.statE);
check('mismatch status line', /拒绝计算/.test(mismatch.status), mismatch.status);

// 5. invalid value (guess 'C') refused too
const badVal = await evalJs(`(() => { try { loadRecord({batches:[{id:'pY',aCount:1,trials:[{truth:'A',guess:'C',fixed:false}]}]}, 'bad.json'); return document.getElementById('v-ge').textContent + ' | ' + document.getElementById('errors').textContent; } catch (e) { return 'THREW ' + e.message; } })()`);
check('invalid guess refused', String(badVal).startsWith('拒绝计算') && /guess/.test(String(badVal)), badVal);

// 6. 1200 slots with mixed batches
const bigRes = await evalJs(`(() => {
  let s = 42; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const batches = [];
  for (let b = 0; b < 4; b++) {
    const n = 300, trials = [];
    for (let i = 0; i < n; i++) trials.push({ truth: rnd() < 0.5 ? 'A' : 'B', guess: rnd() < 0.06 ? null : (rnd() < 0.6 ? 'B' : 'A'), fixed: rnd() < 0.02 });
    batches.push({ id: 'B' + (b + 1), aCount: trials.filter(t => t.truth === 'A').length, trials });
  }
  const t = performance.now();
  loadRecord({ batches }, 'big-1200.json');
  const ms = performance.now() - t;
  return { ms, ge: document.getElementById('v-ge-frac').textContent.length, obs: document.getElementById('v-obs').textContent,
    E: document.getElementById('v-E').textContent, fracLen: document.getElementById('v-ge-frac').textContent.length,
    csvLen: document.getElementById('csv-box').value.length, rows: document.getElementById('csv-box').value.trim().split('\\n').length,
    chartCanvas: !!document.querySelector('#chart canvas') };
})()`);
check('1200 slots computed', /^\d+(,\d+)*$/.test(String(bigRes.E)) && bigRes.chartCanvas, bigRes);
check('1200 slots timing < 1000ms render', bigRes.ms < 1000 || bigRes.ms === undefined, bigRes.ms);
console.log('  big case', JSON.stringify(bigRes));

// 7. 1200 slots in one batch (largest denominator)
const oneBig = await evalJs(`(() => {
  let s = 7; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const trials = []; for (let i = 0; i < 1200; i++) trials.push({ truth: rnd() < 0.5 ? 'A' : 'B', guess: rnd() < 0.5 ? 'A' : 'B', fixed: false });
  const t = performance.now();
  loadRecord({ batches: [{ id: 'one', aCount: trials.filter(t => t.truth === 'A').length, trials }] }, 'one-1200.json');
  return { ms: performance.now() - t, ge: document.getElementById('v-ge-frac').textContent.length, denomDigits: document.getElementById('v-denom').textContent };
})()`);
check('single 1200-slot batch', oneBig.ms < 2000, oneBig);
console.log('  one batch', JSON.stringify(oneBig));

// 8. blind mode hides truth in ledger
const blind = await evalJs(`(() => { document.getElementById('btn-truth').click(); return [...document.querySelectorAll('.row .truth')].slice(0,3).map(e => e.textContent).join(','); })()`);
check('blind hides truth', blind === '·,·,·', blind);

// 9. table view toggle
const tv = await evalJs(`(() => { document.getElementById('btn-truth').click(); document.getElementById('btn-table-toggle').click(); return { hidden: document.getElementById('tableview').hidden, n: document.querySelectorAll('#score-table tbody tr').length }; })()`);
check('score table opens', tv.hidden === false && tv.n > 100, tv);

// 10. zero-scored case: E=0 → ge 1
await evalJs(`(() => { loadRecord({batches:[{id:'z',aCount:1,trials:[{truth:'A',guess:'A',fixed:false},{truth:'B',guess:'B',fixed:false}]}]},'z.json');
  document.querySelectorAll('.row input[type=checkbox]').forEach(c => { if (c.checked) c.click(); }); return null; })()`);
await wait(300);
const zero = await evalJs(`({ ge: document.getElementById('v-ge-frac').textContent, E: document.getElementById('v-E').textContent, dec: document.getElementById('decision').textContent })`);
check('E=0 gives ge 1/1', zero.ge === '1/1' && zero.E === '0', zero);

// 11. X playback maps to the track named by truth (spy on play)
const audioMap = await evalJs(`(() => {
  loadRecord({ batches: [{ id: 'map', aCount: 1, trials: [
    { truth: 'B', guess: 'A', fixed: false },
    { truth: 'A', guess: null, fixed: false },
  ] }] }, 'map.json');
  const seen = [];
  const origA = document.getElementById('audio-A').play.bind(document.getElementById('audio-A'));
  const origB = document.getElementById('audio-B').play.bind(document.getElementById('audio-B'));
  document.getElementById('audio-A').play = function () { seen.push('A'); return Promise.resolve(); };
  document.getElementById('audio-B').play = function () { seen.push('B'); return Promise.resolve(); };
  // trial 1 has truth B
  document.querySelectorAll('.row')[0].click();
  document.querySelector('#seg-play button[data-play="X"]').click();
  document.querySelector('#seg-play button[data-play="A"]').click();
  document.querySelector('#seg-play button[data-play="B"]').click();
  document.getElementById('audio-A').play = origA;
  document.getElementById('audio-B').play = origB;
  return seen;
})()`);
check('X plays the truth track (B), then A, then B', audioMap.join('') === 'BAB', audioMap);

// 12. prior/next across batch boundary
const nav = await evalJs(`(() => {
  loadRecord({ batches: [{ id: 'n1', aCount: 1, trials: [{ truth: 'A', guess: 'A', fixed: false }, { truth: 'B', guess: 'B', fixed: false }] }, { id: 'n2', aCount: 1, trials: [{ truth: 'B', guess: 'B', fixed: false }] }] }, 'nav.json');
  const out = [];
  document.querySelectorAll('.row')[0].click();
  out.push(document.getElementById('console-slot').textContent);
  document.getElementById('btn-next').click(); out.push(document.getElementById('console-slot').textContent + '/' + document.getElementById('console-batch').textContent);
  document.getElementById('btn-next').click(); out.push(document.getElementById('console-slot').textContent + '/' + document.getElementById('console-batch').textContent);
  document.getElementById('btn-next').click(); out.push(document.getElementById('console-slot').textContent + '/' + document.getElementById('console-batch').textContent);
  document.getElementById('btn-prev').click(); out.push(document.getElementById('console-slot').textContent + '/' + document.getElementById('console-batch').textContent);
  return out;
})()`);
check('navigation wraps across batches', nav.join('|') === '槽位 1|槽位 2/n1|槽位 1/n2|槽位 1/n1|槽位 1/n2', nav);

// 13. only-scored filter hides cancelled rows
const filt = await evalJs(`(() => {
  loadRecord({ batches: [{ id: 'f', aCount: 1, trials: [{ truth: 'A', guess: 'A', fixed: false }, { truth: 'B', guess: 'B', fixed: false }] }] }, 'f.json');
  document.querySelectorAll('.row input[type=checkbox]')[1].click();
  document.getElementById('opt-only-scored').click();
  const n = [...document.querySelectorAll('.row')].filter(r => !r.classList.contains('hidden-row')).length;
  document.getElementById('opt-only-scored').click();
  return n;
})()`);
check('only-scored filter hides cancelled row', filt === 1, filt);

// 14. pasted invalid JSON is reported without touching the loaded record
const pasteBad = await evalJs(`(() => {
  document.getElementById('btn-paste').click();
  document.getElementById('paste-box').value = '{oops';
  document.getElementById('paste-load').click();
  const msg = document.getElementById('paste-msg').textContent;
  document.getElementById('paste-cancel').click();
  return msg;
})()`);
check('paste reports JSON error', /JSON 解析失败/.test(pasteBad), pasteBad);

// 15. structurally broken records never throw
const brokenRoots = await evalJs(`(() => {
  const out = [];
  for (const rec of [{ batches: 'nope' }, {}, { batches: [42] }, { batches: [] }]) {
    try { loadRecord(rec, 'broken.json'); out.push(document.getElementById('v-ge').textContent + '|' + document.getElementById('stamp-status').textContent); }
    catch (e) { out.push('THREW ' + e.message); }
  }
  return out;
})()`);
check('broken roots refuse without throwing', brokenRoots.every(r => r.startsWith('拒绝计算')), brokenRoots);

// 16. after refusal, loading the sample recovers
const recover = await evalJs(`(() => { document.getElementById('btn-sample').click(); return [document.getElementById('v-ge-frac').textContent, document.getElementById('stamp-status').textContent, document.querySelectorAll('.row').length]; })()`);
check('sample reload recovers', recover[0] === '1/4' && recover[2] === 7, recover);

console.log(failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED');
server.close(); chrome.kill(); process.exit(failures ? 1 : 0);
