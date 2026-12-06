/* 内置样例：内容与 samples/coast-energy.json 完全一致。
   页面优先通过 fetch 加载 samples/coast-energy.json（本地静态服务器 / 发布环境），
   在 file:// 等无法 fetch 的环境下回退到本内置数据。 */
window.COAST_SAMPLE = {
  "guide": "速度档为1至16，初始档可为0。容量capacity为1至128，电量为非负整数。dist为正整数且至多1000000。rise和fall是该段相对入段档可增减的最大档数。modes只列该段可选档，每档最多一项。finish给终档闭区间与最低电量。",
  "capacity": 5,
  "start": { "speed": 1, "charge": 3 },
  "finish": { "minSpeed": 1, "maxSpeed": 3, "minCharge": 1 },
  "segments": [
    {
      "dist": 5, "rise": 2, "fall": 0,
      "modes": [
        { "speed": 1, "spend": 0, "regen": 0 },
        { "speed": 3, "spend": 2, "regen": 0 }
      ]
    },
    {
      "dist": 4, "rise": 1, "fall": 2,
      "modes": [
        { "speed": 2, "spend": 1, "regen": 2 },
        { "speed": 3, "spend": 2, "regen": 0 }
      ]
    },
    {
      "dist": 3, "rise": 1, "fall": 2,
      "modes": [
        { "speed": 1, "spend": 0, "regen": 0 },
        { "speed": 3, "spend": 1, "regen": 0 }
      ]
    }
  ]
};
