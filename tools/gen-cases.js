/* 生成验收点 2/3/4 的标准场景 JSON 到 samples/cases/，可供页面「导入 JSON」直接加载。
 * 运行: node tools/gen-cases.js
 * 数值断言见 tools/selftest.js（同一组场景）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const cases = {
  // 验收点 2：跨接缝直线通道；x=14 发光(8,0,0)，x=17 发光(0,7,4)；
  // x=15（左区局部 [15,3,3]）目标衰减 (2,1,1)，其余默认。
  'acceptance-2-attenuation.json': {
    chunks: [
      { at: [0, 0, 0], cells: [
        { at: [14, 3, 3], emit: [8, 0, 0] },
        { at: [15, 3, 3], atten: [2, 1, 1] },
      ] },
      { at: [1, 0, 0], cells: [
        { at: [1, 3, 3], emit: [0, 7, 4] },
      ] },
    ],
    events: [],
    _expected: {
      '0,0,0@[15,3,3]': [6, 5, 2],
      '1,0,0@[0,3,3]': [5, 6, 3],
    },
  },

  // 验收点 3：单格宽跨缝通道；灯在左区边界，初始 7，先改 4；
  // 卸载左区 → 右区边界 3→0；重载 → 回到 3；灯格改实心（保留 emit）→ 右区归 0。
  'acceptance-3-unload-solid.json': {
    chunks: [
      { at: [0, 0, 0], cells: [{ at: [15, 3, 3], emit: [7, 0, 0] }] },
      { at: [1, 0, 0], cells: [] },
    ],
    events: [
      { op: 'set', chunk: [0, 0, 0], at: [15, 3, 3], emit: [4, 0, 0] },
      { op: 'unload', chunk: [0, 0, 0] },
      { op: 'load', chunk: [0, 0, 0] },
      { op: 'set', chunk: [0, 0, 0], at: [15, 3, 3], solid: true },
    ],
    _expected: {
      afterStep1: '1,0,0@[0,3,3] = 3',
      afterStep2: '1,0,0@[0,3,3] = 0 (unload)',
      afterStep3: '1,0,0@[0,3,3] = 3 (reload, settings kept)',
      afterStep4: '1,0,0@[0,3,3] = 0 (solid blocks)',
    },
  },

  // 验收点 4：样例左区灯旁加弱红灯(6)；卸载/重载清单只列右区；删除弱灯后清单为空、导出不变。
  'acceptance-4-weak-lamp.json': {
    chunks: [
      { at: [0, 0, 0], cells: [{ at: [15, 3, 3], emit: [7, 2, 0] }] },
      { at: [1, 0, 0], cells: [] },
    ],
    events: [
      { op: 'set', chunk: [0, 0, 0], at: [14, 3, 3], emit: [6, 0, 0] },
      { op: 'unload', chunk: [0, 0, 0] },
      { op: 'load', chunk: [0, 0, 0] },
      { op: 'remove', chunk: [0, 0, 0], at: [14, 3, 3] },
    ],
    _expected: {
      step2_ledgerChunks: ['1,0,0'],
      step3_ledgerChunks: ['1,0,0'],
      step4_ledgerChunks: [],
      finalRightSeam: [6, 1, 0],
    },
  },
};

const dir = path.join(__dirname, '..', 'samples', 'cases');
fs.mkdirSync(dir, { recursive: true });
for (const [name, obj] of Object.entries(cases)) {
  // _expected 是给人看的注记，不参与导入语义；写出时保留也无妨（解析器忽略未知字段）
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj, null, 2) + '\n');
  console.log('written samples/cases/' + name);
}
console.log('done');
