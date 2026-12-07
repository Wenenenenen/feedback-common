/* 无头冒烟：模拟浏览器环境跑完整条 UI 数据流（不依赖 jsdom，手工 stub DOM） */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

// ---- 最小 DOM stub ----
const handlers = {};
const elements = {};
function makeEl(id) {
  return {
    id, innerHTML: '', textContent: '', hidden: false, disabled: false, value: '',
    style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    appendChild() {}, addEventListener(ev, fn) { (handlers[id + ':' + ev] = handlers[id + ':' + ev] || []).push(fn); },
    querySelector() { return makeEl('q'); }, querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 900, height: 300 }; },
    getContext() { return makeCtx(); }, clientWidth: 900, click() {},
  };
}
function makeCtx() {
  return new Proxy({}, { get: (t, p) => {
    if (p === 'canvas') return {};
    if (p === 'measureText') return () => ({ width: 10 });
    return typeof p === 'string' ? function () {} : undefined;
  }, set: () => true });
}
global.document = {
  getElementById: id => (elements[id] = elements[id] || makeEl(id)),
  createElement: () => makeEl('dyn'),
  addEventListener(ev, fn) { (handlers['doc:' + ev] = handlers['doc:' + ev] || []).push(fn); },
  documentElement: { setAttribute() {}, getAttribute() { return null; } },
  body: { appendChild() {} },
};
global.window = global;
global.addEventListener = function () {};
global.localStorage = { getItem: () => null, setItem() {} };
global.getComputedStyle = () => ({ getPropertyValue: () => '#338ced' });
global.AudioContext = function () {
  this.state = 'running'; this.currentTime = 0;
  this.createBuffer = () => ({ getChannelData: () => new Float32Array(8) });
  this.createBufferSource = () => ({ connect() {}, start() {}, stop() {}, onended: null });
  this.destination = {}; this.resume = () => {};
};
global.requestAnimationFrame = fn => 0;
global.cancelAnimationFrame = () => {};
global.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
global.Blob = class { constructor(parts, opts) { this.parts = parts; this.opts = opts; } };
global.atob = s => Buffer.from(s, 'base64').toString('binary');
global.TextDecoder = require('util').TextDecoder;

// ---- 载入引擎与 app ----
global.MixerEngine = require(path.join(ROOT, 'src', 'engine.js'));
let appCode = fs.readFileSync(path.join(ROOT, 'src', 'app.js'), 'utf8');
// 注入构建期才会替换的示例包桩
const builtHtml = fs.readFileSync(path.join(ROOT, 'dist', 'index.html'), 'utf8');
const bm = builtHtml.match(/window\.SAMPLE_BUNDLE = (\{[\s\S]*?\});\n/);
if (!bm) { console.error('FAIL: bundle not found in built html'); process.exit(1); }
global.SAMPLE_BUNDLE = JSON.parse(bm[1]);
// app.js 是 IIFE，直接 eval 在当前上下文执行
eval(appCode);

// 触发 DOMContentLoaded（会自动载入内置示例）
let errors = 0;
try {
  handlers['doc:DOMContentLoaded'].forEach(fn => fn());
} catch (e) {
  errors++;
  console.error('DOMContentLoaded failed:', e);
}

// 手动验证：用引擎对内置示例跑一遍，确认自动加载路径的数据正确
const E = global.MixerEngine;
const bundle = JSON.parse(bm[1]);
const tracks = bundle.routing.tracks.map(t => {
  const b64 = bundle.files[t.file];
  const buf = Buffer.from(b64, 'base64');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const w = E.parseWav(ab);
  return { name: t.file, samples: w.samples, priority: t.priority, high: t.high, low: t.low };
});
const r = E.runMixer({ block: bundle.routing.block, fade: bundle.routing.fade, tracks });
const seats = r.blocks.map(b => b.seat);
const flips = seats.filter((s, i) => i > 0 && s !== seats[i - 1]).length;
console.log('smoke: blocks', r.blockCount, 'frames', r.frames, 'seat flips', flips);
if (r.blockCount !== 84 || r.frames !== 40037) { console.error('FAIL: dimensions'); errors++; }
if (flips < 1) { console.error('FAIL: expected seat changes'); errors++; }

// 导出 WAV 可重新解析
const wav = E.encodeWav(48000, r.output);
const reparsed = E.parseWav(wav);
if (reparsed.samples.length !== r.frames) { console.error('FAIL: wav roundtrip'); errors++; }
for (let i = 0; i < r.frames; i++) if (reparsed.samples[i] !== r.output[i]) { console.error('FAIL: wav mismatch at', i); errors++; break; }

// 改阈值后重算路径：把 low 调到极低，低区永不成立 -> 门一旦开不关
const cfg2 = { block: bundle.routing.block, fade: bundle.routing.fade, tracks: tracks.map(t => ({ ...t, low: 1 })) };
const r2 = E.runMixer(cfg2);
const opens = r2.blocks.map(b => b.channels.map(c => c.open));
console.log('smoke: low=1 last-block open states', opens[opens.length - 1]);

if (errors === 0) console.log('Smoke test passed.');
else process.exit(1);
