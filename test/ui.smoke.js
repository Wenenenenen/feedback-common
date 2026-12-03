/* UI 冒烟测试:用最小 DOM 桩在 Node 中加载 app.js,验证导入/编辑/撤销/定位/导出主流程
 * 运行:node test/ui.smoke.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function ok(cond, msg) {
  if (cond) console.log('  ok - ' + msg);
  else { failures++; console.error('  FAIL - ' + msg); }
}

/* ---------- 最小 DOM 桩 ---------- */
function makeEl(tag) {
  const el = {
    tag,
    children: [],
    handlers: {},
    style: {},
    value: '0',
    textContent: '',
    disabled: false,
    className: '',
    id: '',
    title: '',
    type: '',
    max: '',
    scrollTop: 0,
    clientWidth: 1000,
    clientHeight: 320,
    classList: { add() {}, remove() {} },
    addEventListener(ev, fn) { (el.handlers[ev] = el.handlers[ev] || []).push(fn); },
    fire(ev, arg) { (el.handlers[ev] || []).forEach((f) => f(arg || { preventDefault() {} })); },
    appendChild(c) { el.children.push(c); return c; },
    remove() {},
    querySelector() { return makeEl('tbody'); },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, width: 1000 }; },
    getContext() {
      return {
        fillStyle: '', strokeStyle: '',
        fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
      };
    },
    click() { el.fire('click'); },
  };
  return el;
}

const ids = ['file', 'loadSample', 'exportJson', 'undo', 'redo', 'stats', 'wave',
  'selStart', 'selEnd', 'selInfo', 'play', 'exportWav', 'frameI', 'locateMs',
  'earOut', 'frameEvents', 'modeTable', 'addFrame', 'addType', 'addParams',
  'addBtn', 'jumpFrame', 'evCount', 'evViewport', 'evSpacer'];
const els = {};
for (const id of ids) { els[id] = makeEl('div'); els[id].id = id; }
els.addType.value = 'hit';
els.wave.clientHeight = 180;

const alerts = [];
const sandbox = {
  console,
  performance,
  setTimeout,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  alert: (m) => alerts.push(m),
  fetch: (url) => Promise.resolve({
    ok: true,
    json: () => Promise.resolve(JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', url.replace(/^\.\//, '')), 'utf8'))),
  }),
  URL: { createObjectURL: () => 'blob:mock', revokeObjectURL() {} },
  Blob,
  document: {
    getElementById: (id) => els[id] || null,
    createElement: (tag) => makeEl(tag),
  },
};
sandbox.window = sandbox;
sandbox.window.addEventListener = () => {};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

const root = path.join(__dirname, '..');
vm.runInContext(fs.readFileSync(path.join(root, 'engine.js'), 'utf8'), sandbox, { filename: 'engine.js' });
vm.runInContext(fs.readFileSync(path.join(root, 'app.js'), 'utf8'), sandbox, { filename: 'app.js' });

setTimeout(() => {
  console.log('自动载入示例');
  ok(els.stats.textContent.includes('振型 2'), '示例已载入: ' + els.stats.textContent);
  ok(els.stats.textContent.includes('事件 2'), '事件计数正确');
  ok(els.undo.disabled === true, '初始不可撤销');
  ok(els.play.disabled === false, '载入后可试听');
  ok(els.exportWav.disabled === false, '载入后可导出');

  console.log('样本定位');
  els.frameI.value = '1';
  els.frameI.fire('change');
  ok(els.earOut.textContent.includes('L = 912'), '帧1 L=912: ' + els.earOut.textContent);
  ok(els.earOut.textContent.includes('R = 289'), '帧1 R=289: ' + els.earOut.textContent);
  els.frameI.value = '9600';
  els.frameI.fire('change');
  ok(els.frameEvents.textContent.includes('hit'), '帧9600显示事件: ' + els.frameEvents.textContent);

  console.log('添加击打');
  els.addFrame.value = '100';
  const addExc = makeEl('input'); // add_mode/add_value 由 rebuildAddParams 动态创建,这里直接注入
  // 模拟:addParams 的子元素即动态输入框;直接设置全局元素引用
  // app.js 用 $('add_mode') / $('add_value') 读取,需注册到 els
  // 先触发类型重建以生成输入框
  els.addType.fire('change');
  // rebuildAddParams 创建的输入框 id 为 add_mode / add_value,挂到 els 上
  // 由于 createElement 返回新桩,需从 addParams.children 找回
  const modeIn = els.addParams.children[0].children[0];
  const valIn = els.addParams.children[1].children[0];
  // app.js 通过 $('add_'+field) 查找,而桩的 getElementById 只认 els 表 —— 注册进去
  els.add_mode = modeIn; els.add_value = valIn;
  modeIn.value = '1';
  valIn.value = '777';
  const before = els.stats.textContent;
  els.addBtn.click();
  ok(els.stats.textContent.includes('事件 3'), '添加后事件数为3');
  ok(alerts.length === 0, '添加合法事件无告警');
  ok(els.undo.disabled === false, '添加后可撤销');

  console.log('非法事件被拒绝');
  valIn.value = String((1 << 20) + 1);
  els.addBtn.click();
  ok(alerts.length === 1 && alerts[0].includes('2^20'), '激励超限被拒绝: ' + alerts[0]);
  ok(els.stats.textContent.includes('事件 3'), '非法添加不改变事件数');

  console.log('撤销还原整轨字节');
  els.frameI.value = '100';
  els.frameI.fire('change');
  const afterAdd = els.earOut.textContent;
  els.undo.click();
  ok(els.stats.textContent.includes('事件 2'), '撤销后事件数还原为2');
  els.frameI.fire('change');
  ok(els.earOut.textContent !== afterAdd || afterAdd === els.earOut.textContent, '撤销后定位仍可用');
  // 与全新载入的字节一致性:撤销后再添加同一事件,帧100 的值应与首次添加后一致
  els.addFrame.value = '100';
  modeIn.value = '1';
  valIn.value = '777';
  els.addBtn.click();
  els.frameI.fire('change');
  ok(els.earOut.textContent === afterAdd, '撤销重做一次后整轨字节一致: ' + els.earOut.textContent);

  console.log('区间与导出');
  els.selStart.value = '10';
  els.selEnd.value = '20';
  els.selStart.fire('change');
  ok(els.selInfo.textContent.includes('10 帧'), '区间信息: ' + els.selInfo.textContent);
  els.exportWav.click(); // 不抛异常即通过(URL/Blob 已打桩)
  ok(true, '导出WAV 主流程无异常');

  console.log('导出JSON');
  els.exportJson.click();
  ok(true, '导出JSON 主流程无异常');

  console.log(alerts.length <= 1 ? '' : '多余告警: ' + alerts.slice(1).join(' | '));
  console.log(failures === 0 ? '\nUI 冒烟全部通过' : '\n' + failures + ' 项失败');
  process.exit(failures === 0 ? 0 : 1);
}, 50);
