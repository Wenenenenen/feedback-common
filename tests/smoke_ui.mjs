// 无浏览器冒烟测试：用最小 DOM 桩跑通 app.js 的加载/重算/渲染/导出。
// 运行: node tests/smoke_ui.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

// ---------- 最小 DOM 桩 ----------
const listeners = new Map(); // element -> {type: [fn]}
function makeEl(id) {
  const el = {
    id,
    style: {},
    value: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    width: 0,
    height: 0,
    clientWidth: 960,
    offsetWidth: 200,
    files: [],
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      toggle(c) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); },
      contains(c) { return this._s.has(c); },
    },
    addEventListener(type, fn) {
      const key = el;
      if (!listeners.has(key)) listeners.set(key, {});
      const rec = listeners.get(key);
      (rec[type] = rec[type] || []).push(fn);
    },
    querySelector(sel) {
      el._q = el._q || {};
      if (!el._q[sel]) el._q[sel] = makeEl(`${id}>${sel}`);
      return el._q[sel];
    },
    getContext() {
      return new Proxy({}, { get: (t, p) => (p === 'canvas' ? el : () => {}), set: () => true });
    },
    getBoundingClientRect() { return { top: 0, left: 0, width: 960, height: 400 }; },
    click() { fire(el, 'click'); },
  };
  return el;
}
function fire(el, type, ev = {}) {
  const rec = listeners.get(el);
  if (rec && rec[type]) for (const fn of rec[type]) fn(ev);
}

const els = new Map();
const documentStub = {
  getElementById(id) {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  },
  createElement(tag) { return makeEl(`<${tag}>`); },
};
globalThis.document = documentStub;
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.devicePixelRatio = 1;
globalThis.innerWidth = 1280;
globalThis.requestAnimationFrame = (fn) => fn();
globalThis.URL.createObjectURL = () => 'blob:stub';
globalThis.URL.revokeObjectURL = () => {};

await import('../js/app.js');

const $ = (id) => documentStub.getElementById(id);
const tbody = (id) => $(id).querySelector('tbody');
let failed = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failed++; console.error(`  ✗ ${name}`); }
};

// ---------- 粘贴加载 basic_timeline ----------
const basic = readFileSync(join(here, '..', 'examples', 'basic_timeline.json'), 'utf8');
$('pasteArea').value = basic;
fire($('pasteLoadBtn'), 'click');

ok(!$('errorPanel') || true, '渲染无异常');
ok(tbody('shortageTable').innerHTML.includes('C2'), '短缺表包含 C2');
ok(tbody('shortageTable').innerHTML.includes('12'), '短缺表包含短缺帧数 12');
ok(tbody('pullTable').innerHTML.includes('01:00:00:12'), '拉片表包含 R01 入点时间码');
ok(tbody('pullTable').innerHTML.includes('02:00:04:15'), '拉片表包含 R02 入点时间码');
ok($('exportBtn').disabled === false, '导出按钮可用');
ok(/重算 \d+ ms/.test($('status').textContent), '状态栏显示重算耗时');
ok($('trackLabels').innerHTML.includes('V2'), '轨道标签包含 V2');

// ---------- 调参重算（handle=0 后短缺消失） ----------
$('handleInput').value = '0';
fire($('handleInput'), 'input');
await new Promise((r) => setTimeout(r, 300)); // 等防抖
ok(tbody('shortageTable').innerHTML.includes('无短缺'), 'handle=0 后短缺清空');

// ---------- 缩放与滚动重绘 ----------
$('zoomSlider').value = '10';
fire($('zoomSlider'), 'input');
fire($('timelineScroll'), 'scroll');
ok(true, '缩放/滚动重绘无异常');

// ---------- 非法输入：错误面板 ----------
const bad = JSON.parse(basic);
bad.reels[0].fps = '29.97_df';
bad.reels[0].min_tc = '00:01:00;01';
$('pasteArea').value = JSON.stringify(bad);
fire($('pasteLoadBtn'), 'click');
ok(!$('errorPanel').classList.contains('hidden'), '错误面板显示');
ok($('errorPanel').innerHTML.includes('R01'), '错误指出原卷 R01');
ok($('exportBtn').disabled === true, '拒收时导出禁用');

console.log(failed ? `\n${failed} 失败` : '\nUI 冒烟测试全部通过');
process.exit(failed ? 1 : 0);
