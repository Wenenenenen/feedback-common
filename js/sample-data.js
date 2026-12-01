/* 由 samples/club-round.json 生成，供页面在 file:// 下离线载入示例；请勿手改。 */
globalThis.CLUB_ROUND_SAMPLE = {
  "说明": "席差等于主席次数减客席次数，本轮主席加1、客席减1、轮空不变。积分为0到10000的整数。已交手和禁配均按无向对。锁桌依次填主席编号、客席编号。最终先比轮空编号，无轮空记0；再把每桌写成较小编号、较大编号、主席编号的三元组，排序后按整数序列比较。无解见证只优化合法桌数，相同桌数可任选其一。",
  "players": [
    {
      "id": 1,
      "score": 6,
      "club": "红",
      "byes": 0,
      "balance": 1,
      "seats": [
        "主",
        "客"
      ]
    },
    {
      "id": 2,
      "score": 6,
      "club": "蓝",
      "byes": 0,
      "balance": 0,
      "seats": [
        "主",
        "客"
      ]
    },
    {
      "id": 3,
      "score": 3,
      "club": "红",
      "byes": 0,
      "balance": -1,
      "seats": [
        "主",
        "客"
      ]
    },
    {
      "id": 4,
      "score": 3,
      "club": "绿",
      "byes": 0,
      "balance": 0,
      "seats": [
        "主",
        "客"
      ]
    },
    {
      "id": 5,
      "score": 0,
      "club": "蓝",
      "byes": 0,
      "balance": 1,
      "seats": [
        "主",
        "客"
      ]
    },
    {
      "id": 6,
      "score": 0,
      "club": "绿",
      "byes": 0,
      "balance": -1,
      "seats": [
        "主",
        "客"
      ]
    }
  ],
  "played": [
    [
      1,
      2
    ]
  ],
  "blocked": [
    [
      3,
      6
    ]
  ],
  "locked": []
};
