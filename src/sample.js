// 内置示例：与 samples/unfolded-hatch.json 内容一致，供 file:// 直接打开或 fetch 失败时兜底。
// 该数据为 CC0 原创合成数据（任务素材）。
export const SAMPLE_DOC = {
  "format": "vertices为三维坐标，faces用零基索引并假定非退化。blocked每条为两个无向顶点索引。trace.face为起始面，at为严格面内的重心坐标，toward为同面内或延伸平面上的方向参考点的重心坐标，两者各自和为1。方向从at指向toward，length为世界长度。参数可用分数字符串。",
  "vertices": [
    [
      0,
      0,
      0
    ],
    [
      3,
      0,
      0
    ],
    [
      0,
      3,
      0
    ],
    [
      0,
      0,
      3
    ],
    [
      3,
      3,
      0
    ]
  ],
  "faces": [
    [
      0,
      1,
      2
    ],
    [
      1,
      0,
      3
    ],
    [
      1,
      4,
      2
    ]
  ],
  "blocked": [],
  "trace": {
    "face": 0,
    "at": [
      "1/3",
      "1/3",
      "1/3"
    ],
    "toward": [
      "2/3",
      "1/3",
      0
    ],
    "length": "3/2"
  }
};
