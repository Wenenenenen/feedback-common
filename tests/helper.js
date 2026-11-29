/* Node 测试入口：把浏览器脚本加载进同一上下文 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

globalThis.window = globalThis;
const dir = path.join(__dirname, '..', 'js');
['util.js', 'model.js', 'bags.js', 'solver.js', 'render.js'].forEach(function (f) {
  vm.runInThisContext(fs.readFileSync(path.join(dir, f), 'utf8'), { filename: f });
});

module.exports = globalThis.RPG;
