/*!
 * 内置样例：samples/parade-slots.json 的原样副本（JSON 内容逐字一致）。
 * 仅用于双击 index.html（file:// 下 fetch 本地 JSON 可能被浏览器拦截）时的回退；
 * 通过本地服务器打开时页面优先 fetch 仓库里的 samples/parade-slots.json。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ParadeSampleData = factory();
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';
  return { SAMPLE: {
  "guide": "队编号id唯一。weight是正整数，offsets是非负整数推迟拍数。windows是队伍自身相对时标的通道窗，closed是全局停用窗。所有时窗为非负整数半开区间，zone同名即共用。",
  "teams": [
    {
      "id": 1,
      "weight": 1,
      "offsets": [
        0,
        2,
        3
      ],
      "windows": [
        {
          "zone": "gate",
          "from": 0,
          "to": 2
        }
      ]
    },
    {
      "id": 2,
      "weight": 2,
      "offsets": [
        0,
        2
      ],
      "windows": [
        {
          "zone": "gate",
          "from": 0,
          "to": 1
        }
      ]
    },
    {
      "id": 3,
      "weight": 1,
      "offsets": [
        0,
        1
      ],
      "windows": [
        {
          "zone": "ramp",
          "from": 1,
          "to": 3
        }
      ]
    }
  ],
  "closed": [
    {
      "zone": "ramp",
      "from": 1,
      "to": 2
    }
  ]
}, SOURCE: 'samples/parade-slots.json' };
});
