/*
 * 内嵌样例副本：与 samples/checkpoint-traps.json 内容一致。
 * 页面通过 http 服务打开时优先 fetch 磁盘上的 samples/checkpoint-traps.json
 * （便于替换成满额数据）；file:// 直接双击打开时 fetch 会被浏览器拦截，
 * 此时使用本副本，保证页面开箱即有可分析的数据。
 */
(function () {
  const SAMPLE = {
    "说明": "结果依次写目标状态编号、耗券量0或1、是否启用。状态和操作用独立非负整数编号，结果按操作内数组下标定位。一步先选操作再选结果，够券才扣券并进目的状态。目标零步胜利，不执行其出边；failure列表为终止失败，不可兼作目标。",
    "states": [
      { "id": 0, "name": "河边" },
      { "id": 1, "name": "浮桥" },
      { "id": 2, "name": "坡道" },
      { "id": 3, "name": "营地" }
    ],
    "actions": [
      {
        "id": 1,
        "state": 0,
        "results": [
          [1, 0, true],
          [2, 1, true]
        ]
      },
      {
        "id": 2,
        "state": 1,
        "results": [
          [3, 0, true]
        ]
      },
      {
        "id": 3,
        "state": 2,
        "results": [
          [3, 0, true]
        ]
      }
    ],
    "goals": [3],
    "failure": [],
    "query": [0, 1]
  };
  if (typeof window !== 'undefined') {
    window.CHECKPOINT_TRAPS_SAMPLE = SAMPLE;
  } else if (typeof globalThis !== 'undefined') {
    globalThis.CHECKPOINT_TRAPS_SAMPLE = SAMPLE;
  }
})();
