// Page checks for the second bundled sample (negative coordinates, wrap).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { CDP, pageWsUrl } from './cdp.mjs';

const CDP_HTTP = process.argv[2] || 'http://127.0.0.1:9330';
const APP = process.argv[3] || 'http://localhost:8010/';
const SAMPLE = new URL('../samples/wrap-boundary.json', import.meta.url).pathname;
const PY = new URL('../src/py/opacity_tree.py', import.meta.url).pathname;

const expected = JSON.parse(execFileSync('python3', ['-I', PY, 'export', SAMPLE], { encoding: 'utf8' }));

const cdp = await CDP.connect(await pageWsUrl(CDP_HTTP));
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');
const errors = [];
cdp.on('Runtime.exceptionThrown', (p) => errors.push(p.exceptionDetails?.exception?.description || 'exception'));

async function evaluate(expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  return res.result.value;
}

const loaded = cdp.waitFor('Page.loadEventFired', () => true, 15000);
await cdp.send('Page.navigate', { url: APP });
await loaded;
for (let i = 0; i < 80; i++) {
  if (await evaluate('window.opacityMicrotree && window.opacityMicrotree.loaded()')) break;
  await new Promise((r) => setTimeout(r, 120));
}

await evaluate(`(() => {
  const s = document.getElementById('sample-select');
  s.value = '../samples/wrap-boundary.json';
  s.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
for (let i = 0; i < 60; i++) {
  const doc = await evaluate('window.opacityMicrotree.exportDocument()');
  if (doc && doc.threshold === expected.threshold && doc.faces.length === expected.faces.length) {
    if (doc.faces.some((f) => f.id === expected.faces[0].id)) break;
  }
  await new Promise((r) => setTimeout(r, 150));
}

assert.equal(await evaluate('document.getElementById("error").classList.contains("show")'), false);
const got = await evaluate('window.opacityMicrotree.exportDocument()');
assert.deepEqual(got, expected, 'wrap sample export differs from Python reference');

// A negative-coordinate face must list negative original cells and their
// non-negative wrapped indices in the cell table.
await evaluate('window.opacityMicrotree.selectFace(1); window.opacityMicrotree.selectNode([])');
const rows = await evaluate(`Array.from(document.querySelectorAll('#cell-body tr')).slice(0, 4)
  .map(tr => Array.from(tr.children).map(td => td.textContent).join('|'))`);
const negative = rows.filter((r) => r.split('|')[0].startsWith('-') || r.split('|')[0].includes(',-'));
assert.ok(negative.length > 0, 'expected negative original cell indices in the table');
for (const r of rows) {
  const [orig, wrapped] = r.split('|');
  for (const part of wrapped.split(',')) assert.ok(Number(part) >= 0, 'wrapped index must be non-negative');
}

assert.deepEqual(errors, []);
console.log('wrap sample 页面核对通过：导出与 Python 一致，负坐标绕回可见。');
cdp.close();
process.exit(0);
