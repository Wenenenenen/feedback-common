/* 保证页面自包含副本 web/solver.js 与权威实现 js/solver.js 不漂移 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('web/solver.js 与 js/solver.js 内容一致', () => {
  const a = fs.readFileSync(path.join(__dirname, '..', 'js', 'solver.js'), 'utf8');
  const b = fs.readFileSync(path.join(__dirname, '..', 'web', 'solver.js'), 'utf8');
  assert.equal(a, b, '两份 solver.js 已分叉，请用 js/solver.js 覆盖 web/solver.js');
});
