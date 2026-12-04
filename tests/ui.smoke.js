/* 最小 DOM 桩冒烟测试：把 index.html 的 UI 层 IIFE 在 Node 中驱动一遍 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
    this._attrs = {};
    this.classList = {
      _set: new Set(),
      add: (...c) => c.forEach((x) => this.classList._set.add(x)),
      remove: (...c) => c.forEach((x) => this.classList._set.delete(x)),
      toggle: (c, force) => {
        const on = force === undefined ? !this.classList._set.has(c) : force;
        on ? this.classList._set.add(c) : this.classList._set.delete(c);
      },
      contains: (c) => this.classList._set.has(c),
    };
    this._listeners = {};
    this.hidden = false;
    this._value = '';
    this.textContent = '';
    this.clientHeight = 500;
    this.scrollTop = 0;
  }
  set innerHTML(html) {
    this._innerHTML = html;
    this.children = [];
    if (typeof html === 'string') {
      // 解析 class 与 data-* 占位，供 querySelectorAll / dataset 断言使用
      const re = /<(\w+)([^>]*)>/g;
      let m;
      while ((m = re.exec(html))) {
        const attrs = m[2];
        const cls = /class="([^"]*)"/.exec(attrs);
        const dataJump = /data-jump="([^"]*)"/.exec(attrs);
        const child = new El(m[1]);
        if (cls) cls[1].split(/\s+/).filter(Boolean).forEach((c) => child.classList.add(c));
        if (dataJump) child.dataset.jump = dataJump[1];
        child._outerAttrs = attrs;
        this.children.push(child);
      }
    }
  }
  get innerHTML() { return this._innerHTML || ''; }
  addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
  dispatch(t, ev = {}) { (this._listeners[t] || []).forEach((fn) => fn(ev)); }
  appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
  insertAdjacentHTML() { /* 桩：忽略 */ }
  querySelector(sel) {
    const all = [];
    const walk = (n) => n.children.forEach((c) => { all.push(c); walk(c); });
    walk(this);
    const cls = sel.replace(/^\./, '');
    return all.find((n) => n.classList && n.classList.contains(cls)) || null;
  }
  querySelectorAll(sel) {
    const all = [];
    const walk = (n) => n.children.forEach((c) => { all.push(c); walk(c); });
    walk(this);
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      return all.filter((n) => n.classList && n.classList.contains(cls));
    }
    return all;
  }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); }
  setAttribute(k, v) { this._attrs[k] = v; if (k === 'data-theme') this.dataset.theme = v; }
  getAttribute(k) { return this._attrs[k]; }
  focus() {} select() {}
  scrollIntoView() {}
  removeAttribute(k) { delete this._attrs[k]; }
}

const ids = {};
const knownIds = [
  'dropzone', 'tiles', 'transport', 'workspace', 'datasetName', 'fileInput',
  'ledgerScroller', 'ledgerInner', 'scrubber', 'posLabel', 'progressFill',
  'detailPane', 'balanceNote', 'resultList', 'balanceScroller', 'balanceInner',
  'ledgerSearch', 'btnImport', 'btnDemo', 'btnStress', 'btnExport', 'btnTheme',
  'btnPick', 'btnDemo2', 'btnStress2', 'btnFirst', 'btnPrev', 'btnPlay', 'playLabel',
  'btnNext', 'btnLast', 'speedSelect', 'tilePos', 'tileCraft', 'tileUndo', 'tileSeal',
  'tileReject', 'tileFail', 'exportModal', 'exportText', 'exportFilename',
  'btnDownload', 'btnCopy', 'btnCloseExport', 'toastWrap', 'balanceHead',
];
knownIds.forEach((id) => { ids[id] = new El('div'); });
ids.speedSelect.value = '80';
ids.fileInput = new El('input');

const tabButtons = ['detail', 'balance', 'results'].map((name) => {
  const el = new El('button');
  el.dataset.tab = name;
  return el;
});
const filterChips = ['all', 'ok', 'undo-ok', 'rejected', 'fail', 'sealed'].map((name) => {
  const el = new El('button');
  el.dataset.filter = name;
  return el;
});
const exportRadios = ['balances', 'undo', 'all'].map((v) => {
  const el = new El('input');
  el.value = v;
  if (v === 'balances') el.checked = true;
  return el;
});
const documentStub = {
  documentElement: new El('html'),
  getElementById: (id) => ids[id] || (ids[id] = new El('div')),
  createElement: (t) => new El(t),
  querySelector: (sel) => (sel.includes('exportKind') ? exportRadios.find((r) => r.checked) : null),
  querySelectorAll: (sel) => {
    if (sel === '.tab') return tabButtons;
    if (sel.includes('chip')) return filterChips;
    if (sel.includes('exportKind')) return exportRadios;
    return [];
  },
};
const storage = {};
const timers = [];
const windowStub = {
  CraftEngine: require(path.join(__dirname, '..', 'engine.js')),
  localStorage: { getItem: (k) => storage[k] ?? null, setItem: (k, v) => { storage[k] = v; } },
  setTimeout: (fn) => { timers.push(fn); return timers.length; },
  clearTimeout: () => {},
  performance: { now: () => Date.now() },
  getComputedStyle: () => ({ colorScheme: 'light' }),
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  requestAnimationFrame: (fn) => fn(),
  Blob: class {},
  URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
  navigator: {},
};
global.window = windowStub;
global.document = documentStub;
global.localStorage = windowStub.localStorage;
global.getComputedStyle = windowStub.getComputedStyle;
global.requestAnimationFrame = windowStub.requestAnimationFrame;
global.Blob = windowStub.Blob;
global.URL = windowStub.URL;
global.performance = windowStub.performance;

// 抽取 UI 脚本（最后一个 inline block）
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const uiScript = blocks[blocks.length - 1];
new Function('window', 'document', 'localStorage', 'setTimeout', 'clearTimeout', 'navigator', 'performance', 'requestAnimationFrame', 'Blob', 'URL', 'getComputedStyle', uiScript)(
  windowStub, documentStub, windowStub.localStorage, windowStub.setTimeout, windowStub.clearTimeout,
  windowStub.navigator, windowStub.performance, windowStub.requestAnimationFrame, windowStub.Blob,
  windowStub.URL, windowStub.getComputedStyle
);

// 驱动分块装载：反复清空并执行排队的 timer，直到没有
function flushTimers(maxRounds = 50) {
  let round = 0;
  while (timers.length && round < maxRounds) {
    const batch = timers.splice(0, timers.length);
    batch.forEach((fn) => fn());
    round += 1;
  }
  assert.strictEqual(timers.length, 0, '定时器队列未清空');
}

// 1. 综合演示装载
ids.btnDemo.dispatch('click');
flushTimers();
assert.strictEqual(ids.dropzone.hidden, true);
assert.strictEqual(ids.workspace.hidden, false);
assert.strictEqual(ids.posLabel.textContent, '0 / 12'); // 回放引擎从位置 0 开始
console.log('✓ 综合演示数据装载完成，台账位置:', ids.posLabel.textContent);

// 2. 模拟点选第一条事件（seek 到位置 1）
const firstRow = ids.ledgerInner.children[0];
assert.ok(firstRow, '台账应渲染出行');
firstRow.dispatch('click');
flushTimers();
assert.strictEqual(ids.posLabel.textContent, '1 / 12');
console.log('✓ 点选台账行可定位回放位置:', ids.posLabel.textContent);

// 3. 走到末尾，统计反映完整结果
ids.btnLast.dispatch('click');
flushTimers();
assert.strictEqual(ids.posLabel.textContent, '12 / 12');
console.log('✓ 跳到末尾:', ids.posLabel.textContent);
console.log('  指标:', {
  craft: ids.tileCraft.textContent, undo: ids.tileUndo.textContent,
  seal: ids.tileSeal.textContent, reject: ids.tileReject.textContent, fail: ids.tileFail.textContent,
});
assert.ok(Number(ids.tileReject.textContent) >= 1, '演示数据应至少有一次整次拒绝');
assert.ok(ids.tileFail.textContent.includes('/'), '失败指标格式异常');

// 4. 选项卡切换到余额（虚拟化不报错）
assert.ok((ids.balanceScroller._listeners.scroll || []).length >= 1);
ids.balanceScroller.dispatch('scroll');
console.log('✓ 余额表虚拟化滚动渲染无异常');

// 4b. 撤回结果选项卡：演示数据含成功撤回与被拒绝撤回，必须全部渲染不抛错
const resultsTab = tabButtons.find((t) => t.dataset.tab === 'results');
resultsTab.dispatch('click');
const cards = ids.resultList.querySelectorAll('.result-card');
assert.ok(cards.length >= 3, '演示数据至少有 3 条 undo 事件卡片，实际 ' + cards.length);
console.log('✓ 撤回结果选项卡渲染', cards.length, '张卡片（含无 closure 的失败撤回）');

// 4c. 过滤芯片可切换
const rejectChip = filterChips.find((c) => c.dataset.filter === 'rejected');
rejectChip.dispatch('click');
flushTimers();
assert.ok(rejectChip.classList.contains('active'));
console.log('✓ 状态过滤芯片生效');

// 5. 导出模态
ids.btnExport.dispatch('click');
assert.ok(ids.exportModal.classList.contains('open'));
const exported = JSON.parse(ids.exportText.value);
assert.ok(exported.position === 12);
assert.ok(Array.isArray(exported.activeLots));
console.log('✓ 导出余额 JSON 合法，包含 activeLots', exported.activeLots.length, '条');

// 6. 压测数据（2 万规模即可覆盖分块路径，20 万由 engine 测试覆盖）
const { generateDataset } = windowStub.CraftEngine;
const ds20k = generateDataset(20000);
// 通过 file input 的 change 路径需要 FileReader，桩不具备；直接调内部不可达，
// 改为再点压测按钮（内部走 generateDataset + loadDataset）
ids.btnStress.dispatch('click');
flushTimers(200);
assert.ok(ids.posLabel.textContent.endsWith('/ 200000'));
console.log('✓ 20 万压测数据分块装载完成:', ids.posLabel.textContent);

console.log('\nUI 冒烟测试全部通过');
