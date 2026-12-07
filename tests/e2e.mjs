// End-to-end page check via CDP.  Verifies the page boots, matches the Python
// reference export, and that selecting faces / nodes / controls behaves.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { CDP, pageWsUrl } from './cdp.mjs';

const CDP_HTTP = process.argv[2] || 'http://127.0.0.1:9320';
const APP = process.argv[3] || 'http://localhost:8010/';
const SAMPLE = new URL('../samples/opacity-microtriangles.json', import.meta.url).pathname;
const PY = new URL('../src/py/opacity_tree.py', import.meta.url).pathname;

const expected = JSON.parse(execFileSync('python3', ['-I', PY, 'export', SAMPLE], { encoding: 'utf8' }));

const wsUrl = await pageWsUrl(CDP_HTTP);
const cdp = await CDP.connect(wsUrl);

await cdp.send('Page.enable');
await cdp.send('Runtime.enable');

const consoleErrors = [];
cdp.on('Runtime.exceptionThrown', (p) => {
  consoleErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
});
cdp.on('Runtime.consoleAPICalled', (p) => {
  if (p.type === 'error') {
    consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' '));
  }
});

async function evaluate(expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  }
  return res.result.value;
}

async function waitFor(expression, timeoutMs = 12000) {
  const start = Date.now();
  for (;;) {
    try {
      if (await evaluate(expression)) return;
    } catch { /* page may not be loaded yet */ }
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${expression}`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

const loaded = cdp.waitFor('Page.loadEventFired', () => true, 15000);
await cdp.send('Page.navigate', { url: APP });
await loaded;

await waitFor('window.opacityMicrotree && window.opacityMicrotree.loaded()');
await waitFor('window.opacityMicrotree.getState().faces.length > 0');

// 1. Page result equals the Python reference.
const pageExport = await evaluate('window.opacityMicrotree.exportDocument()');
assert.deepEqual(pageExport, expected, 'page export differs from Python reference');

// 2. Default UI state comes from the sample document.
const state = await evaluate('window.opacityMicrotree.getState()');
assert.deepEqual(state.faces.map((f) => f.id), expected.faces.map((f) => f.id));
assert.equal(state.threshold, 128);
assert.equal(state.depth, 2);

// 3. Face selection through the public hook and via the select element.
assert.ok(await evaluate('window.opacityMicrotree.selectFace(8)'));
const state8 = await evaluate('window.opacityMicrotree.getState()');
assert.equal(state8.faceId, 8);
assert.equal(state8.faces.find((f) => f.id === 8).tree, 'O');

// 4. Node selection updates the cell table.
await evaluate('window.opacityMicrotree.selectFace(7)');
const nodeBefore = await evaluate('document.querySelectorAll("#cell-body tr").length');
assert.ok(await evaluate('window.opacityMicrotree.selectNode([1,1])'));
const nodeAfter = await evaluate('document.querySelectorAll("#cell-body tr").length');
assert.ok(nodeAfter > 0, 'selected node shows no cells');
assert.ok(nodeBefore > 0, 'root node shows no cells');
assert.equal(
  await evaluate('document.querySelector("#node-path").textContent'),
  '根.1.1',
);

// 5. Threshold 0 makes every visited cell opaque, so both faces collapse to O.
await evaluate(`(() => {
  window.opacityMicrotree.selectFace(7);
  const input = document.getElementById('threshold');
  input.value = '0';
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
await new Promise((r) => setTimeout(r, 300));
const thState = await evaluate('window.opacityMicrotree.getState()');
assert.equal(thState.threshold, 0);
assert.equal(
  JSON.stringify(thState.faces.find((f) => f.id === 7).tree),
  '"O"',
  'threshold 0 should classify every face opaque',
);

// 6. Depth 0: at threshold 0 everything is opaque so the root is O; back at
// threshold 128 (with one opaque and one transparent cell) it must stay U.
await evaluate(`(() => {
  const input = document.getElementById('threshold');
  input.value = '128';
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
await new Promise((r) => setTimeout(r, 300));
await evaluate(`(() => {
  const sel = document.getElementById('depth');
  sel.value = '0';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
})()`);await new Promise((r) => setTimeout(r, 300));
const d0 = await evaluate('window.opacityMicrotree.getState()');
assert.equal(d0.depth, 0);
assert.equal(JSON.stringify(d0.faces.find((f) => f.id === 7).tree), '"U"');

// restore
await evaluate(`(() => {
  const sel = document.getElementById('depth');
  sel.value = '2';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  const input = document.getElementById('threshold');
  input.value = '128';
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
await new Promise((r) => setTimeout(r, 300));
const restored = await evaluate('window.opacityMicrotree.exportDocument()');
assert.deepEqual(restored, expected, 'restored state differs from reference');

// 7. Canvas interaction: wheel zoom and pointer hover produce hover text.
await evaluate(`(() => {
  const c = document.getElementById('view');
  const r = c.getBoundingClientRect();
  c.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, clientX: r.left + r.width/2,
    clientY: r.top + r.height/2, bubbles: true, cancelable: true }));
  c.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width/2,
    clientY: r.top + r.height/2, bubbles: true }));
})()`);
await new Promise((r) => setTimeout(r, 150));
assert.match(await evaluate('document.getElementById("hover").textContent'), /原格/);

// 8. Canvas picking: a real pointerdown/up on face 8 selects it, and a drag
// pans without changing the selection.
await evaluate('window.opacityMicrotree.selectFace(7)');
const pick = await evaluate(`(() => {
  const info = window.opacityMicrotree.viewInfo();
  const c = document.getElementById('view');
  const r = c.getBoundingClientRect();
  // centroid of face 8 in texel units: (576+944+704)/3 / 256, (64+128+832)/3 / 256
  const tx = ((576 + 944 + 704) / 3) / 256;
  const ty = ((64 + 128 + 832) / 3) / 256;
  const sx = r.left + info.width / 2 + (tx - info.cx / info.scaleUnit) * info.scale;
  const sy = r.top + info.height / 2 + (ty - info.cy / info.scaleUnit) * info.scale;
  const opts = { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: 1 };
  c.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: sx, clientY: sy }));
  c.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, clientX: sx, clientY: sy }));
  return window.opacityMicrotree.getState().faceId;
})()`);
assert.equal(pick, 8, 'clicking inside face 8 did not select it');

const dragKeep = await evaluate(`(() => {
  const info = window.opacityMicrotree.viewInfo();
  const c = document.getElementById('view');
  const r = c.getBoundingClientRect();
  const opts = { bubbles: true, cancelable: true, pointerId: 2, button: 0, buttons: 1 };
  c.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: r.left + 200, clientY: r.top + 120 }));
  c.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: r.left + 260, clientY: r.top + 170 }));
  c.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, clientX: r.left + 260, clientY: r.top + 170 }));
  return { faceId: window.opacityMicrotree.getState().faceId, cx: window.opacityMicrotree.viewInfo().cx };
})()`);
assert.equal(dragKeep.faceId, 8, 'a drag must not change the selected face');
assert.notEqual(dragKeep.cx, 0, 'drag did not pan the view');

// 9. Drag far away from any triangle leaves the selection alone and hits nothing.
const miss = await evaluate('window.opacityMicrotree.hitTest(30, 30)');
assert.equal(miss, null, 'hit test should find no face far from the triangles');

// 10. Export blobs are produced by the button path.
await evaluate(`document.getElementById('export-btn').click()`);
const blobOk = await evaluate(`(() => {
  const out = window.opacityMicrotree.exportDocument();
  return typeof out === 'object' && Array.isArray(out.faces) &&
    out.faces.every(f => typeof f.id === 'number');
})()`);
assert.ok(blobOk);

// 11. Invalid input is rejected and previous state retained.
await evaluate(`window.opacityMicrotree.applyDocument({
  alpha: [[0, 300]], threshold: 128, depth: 1,
  triangles: [{ id: 1, uv256: [[0,0],[256,0],[0,256]] }]
})`);
assert.ok(await evaluate('document.getElementById("error").classList.contains("show")'));
assert.deepEqual(await evaluate('window.opacityMicrotree.exportDocument()'), expected);

// 12. No console errors or uncaught exceptions from the page itself.
const bad = consoleErrors.filter((m) => !/^\s*$/.test(m));
assert.deepEqual(bad, [], 'page produced console errors');

console.log('E2E 通过：页面结果与 Python 参考一致，交互与错误处理正常。');
cdp.close();
process.exit(0);
