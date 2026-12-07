/* 由 samples/groove-clearance.json 生成；file:// 直接打开页面时的内置示例兜底。
   通过 http 服务打开时页面会优先 fetch 仓库中的 samples/groove-clearance.json。 */
window.GROOVE_SAMPLE_DATA = {
  "inner": 20,
  "outer": 65,
  "sectorsPerTurn": 4,
  "gap": 5,
  "sectors": [
    {
      "lo": -1,
      "hi": 2,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -2,
      "hi": 2,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -1,
      "hi": 1,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -2,
      "hi": 3,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -1,
      "hi": 2,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -2,
      "hi": 1,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -1,
      "hi": 1,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -1,
      "hi": 3,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -1,
      "hi": 1,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -2,
      "hi": 2,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -1,
      "hi": 2,
      "inwardLimit": 5,
      "lock": null
    },
    {
      "lo": -1,
      "hi": 1,
      "inwardLimit": 5,
      "lock": 28
    }
  ],
  "说明": "按播放顺序从盘外向内列扇位，末圈可不满。第i位两边半径为r[i]+lo和r[i]+hi，lo不大于hi，盘面内外限含端点。inwardLimit约束本位到下一位之差r[i]-r[i+1]，最后一项无后继。lock为整数或null。编号从0开始。半径、偏移、收量上限、间距的绝对值均不超过100万，间距和收量上限非负。导出JSON按输入顺序列中心半径整数数组。"
};
