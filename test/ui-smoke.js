/* UI 冒烟测试：用最小 DOM 桩执行 app.js，触发示例载入、求解、渲染、锁定、导出数据组装。
   目的：捕捉渲染/交互代码里的运行时错误（拼写、未定义变量等）。node test/ui-smoke.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attrs = {};
    this.handlers = {};
    this.textContent = '';
    this.className = '';
    this.disabled = false;
    this.value = '';
  }
  setAttribute(k, v) { this.attrs[k] = v; }
  appendChild(c) { this.children.push(c); return c; }
  addEventListener(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); }
  click() { (this.handlers.click || []).forEach(f => f({ stopPropagation() {} })); }
  querySelector(sel) {
    if (sel === 'tbody') {
      if (!this._tbody) this._tbody = new El('tbody');
      return this._tbody;
    }
    return new El('div');
  }
  set innerHTML(v) { this.children = []; this._html = v; }
  get innerHTML() { return this._html || ''; }
}

const ids = ['status', 'canvasLeft', 'canvasRight', 'locksBar', 'mapTable', 'portTable',
  'portHint', 'solveInfo', 'btnExportJson', 'btnExportCsv', 'btnSample',
  'fileCombined', 'fileLeft', 'fileRight', 'fileMapping', 'btnPaste', 'pasteText'];
const reg = {};
ids.forEach(id => { reg[id] = new El(id); });

global.document = {
  getElementById: id => reg[id] || null,
  createElement: tag => new El(tag),
  createElementNS: (ns, tag) => new El(tag)
};
global.window = global;
global.location = { protocol: 'file:' };
global.URL = { createObjectURL: () => 'blob:x', revokeObjectURL() {} };
global.Blob = class {};
global.performance = { now: () => Date.now() };

// 加载求解器与 app
require('../js/solver.js');
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
eval(appSrc);

function fire(el, ev) { (el.handlers[ev] || []).forEach(f => f.call(el, { stopPropagation() {} })); }

// 1. 载入示例 -> 应求解成功
fire(reg.btnSample, 'click');
assert.ok(/等价/.test(reg.status.textContent), '状态应显示等价: ' + reg.status.textContent);
assert.ok(reg.mapTable._tbody.children.length === 3, '设备表应有 3 行');
assert.strictEqual(reg.btnExportJson.disabled, false);

// 2. 点击甲方设备 3 -> 端口表应显示 3 行端口
const canvasL = reg.canvasLeft;
// 设备 g 是 svg 的子元素（边 path 也在其中），找带 click handler 的 g
function devGroups(canvas) {
  const out = [];
  (function walk(n) {
    n.children.forEach(c => {
      if (c.handlers && c.handlers.click) out.push(c);
      walk(c);
    });
  })(canvas);
  return out;
}
let groups = devGroups(canvasL);
assert.strictEqual(groups.length, 3, '甲方应有 3 个可点设备');
groups[2].click(); // 设备按 devices 顺序渲染：1,2,3
assert.ok(/#3/.test(reg.portHint.textContent), '端口提示应指向 #3: ' + reg.portHint.textContent);
assert.strictEqual(reg.portTable._tbody.children.length, 3, 'mix 应有 3 个端口行');

// 3. 锁定一对再取消：点甲方#1 再点乙方#8（示例解里 1->8）
groups = devGroups(canvasL);
groups[0].click(); // 选中甲 #1
devGroups(reg.canvasRight)[2].click(); // 乙 #8 -> 建立锁定（右侧设备顺序 30,7,8）
assert.ok(/含 1 组锁定/.test(reg.status.textContent), '状态应注明锁定: ' + reg.status.textContent);
devGroups(reg.canvasRight)[2].click(); // 选中仍是甲#1，再点乙#8 -> 取消锁定
assert.ok(/等价/.test(reg.status.textContent) && !/含 1 组锁定/.test(reg.status.textContent),
  '取消锁定后应恢复无锁定状态: ' + reg.status.textContent);

// 4. 锁定一对不兼容设备 -> 应报错（甲#1 是 source 灯甲，乙#30 是 mix）
devGroups(reg.canvasRight)[0].click(); // 乙 #30 -> 锁定 1<->30，类型不符
assert.ok(/输入错误|不符/.test(reg.status.textContent), '不兼容锁定应报错: ' + reg.status.textContent);
devGroups(reg.canvasRight)[0].click(); // 再点乙#30 -> 取消该锁定
assert.ok(/等价/.test(reg.status.textContent), '取消后应恢复等价: ' + reg.status.textContent);

// 5. 导出数据组装（拦截 download）
let exported = null;
const origCreate = global.document.createElement;
global.document.createElement = tag => {
  const el = origCreate(tag);
  if (tag === 'a') {
    Object.defineProperty(el, 'href', { set(v) { exported = v; }, get() { return ''; } });
    el.click = () => {};
  }
  return el;
};
// Blob 无法构造内容，改为直接验证 solver 输出已在状态里；这里只确认按钮可点不抛错
fire(reg.btnExportJson, 'click');
fire(reg.btnExportCsv, 'click');

console.log('UI 冒烟测试通过');
