// End-to-end worker test in Node: emulate the Worker global (self,
// postMessage, performance) and drive the same message protocol the browser
// app uses, against the real sample PGM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workerUrl = new URL('../src/worker.js', import.meta.url);

// Minimal Worker global emulation.
function installWorkerGlobals() {
  const handlers = [];
  globalThis.self = globalThis;
  globalThis.performance = performance;
  globalThis.postMessage = (msg) => {
    // The browser zero-copy transfers ArrayBuffers; the Node emulation just
    // structured-clones the whole message (transfer semantics aren't tested).
    for (const h of handlers) h({ data: structuredClone(msg) });
  };
  globalThis.self.onmessage = null;
  Object.defineProperty(globalThis.self, 'addEventListener', {
    configurable: true,
    value: (_kind, fn) => handlers.push(fn),
  });
}

function next(kind) {
  return new Promise((resolve) => {
    const h = (ev) => {
      if (ev.data.kind === kind) { resolve(ev.data); return; }
      if (ev.data.kind === 'error') throw new Error(ev.data.message);
    };
    self.addEventListener('message', h);
  });
}

test('worker full protocol on the real sample', async () => {
  installWorkerGlobals();
  await import(workerUrl.href);

  const pgm = readFileSync(new URL('../samples/pore-levels.pgm', import.meta.url));
  const buf = pgm.buffer.slice(pgm.byteOffset, pgm.byteOffset + pgm.byteLength);

  const loadedP = next('loaded');
  self.onmessage({ data: { kind: 'load', pgm: buf } });
  const loaded = await loadedP;
  assert.equal(loaded.width, 80);
  assert.equal(loaded.height, 48);
  assert.equal(loaded.poreCount, 2);
  // The browser transfers ArrayBuffers; the Node emulation may surface them as
  // typed arrays, so accept either and verify byte length through a view.
  const overlay0 = loaded.first.overlay instanceof ArrayBuffer
    ? new Uint8ClampedArray(loaded.first.overlay) : new Uint8ClampedArray(loaded.first.overlay);
  const poreMap0 = loaded.first.poreMap instanceof ArrayBuffer
    ? new Int32Array(loaded.first.poreMap) : new Int32Array(loaded.first.poreMap);
  assert.equal(overlay0.length, 80 * 48 * 4);
  assert.equal(poreMap0.length, 80 * 48);

  // Request a mid frame and verify overlay/poreMap shape and region stats.
  const frameP = next('frame');
  self.onmessage({ data: { kind: 'frame', upTo: loaded.levelCount - 1 } });
  const frame = await frameP;
  assert.equal(frame.width, 80);
  const asView = (buf, Ctor) => buf instanceof ArrayBuffer ? new Ctor(buf) : new Ctor(buf);
  const poreMap = asView(frame.poreMap, Int32Array);
  const overlay = asView(frame.overlay, Uint8ClampedArray);
  // At the final level everything is external (the two pores died at the edge),
  // so the pore map should contain -1 cells and no surviving pore labels.
  const vals = new Set(poreMap);
  assert.ok(vals.has(-1), 'final frame contains exterior-connected cells');
  for (const v of vals) assert.ok(v <= 0, 'no alive pore at final level');
  // overlay alpha is nonzero wherever a dark/exterior cell is labeled.
  let painted = 0;
  for (let i = 0; i < poreMap.length; i++) if (overlay[i * 4 + 3] > 0) painted++;
  assert.ok(painted > 0);

  // Pore list and detail.
  const listP = next('poreList');
  self.onmessage({ data: { kind: 'poreList' } });
  const list = await listP;
  assert.equal(list.pores.length, 2);

  const detailP = next('poreDetail');
  self.onmessage({ data: { kind: 'poreDetail', poreId: 2 } });
  const detail = await detailP;
  assert.equal(detail.pore.absorbedBy, 1);
  assert.equal(detail.pore.absorbedAtLevel, 12000);

  // poreRegion hit-test path.
  const regionP = next('poreRegion');
  self.onmessage({ data: { kind: 'poreRegion', upTo: 0, poreId: 1 } });
  const region = await regionP;
  assert.ok(region.region.area >= 1);

  // CSV export.
  const csvP = next('csv');
  self.onmessage({ data: { kind: 'csv' } });
  const csv = await csvP;
  assert.match(csv.tables.ledger, /external-death/);
  assert.match(csv.tables.absorbs, /2,1,12000/);
  assert.match(csv.tables.external, /image-border/);
});
