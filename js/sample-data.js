/* 内置小样：与 samples/break-splice-plan.json 内容一致，供 file:// 直接打开时使用。 */
(function (global) {
  global.BREAK_SPLICE_SAMPLE = {
  "main": [
    0,
    90000,
    180000,
    270000,
    360000
  ],
  "assets": [
    {
      "id": 1,
      "cuts": [
        0,
        90000,
        180000
      ]
    },
    {
      "id": 2,
      "cuts": [
        0,
        90000
      ]
    }
  ],
  "breaks": [
    {
      "id": 1,
      "cue": 130000,
      "required": false,
      "options": [
        {
          "id": 10,
          "start": 90000,
          "end": 180000,
          "score": 20,
          "clips": [
            [
              1,
              0,
              90000,
              0
            ]
          ]
        },
        {
          "id": 11,
          "start": 90000,
          "end": 270000,
          "score": 30,
          "clips": [
            [
              1,
              0,
              180000,
              1
            ]
          ]
        }
      ]
    },
    {
      "id": 2,
      "cue": 300000,
      "required": true,
      "options": [
        {
          "id": 20,
          "start": 270000,
          "end": 360000,
          "score": 7,
          "clips": [
            [
              2,
              0,
              90000,
              0
            ]
          ]
        }
      ]
    }
  ],
  "guide": "统一90kHz整数刻度，范围0到10的12次方。main及素材cuts是可独立切进或切出的边界，含片尾。clips每项是[素材编号,源入点,源出点,活动编号]，活动0至11，每个选项最多3段，按给定次序拼，段内半开。选项编号全局唯一，score是0到1000000。节目从main首点持续到末点，广告替换等长节目，区间外按原节目时标播放。目标相同的选项编号按播出先后列出，字典序比较时前缀较短者小。"
};
})(typeof globalThis !== "undefined" ? globalThis : this);
