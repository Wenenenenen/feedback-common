/*!
 * src/sample-data.js — 与 samples/archive-dictionaries.json 保持同一份样例。
 * 页面通过 fetch 读取 samples/ 下的真实文件；file:// 或路径不可达时用此内嵌副本。
 * tests/planner.test.js 会断言两者深相等，防止漂移。
 */
(function (root, factory) {
  var data = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = data;
  } else {
    root.ARCHIVE_SAMPLE = data;
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';
  return {
    "limit": 2,
    "dictionaries": [
      { "id": 1, "header": 5 },
      { "id": 2, "header": 3 },
      { "id": 3, "header": 6 }
    ],
    "pages": [
      { "id": 1, "raw": 20, "sizes": { "1": 12, "2": 13 } },
      { "id": 2, "raw": 16, "sizes": { "2": 10, "3": 11 } },
      { "id": 3, "raw": 12, "sizes": { "3": 5 } }
    ]
  };
});
