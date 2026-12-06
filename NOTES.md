# 回合制行动条演算器：实现口径

## 样例

`samples/turn-gauge-cases.zip` 解压后有两份文件：`spec.md` 与 `basic_battle.json`。
`basic_battle.json` 是合法 JSON（1821 字节，含 4 名角色、1 条脚本、1 个插队），
`tests/engine.test.js` 读取副本 `tests/fixtures/basic_battle.json`，解压后与本副本
做了一次逐字段比对，除末尾换行外内容一致。

## 实现细节

- `track_length` 按输入值参与运算，不硬编码 10000；`d` 的归零钳制与拉/推量都按该值计算。
- 冻结解除后的半程重入用 `track_length/2`，样例中即 `5000/1`。
- `max_steps` 语义为“最多执行多少个 step”，样例 15 与上限 5000 取小。
- `script_actions` 绑定到“全局第几次普通回合”（`ordinaryTurnCount`，只计普通回合，
  不含插队、追加攻击与冻结跳过）。页面用独立的“全局普通回合”指示器区分。
- 同刻自然到达按 `id` 的 **ASCII** 升序（JS 字符串默认比较），不使用本地化比较。
- 自拉/自推条暂存仅针对“自身普通回合内、目标为行动者本人”的 advance/delay；
  对他人立即结算。
- 同一 `(turn_index, actor_id)` 的多条脚本，以第一条为准。
- `add_buff` 允许 `value <= 0`（减益），`speed_pct` 的 `value` 以万分之几表示
  （`2000` = +20%）。
- 速度增量维护：角色维护 `pctSum` / `flatSum` / `freezeCount`，加删状态只做增量更新，
  删除状态后仍与全量重算逐位一致（`tests/engine.test.js` 有对应测试）。
- 有理数比较全部用交叉相乘，`d.subMulInt(dt, v)` 与 `_advanceTime` 的极小值选择都不
  经过浮点；`toDecimal` 仅用于界面展示。

## 已知与 spec 的字面差异

- `remove_buff` 允许只给 `kind`，或同时给 `buff_id` 与 `kind`（两者都处理）。
- 页面“同一时刻”不区分普通回合计数时，以 `ordinary_turn` 字段显式导出。
