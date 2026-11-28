'use strict';
/* 轻量 DOM 桩：仅覆盖 app.js 用到的 API，用于 Node 下冒烟测试页面逻辑。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = []; this.attributes = {}; this.style = {};
    this._listeners = {}; this._value = ''; this.disabled = false;
    this.hidden = false; this.className = ''; this.textContent = '';
    this.dataset = {}; this.files = [];
    const self = this;
    this.classList = {
      add(c) { self._clsAdd(c); },
      remove(c) { self._clsRemove(c); },
      toggle(c) { self.className.split(/\s+/).includes(c) ? self._clsRemove(c) : self._clsAdd(c); },
      contains(c) { return self.className.split(/\s+/).includes(c); },
    };
  }
  _clsAdd(c) { if (!this.className.split(/\s+/).includes(c)) this.className = (this.className + ' ' + c).trim(); }
  _clsRemove(c) { this.className = this.className.split(/\s+/).filter(x => x && x !== c).join(' '); }
  get value() { return this._value; }
  set value(v) { this._value = v; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k]; }
  appendChild(c) { this.children.push(c); return c; }
  append(...cs) { cs.forEach(c => this.children.push(c)); }
  remove() {}
  addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
  removeEventListener(t, fn) {
    this._listeners[t] = (this._listeners[t] || []).filter(f => f !== fn);
  }
  dispatch(t, ev = {}) {
    ev.target = ev.target || this;
    (this._listeners[t] || []).forEach(fn => fn(ev));
  }
  click() { this.dispatch('click'); }
  querySelector() { return new El('div'); }
  querySelectorAll() { return []; }
}

const ids = {};
function makeIds() {
  ['fileInput', 'loadSampleBtn', 'exportBtn', 'resetBtn', 'ringList', 'checkBtn',
   'undoBtn', 'statusBox', 'statusTitle', 'statusDesc', 'resultDetail', 'failureList',
   'stage', 'svgStage', 'busy', 'timeSlider', 'timeVal', 'jumpBtn', 'playBtn', 'tickRow',
   'ghostToggle', 'toast', 'themeBtn', 'dataHint'].forEach(id => { ids[id] = new El('div'); });
  ids.ghostToggle.checked = true;
  ids.timeSlider.value = '0';
  const engineEl = new El('script');
  engineEl.textContent = fs.readFileSync(path.join(__dirname, '..', 'engine.js'), 'utf8');
  ids['engine-source'] = engineEl;
}
makeIds();

const documentStub = {
  getElementById: id => ids[id],
  createElement: tag => new El(tag),
  createElementNS: (ns, tag) => new El(tag),
  documentElement: new El('html'),
  body: new El('body'),
  addEventListener() {},
};
const sandbox = {
  console, performance: { now: () => Date.now() },
  requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  setTimeout, clearTimeout, Blob: class { constructor(parts) { this.parts = parts; } },
  URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
  Worker: class {
    constructor(url) { this.url = url; this._msgs = []; this._seq = -1; }
    postMessage(msg) {
      // app.js 发送 {seq, data:<轮廓数据>}，Worker 内对轮廓数据做 check
      const mySeq = msg.seq;
      this._seq = mySeq;
      setTimeout(() => {
        if (mySeq !== this._seq) return; // 丢弃过期消息
        const r = sandbox.ContourEngine.check(msg.data);
        this._msgs.forEach(fn => fn({ data: { seq: mySeq, r } }));
      }, 0);
    }
    addEventListener(t, fn) { if (t === 'message') this._msgs.push(fn); }
    removeEventListener(t, fn) { this._msgs = this._msgs.filter(f => f !== fn); }
  },
  document: documentStub,
  navigator: {},
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

const engineSrc = fs.readFileSync(path.join(__dirname, '..', 'engine.js'), 'utf8');
const appSrc = 'var document = globalThis.document;\n' +
  fs.readFileSync(path.join(__dirname, '..', 'web/app.js'), 'utf8');
vm.runInContext(engineSrc, sandbox);
vm.runInContext(appSrc, sandbox);

const state = sandbox; // 闭包内 state 不直接暴露，通过 UI 行为验证
const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'samples/contour-morph.json'), 'utf8'));

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n); } };
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
async function loadFile(obj, name) {
  ids.fileInput.files = [{ name, text: async () => JSON.stringify(obj) }];
  ids.fileInput.dispatch('change');
  await tick(10); // 等待 change 内 await file.text() 与同步试算完成
}

(async () => {
  await loadFile(sample, 'sample.json');
  ok(!ids.checkBtn.disabled, '载入后检查按钮可用');
  ok(ids.ringList.children.length === 2, '渲染出 2 个环卡片');
  ids.checkBtn.click();
  await tick(40);
  ok(ids.statusBox.classList.contains('ok'), '样本检查通过状态');

  const bad = JSON.parse(JSON.stringify(sample));
  // 孔终点整体推到外环右侧之外，t≈0.889 时右边界先接触外右边
  bad.rings[1].end = [[11, 3], [11, 5], [14, 5], [14, 3]];
  await loadFile(bad, 'bad.json');
  ids.checkBtn.click();
  await tick(40);
  ok(ids.statusBox.classList.contains('bad'), '接触数据报失败状态');
  ok(!ids.jumpBtn.disabled, '跳转按钮可用');
  ok(ids.tickRow.children.length === 1, '时间轴生成问题时刻刻度');

  ok(!ids.undoBtn.disabled, '撤销按钮可用');
  ids.undoBtn.click();
  ok(ids.statusBox.classList.contains('ok'), '撤销后恢复上一份通过结果');

  ids.exportBtn.click();
  ok(true, '导出流程未抛错');

  ids.timeSlider.value = '50000';
  ids.timeSlider.dispatch('input');
  ok(ids.timeVal.textContent.includes('0.500000'), '时钟更新到 t=0.5');

  ids.resetBtn.click();
  ok(ids.checkBtn.disabled, '重置后检查按钮禁用');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
