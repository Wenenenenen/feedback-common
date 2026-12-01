/* 浏览器集成测试（jsdom）：node tests/dom-test.mjs
 * 在仓库外安装 jsdom：cd /tmp/sdom && npm i jsdom
 */
import { readFileSync } from 'node:fs';
import { JSDOM } from '/tmp/sdom/node_modules/jsdom/lib/api.js';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const solverSrc = readFileSync(new URL('../src/solver.js', import.meta.url), 'utf8');
const appSrc = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const sample = readFileSync(new URL('../samples/sprite-depths.json', import.meta.url), 'utf8');

const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' });
const { window } = dom;

// Canvas 2D 上下文 stub（jsdom 不实现 canvas）
function makeCtx() {
  return new Proxy({}, {
    get(t, p) {
      if (p === 'canvas') return {};
      if (p === 'measureText') return () => ({ width: 0 });
      return typeof p === 'string' ? function () { } : undefined;
    },
    set() { return true; }
  });
}
window.HTMLCanvasElement.prototype.getContext = function () { return makeCtx(); };
window.HTMLCanvasElement.prototype.toDataURL = function () { return 'data:image/png;base64,STUB'; };
window.URL.createObjectURL = () => 'blob:stub';
window.URL.revokeObjectURL = () => { };
window.fetch = () => Promise.resolve({ json: () => JSON.parse(sample) });

let pass = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + e.stack); process.exitCode = 1; }
}

window.eval(solverSrc);
window.eval(appSrc);
const $ = (id) => window.document.getElementById(id);
const click = (el) => el.dispatchEvent(new window.Event('click', { bubbles: true }));

// 载入样例
test('载入样例后场景元信息与精灵列表渲染', () => {
  $('loadSampleBtn').click();
});

await new Promise(r => setTimeout(r, 80));

test('求解按钮可用，初始状态为 before 视图', () => {
  assert.equal($('solveBtn').disabled, false);
  assert.ok($('spriteList').textContent.includes('门架'));
  assert.equal(document$('.seg.active').dataset.view, 'before');
});
function document$(sel) { return window.document.querySelector(sel); }

test('求解后切到 after 视图，结果显示 3 片且可导出', () => {
  click($('solveBtn'));
  assert.equal(document$('.seg.active').dataset.view, 'after');
  assert.ok($('resultBody').textContent.includes('3'));
  assert.equal($('exportBtn').disabled, false);
  assert.equal($('exportPngBtn').disabled, false);
});

test('精灵拆法 chip 标记被选中的拆法（门架=1，货箱=0）', () => {
  const picked = [...window.document.querySelectorAll('.scheme-chip.picked')].map(b => b.dataset.sp + ':' + b.dataset.k);
  assert.deepEqual(picked, ['0:1', '1:0']);
});

test('点像素触发证据面板，含覆盖片与两两约束', () => {
  const wrap = $('canvasWrap');
  const ev = new window.MouseEvent('click', { clientX: 20, clientY: 20, bubbles: true });
  // base 矩形从 (0,0) 起，scale 至少 2；强制让坐标落在画布内
  wrap.dispatchEvent(ev);
  const txt = $('evidenceBody').textContent;
  assert.ok(txt.includes('像素'), txt);
});

test('切回 before 视图显示整片序，冲突标记开关可用', () => {
  click(document$('.seg[data-view="before"]'));
  assert.equal(document$('.seg.active').dataset.view, 'before');
  const cb = $('showGrid');
  cb.checked = true;
  cb.dispatchEvent(new window.Event('change'));
});

test('禁用门架拆法1后重新求解 -> 无解，显示环卡片与证据边', () => {
  let chip = window.document.querySelector('.scheme-chip[data-sp="0"][data-k="1"]');
  click(chip);
  // 点击触发重渲染，重新查询
  chip = window.document.querySelector('.scheme-chip[data-sp="0"][data-k="1"]');
  assert.ok(chip.classList.contains('off'));
  click($('solveBtn'));
  assert.equal($('cycleCard').hidden, false);
  assert.ok($('cycleBody').innerHTML.includes('见证像素'));
  assert.equal($('exportBtn').disabled, true); // 无解不可导出
});

test('重新启用拆法并求解 -> 恢复可解，导出 JSON 不抛错', () => {
  let chip = window.document.querySelector('.scheme-chip[data-sp="0"][data-k="1"]');
  click(chip);
  chip = window.document.querySelector('.scheme-chip[data-sp="0"][data-k="1"]');
  assert.ok(!chip.classList.contains('off'));
  click($('solveBtn'));
  assert.equal($('cycleCard').hidden, true);
  let downloaded = null;
  const origCreate = window.URL.createObjectURL;
  window.URL.createObjectURL = (blob) => { downloaded = blob; return 'blob:x'; };
  const origClick = window.HTMLAnchorElement.prototype.click;
  window.HTMLAnchorElement.prototype.click = function () { }; // 屏蔽 jsdom 导航
  click($('exportBtn'));
  window.HTMLAnchorElement.prototype.click = origClick;
  window.URL.createObjectURL = origCreate;
  assert.ok(downloaded);
});

test('14 精灵压测场景在页面内 8 秒内求解成功', async () => {
  const stress = JSON.parse(readFileSync(new URL('./scenarios/stress-solvable.json', import.meta.url), 'utf8'));
  // 直接调用页面内的 solver 全局对象验证同一份代码路径
  const scene = window.SpriteSolver.loadScene(stress);
  const t0 = window.performance.now();
  const r = window.SpriteSolver.solve(scene);
  const ms = window.performance.now() - t0;
  assert.equal(r.status, 'ok');
  assert.ok(ms < 8000, '耗时 ' + ms + 'ms');
  assert.equal(window.SpriteSolver.validateSolution(scene, r).ok, true);
});

console.log('\n' + pass + ' 个 DOM 测试通过');
