# 多队列 GPU 同步与管线屏障校验约定 (barrier-hazard-cases)

## 1. 规模与资源模型
- 队列固定 3 条：`graphics`、`compute`、`transfer`；命令总数上限 `4000`，资源上限 `256`，访存记录上限 `10000`。
- 贴图（`image`）：`mipLevels * arrayLayers <= 64`，每个 `(mip, layer)` 独立维护布局与初始化状态。合法布局：`UNDEFINED`、`GENERAL`、`COLOR_ATTACHMENT`、`DEPTH_STENCIL_ATTACHMENT`、`SHADER_READ_ONLY`、`TRANSFER_SRC`、`TRANSFER_DST`、`PRESENT`。
- 缓冲（`buffer`）：访存使用半开字节区间 `[offset, offset + size)`。
- 内存别名（`heaps`）：若两资源绑定同一 `heapId` 且其物理字节区间 `[heapOffset, heapOffset + byteSize)` 相交，对相交物理字节的未同步写/读或写/写构成 `ALIAS_OVERLAP`。

## 2. 管线阶段偏序与合法访存掩码
- 图形链偏序：`TOP_OF_PIPE < DRAW_INDIRECT < VERTEX_INPUT < VERTEX_SHADER < FRAGMENT_SHADER < EARLY_FRAGMENT_TESTS < LATE_FRAGMENT_TESTS < COLOR_ATTACHMENT_OUTPUT < BOTTOM_OF_PIPE`。
- 计算链偏序：`TOP_OF_PIPE < COMPUTE_SHADER < BOTTOM_OF_PIPE`。
- 传输链偏序：`TOP_OF_PIPE < TRANSFER < BOTTOM_OF_PIPE`。
- 复合阶段：`ALL_GRAPHICS` 包含图形链所有非首尾阶段；`ALL_COMMANDS` 包含该队列全部阶段。注意 `COMPUTE_SHADER`、`TRANSFER` 与图形链内部阶段互不可比（除非共同经由 `TOP_OF_PIPE`/`BOTTOM_OF_PIPE`/`ALL_COMMANDS` 或显式列出）。
- 阶段-访存合法组合（其余组合须拒收报错）：
  - `DRAW_INDIRECT`: `INDIRECT_COMMAND_READ`
  - `VERTEX_INPUT`: `INDEX_READ`, `VERTEX_ATTRIBUTE_READ`
  - `VERTEX_SHADER` / `FRAGMENT_SHADER` / `COMPUTE_SHADER`: `UNIFORM_READ`, `SHADER_READ`, `SHADER_WRITE`
  - `EARLY_FRAGMENT_TESTS` / `LATE_FRAGMENT_TESTS`: `DEPTH_STENCIL_READ`, `DEPTH_STENCIL_WRITE`
  - `COLOR_ATTACHMENT_OUTPUT`: `COLOR_ATTACHMENT_READ`, `COLOR_ATTACHMENT_WRITE`
  - `TRANSFER`: `TRANSFER_READ`, `TRANSFER_WRITE`
  - `ALL_GRAPHICS` / `ALL_COMMANDS`: 允许其包含任一阶段的合法访存。
  - `TOP_OF_PIPE` / `BOTTOM_OF_PIPE` 不允许携带任何非空读写 `accessMask`。

## 3. 执行依赖、内存可用/可见与链式传递
- **执行依赖（Execution Dependency）**：同队列屏障 `B` 建立从所有先前 `stage <= B.srcStageMask` 操作到后续 `stage >= B.dstStageMask` 操作的执行依赖；且屏障之间若满足 `B1.dstStageMask` 与 `B2.srcStageMask` 存在偏序衔接（`s1 <= s2`），执行依赖可跨多跳传递。
- **WAR（先读后写）**：仅要求读操作与写操作之间存在执行依赖即可（无需 `srcAccessMask`/`dstAccessMask`）。
- **RAW（先写后读）与 WAW（先写后写）**：必须同时满足：
  1. 存在执行依赖链路；
  2. 写操作已变为**可用（Available）**：存在沿依赖链可达的屏障 `B1` 覆盖该资源/区间且 `B1.srcStageMask` 覆盖写阶段、`B1.srcAccessMask` 覆盖写访存类型（或经过跨队列时间线信号量 `signal` 自动令信号前写入全部可用）；
  3. 该可用写入对后续操作**可见（Visible）**：存在同一屏障 `B1` 或其后经执行依赖衔接的屏障 `B2` 覆盖该资源/区间且 `B2.dstStageMask` 覆盖后续阶段、`B2.dstAccessMask` 覆盖后续访存类型（跨队列信号量 `wait` 对 `>= wait.stage` 自动建立可见性）。
- **布局转换**：`imageBarrier` 中 `oldLayout -> newLayout` 本身视作对该子资源范围的一次读写转换操作，须与先前全部访存同步；若 `oldLayout != UNDEFINED` 且与该 `(mip, layer)` 当前布局不同，报 `LAYOUT_MISMATCH`；若 `oldLayout == UNDEFINED`，该子资源标记为未初始化，在下次写操作前发生读操作须报 `UNINITIALIZED_READ`；命令访问贴图时若其声明 `layout` 与当前布局不符亦报 `LAYOUT_MISMATCH`。

## 4. 跨队列时间线信号量与死锁检出
- 信号量初值为 `initialValue`；同一信号量的所有 `signal.value` 必须严格递增且 `> initialValue`（重复或降序须作非法输入拒收）。
- 列表顺序不限：等待 `(sem, w)` 可出现在提交数组里对应发信之前，按值匹配满足 `s >= w` 的最小发信值 `s` 建立跨队列先后边；若无任何发信满足 `s >= w`，报 `SEMAPHORE_UNSATISFIED`；若提交与队列顺序构成的依赖图存在有向环，报 `SEMAPHORE_DEADLOCK` 并输出完整环路提交编号。

## 5. 最少插入数兼容屏障修补规则
- 仅针对队内可修补的数据/布局/别名风险（跨队列死锁或缺失跨队列信号量须明确标出不可仅靠队内屏障修补）：
- 按各队列命令顺序扫描，采用区间刺穿最优放置：仅当即将执行的命令 `cmd` 相对先前操作存在未解决的队内 `RAW/WAW/WAR/LAYOUT_MISMATCH/ALIAS_OVERLAP` 时，紧邻 `cmd` 之前插入**唯一一条**合并屏障，一次性合并当前全部未覆盖冲突所需的最小 `srcStageMask/dstStageMask`、`srcAccessMask/dstAccessMask` 及 `oldLayout -> newLayout` 转换（不删除已有合法屏障，不改变命令次序）。由此得到的插入屏障条数为全局数学最小值；导出修补后 JSON 重新导入必须通过且零风险。
