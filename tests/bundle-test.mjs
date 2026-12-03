'use strict';
// Functional test of the exact classic-script bundle that ships in the HTML.
// The same classic() transform and concatenation order as make-bundle.mjs are
// applied, then the result is evaluated in a vm sandbox and run against the
// Python oracle. This catches bundling/scope regressions the ES-module tests
// cannot (a removed import, a duplicate top-level name, etc.).

import { readFileSync, writeFileSync } from 'node:fs';
import vm from 'node:vm';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

function classic(src) {
  return src
    .replace(/^\s*import\s[\s\S]*?from\s*['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s*['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*export\s*\{[\s\S]*?\}\s*(from\s*['"][^'"]+['"])?;?\s*$/gm, '')
    .replace(/^export\s+(?=(?:default\s+)?(?:function|class|const|let|var|async))/gm, '');
}

const core = ['fft.js', 'validate.js', 'projection.js', 'transforms.js']
  .map((f) => classic(read(`src/${f}`))).join('\n\n');

const mainBundle = [
  core,
  classic(read('src/parallel-engine.js')),
  classic(read('src/exporters.js')),
  // app.js expects DOM; exclude it here and call the engine directly
].join('\n\n');

const sandbox = { console, performance, Math, Date, TextEncoder, TextDecoder,
  Float64Array, Float32Array, Int32Array, Int8Array, Uint8Array, Array, Object,
  JSON, Number, String, Boolean, Error, Map, Set, Blob: class {}, URL: { createObjectURL: () => '', revokeObjectURL: () => {} },
  document: undefined };
vm.createContext(sandbox);
vm.runInContext(mainBundle + '\n;globalThis.__api = { reconstructParallel, reconstructSharded, encodeWavPcm16, encodeWavFloat64, buildResidualJson };', sandbox);
const api = sandbox.__api;

const caseData = JSON.parse(readFileSync('/tmp/pc-cases-extract/tones.json', 'utf8'));
const oracle = JSON.parse(readFileSync('/tmp/ref-out.json', 'utf8'));

let failures = 0;
const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}${c ? '' : ' ' + d}`); if (!c) failures++; };

const r = api.reconstructSharded(caseData, 8, 2);
let tErr = 0;
for (let i = 0; i < caseData.length; i++) {
  tErr = Math.max(tErr, Math.abs(r.time[0][i] - oracle.timeL[i]),
    Math.abs(r.time[1][i] - oracle.timeR[i]));
}
check('bundle sharded time within 2e-6', tErr <= 2e-6, `err=${tErr}`);
let rErr = 0;
for (let i = 0; i < 8; i++) rErr = Math.max(rErr, Math.abs(r.residuals[i] - oracle.residuals[i]));
check('bundle sharded residuals within 1e-8', rErr < 1e-8, `err=${rErr}`);
check('bundle fixed length', r.time[0].length === caseData.length);

// parallel async path without workers falls back to sharded; still returns a promise
const pr = await api.reconstructParallel(caseData, 8, {});
let pErr = 0;
for (let i = 0; i < caseData.length; i++) {
  pErr = Math.max(pErr, Math.abs(pr.time[0][i] - oracle.timeL[i]));
}
check('bundle async path within 2e-6', pErr <= 2e-6, `err=${pErr}`);

// exporters survive the bundle scope
const wav = api.encodeWavPcm16(r.time[0], r.time[1], 48000);
check('bundle PCM16 WAV non-empty RIFF', wav.length > 44 && wav[0] === 0x52 && wav[1] === 0x49);
const f64 = api.encodeWavFloat64(r.time[0], r.time[1], 48000);
check('bundle Float64 WAV non-empty', f64.length > 44);
const doc = api.buildResidualJson(r, { iterations: 8, anchors: [], pairs: [] }, []);
check('bundle residual JSON schema', doc.schema === 'phase-consistency-reel/residual-v1' &&
  doc.residuals.length === 8);

// classic worker bundle parses and exposes the message handler entry shape
const workerBundle = [core, classic(read('src/worker.js'))].join('\n\n');
const workerSandbox = {
  console, performance, Math, Date, Float64Array, Int32Array, Int8Array,
  Uint8Array, Array, Object, Number, Error,
  self: { postMessage() {}, onmessage: null },
};
vm.createContext(workerSandbox);
vm.runInContext(workerBundle, workerSandbox);
check('worker classic bundle defines self.onmessage', typeof workerSandbox.self.onmessage === 'function');

// exercise one full worker round over the left channel
let workerReply = null;
workerSandbox.self.postMessage = (msg) => { workerReply = msg; };
const T = caseData.magnitudes.length, B = (caseData.n >> 1) + 1;
workerSandbox.self.onmessage({ data: {
  type: 'init', n: caseData.n, length: caseData.length, B,
  starts: r.starts, channel: 0,
} });
const pRe0 = r.projectedRe[0], pIm0 = r.projectedIm[0];
workerSandbox.self.onmessage({ data: {
  type: 'iter', iter: 0, channel: 0, pRe: pRe0, pIm: pIm0, wsqSum: r.wsqSum,
} });
check('worker produced a reply', workerReply && workerReply.type === 'iter');
check('worker residual finite', Number.isFinite(workerReply.residual));
check('worker output fixed length', workerReply.y.length === caseData.length);
check('worker no NaN', workerReply.y.every(Number.isFinite) &&
  workerReply.reRe.every(Number.isFinite));

writeFileSync('/tmp/bundle-main.classic.js', mainBundle);
writeFileSync('/tmp/bundle-worker.classic.js', workerBundle);
console.log(failures === 0 ? '\nALL BUNDLE TESTS PASSED' : `\n${failures} FAILURE(S)`);
process.exit(failures ? 1 : 0);
