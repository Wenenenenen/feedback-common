# 遗物藏点核算台（Relic Cache Odds）

探险游戏「遗物藏点」的精确核算网页。策划给每个藏点设了偏好遗物权重：
每个藏点恰放一件、同一件遗物全图只出现一次；锁住一个藏点后，其余藏点的
概率必须在同一套独占摆法上联动重算。本工具把**每张合法摆法**当作一等公民，
用自研位掩码动态规划 + `BigInt` 精确求出总权重、每点各遗物的约分概率，
并按约定的字典序把票号切成权重长度的连续区间，支持十进制票号反查摆法与区间。

- 纯前端、**零运行时依赖**、无抽样、无现成计数/匹配库；
- 浏览器与 Node 测试共用同一份引擎 `src/engine.js`（UMD：浏览器 `window.RelicEngine` / Node `require`）；
- 自包含构建产物 `index.html` 与 `web/index.html`（CSS/引擎/样例/脚本全部内联，约 75 KiB），
  既可由静态服务器以仓库根或 `web/` 为根托管，也可直接 `file://` 双击打开（自动载入内置样例）；
- 总权重、分子、约分分子分母、票号、区间、序号全部为任意精度十进制字符串，
  `16! × 10^96`（约 110 位）已验证不丢位。

## 快速开始

```bash
# 引擎黄金值 + 90 组随机小数据与独立暴力枚举对拍（含构建）
npm test

# 构建自包含页面（同时写 ./index.html 与 ./web/index.html）
npm run build

# 启动页面（两种托管约定都可以）
npm run serve          # 仓库根为根，端口 8751 → http://localhost:8751/index.html
npm run serve:web      # web/ 为根，端口 26141 → http://localhost:26141/

# Playwright 端到端验收（自动起服务器、使用全局 Playwright / 缓存 Chromium）
npm run test:qa        # = node tests/qa-acceptance.cjs，10 个场景
```

也可以直接用浏览器打开 `web/index.html` 或仓库根 `index.html`。

## 数据格式（与 `samples/relic-cache-odds.json` 同构）

```json
{
  "caches": ["北岗", "水亭", "旧库"],
  "relics": [2, 5, 9],
  "weights": [[4, 1, 0], [3, 2, 6], [0, 2, 5]],
  "locks": [{ "cache": "旧库", "relic": 9 }]
}
```

约定（与题目素材说明一致）：

- `caches`：藏点名称数组，**输入顺序就是摆法字典序的逐位比较顺序**；长度 1..16。
- `relics`：遗物编号整数数组，与 `caches` 等量（1..16）、编号唯一；
  **矩阵列按此数组顺序排列**，但票号排序按编号**数值升序**（例如 `relics:[9,2]`
  时，序列 `(2,9)` 排在 `(9,2)` 之前）。
- `weights[i][j]`：藏点 `caches[i]` 放 `relics[j]` 的权重，**非负整数**；
  `0` 表示该配对不产生有效摆法（摆法权重含零因子即无效）。
- `locks`：可选锁定列表，`cache` 为藏点名称、`relic` 为遗物编号；
  锁定表示该藏点必须放该遗物，违背锁定的摆法无效。

页面支持：文件选择 / 拖放导入任意同构 JSON、一键载入内置样例、
逐个权重输入框直接改数（非法值标红并暂停重算）、每个权重格上的「锁」按钮
锁定/解锁该配对、每行下拉框选择锁定遗物或「不锁定（解锁）」、行内「解锁」按钮、
复制见证文本、导出见证 JSON、导出 / 复制当前配置 JSON（严格 JSON，可再导入闭环）、
明暗主题切换、响应式与打印样式。

## 核算与票号约定

1. **有效摆法**：n 个藏点各分配一件互不相同的遗物（即 `relics` 的一个排列），
   每个被选配对权重均为正，且满足全部锁定。摆法权重 `W = ∏_i weights[i][p_i]`。
2. **总权重** `T = Σ 有效摆法 W`；藏点 `i` 放遗物 `r` 的概率
   `P(i,r) = N(i,r) / T`，其中 `N(i,r) = Σ_{有效摆法: p_i=r} W`，
   用欧几里得 gcd 约分为最简分数（`0` 显示为 `0`，`1/1` 显示为 `1`，
   单元格 `data-num/data-den` 始终是约分后的整数串）。
3. **票号编排**：有效摆法按「藏点输入顺序逐位比较遗物编号数值」的字典序排列；
   第 k 个摆法依次领取连续票号段，半开区间 `[start_k, end_k)`，
   段长 `end_k - start_k = W_k`，票号从 `0` 起。区间两两不交且恰好覆盖 `[0, T)`。
4. **票号反查**：输入十进制票号（任意长度数字，允许逗号/空格分组）：
   - `0 ≤ t < T`：沿字典序票块树分层下钻，返回命中摆法（按藏点顺序的
     `藏点 → #编号` 构成、各点权重）、0 起摆法序号、半开区间、整数票号范围、
     摆法权重与件内偏移；
   - `t ≥ T` 或非法：不返回摆法，输入框标红，错误信息给出
     闭区间 `[0, T-1]` 与半开账 `[0, T)`；
   - `T = 0`（无解）：概率表与票号结果清空，显示中文无解原因，
     但权重表与锁定控件全部保留，撤回改动后可立即重新查验。

### 算法（`src/engine.js`，无任何组合/匹配库）

- 反向后缀 DP：`dp[i][mask]` 为藏点 `i..n-1` 在 `mask` 中遗物已被占用时
  所有合法后缀摆法的权重和，`cnt[i][mask]` 为对应摆法件数；
  基例 `dp[n][mask]=cnt[n][mask]=1`。锁定把该层候选收缩为唯一列，
  零权重候选直接跳过。扁平位掩码数组 + `BigInt`，复杂度 `O(n²·2ⁿ)` 量级
  （实际状态转移约 `n·2ⁿ` 次），n=16 毫秒级。
- 正向前缀 DP `fwd[i][mask]` 与边缘分子：
  `N(i,j) += fwd[i][mask] · w[i][j] · dp[i+1][mask|1<<j]`。
- 无解诊断：先查空候选行，再查同一遗物被多藏点锁定，最后枚举藏点子集做
  Hall 短缺检测（可选遗物并集大小 < 藏点数），给出指向具体藏点与遗物的原因
  （验收点 5 的「前三点共享两件遗物」即命中此分支）。
- 票号下钻复用 `dp/cnt` 分层表：在每个藏点位按遗物编号升序枚举候选，
  票块长度 `block = prefixW · w[i][j] · dp[i+1][nm]`，用局部票号比较下钻、
  累加跳过块的长度与摆法件数，`O(n²)` 得到区间与序号。

## 验收黄金值（`tests/engine.test.js` + `tests/qa-acceptance.cjs`）

- 仓库样例：`T=55`，有效摆法 2 个；北岗 `#2/#5/#9 = 8/11, 3/11, 0`，
  水亭 `= 3/11, 8/11, 0`，旧库（锁 `#9`）`= 1`；票 `0..39 → (北岗#2,水亭#5,旧库#9) [0,40)`，
  票 `40..54 → (#5,#2,#9) [40,55)`，票 55 越界。
- 验收点 2 夹具 `(2,3,0)/(5,7,11)/(0,13,17)`：`T=779`；第一藏点最小编号
  概率 `524/779`、最大编号 `0`；三段区间 `[0,238)、[238,524)、[524,779)`。
- 验收点 3：16×16 权重全 `10^6`：`T = 16! × 10^96`，256 个边缘概率全为 `1/16`；
  票 0 命中 `(1,2,…,16) [0,10^96)`，末票命中逆序 `(16,…,1)`。
- 验收点 4：`caches:["Z","A"]、relics:[9,2]、weights:[[3,2],[7,5]]`：
  `T=29`；票 0/13 → `(2,9) [0,14)`，票 14/28 → `(9,2) [14,29)`，票 29 越界。
- 验收点 5：4 藏点中前 3 行仅前 2 件遗物为正、第 4 行有 4 个正权重 →
  Hall 冲突无解，概率/票号清空；把 6 个零格恢复为 1 后 `T=24`，票 0 → `[0,1)`。
- `tests/engine.test.js` 另含 90 组随机小数据与独立笛卡尔积暴力枚举的
  总数 / 全部分子 / 约分 / 逐区间首尾票 / 小账本逐票对拍。

## 自动化钩子（供校验脚本使用）

关键 DOM 约定：

- `#fileInput`（文件选择，`accept=".json"`）、`#importBtn`、`#loadSampleBtn`、
  `#exportConfigBtn`、`#copyConfigBtn`、`#copyWitnessBtn`、`#exportWitnessBtn`；
- `#alertBox.show` + `#alertBody`（导入/输入错误汇总）、`#sourceLabel`、`#sourceBadge`；
- 编辑表 `#weightTable`：`input.weight-input[data-i][data-j]`（`i`=藏点序、`j`=relics 列序）、
  `button[data-lock-cell][data-i][data-j]`（`aria-pressed` 表示该配对是否锁定）、
  `select.lock-select[data-i]`（option value 为遗物编号字符串，`""` = 解锁）、
  `button[data-unlock-row][data-i]`；
- 结果：`#dimCount`、`#totalWeight`（纯十进制总权重串，另带 `data-value`）、
  `#placementCount`、`#lockedCount`；
  `#noSolution.show` + `#noSolutionReason`、`#probWrap`（无解时 hidden）、
  `#probCleared`、`#probHead/#probBody`；
  概率格 `td.prob-cell[data-cache-i][data-relic-j][data-relic-id][data-num][data-den][data-numerator]`，
  分数元素 `span.prob-frac`（文本即约分分数或 `0`/`1`）；
- 票号：`#ticketInput`（非法/越界时加 `.invalid`）、`#lookupBtn`（在 `#lookupForm` 内）、
  `#lookupResult`；命中时 `.lr-card` 内 `.lr-interval`（文本形如 `[0, 14)`）、
  `.lr-ordinal`（含「0 起序号 k」）、`.lr-placement li .lr-relic`（文本 `#编号`）、
  `.lr-factor`；越界时 `.lr-error`；无解清空时 `[data-lookup-cleared]`；
- `#witnessText`（readonly textarea，完整见证，剪贴板内容与其逐字一致）。

页面同时暴露 `window.RelicEngine` 与 `window.RelicCacheOdds`：

```js
window.RelicCacheOdds.loadObject(jsonObject);   // 导入同构配置
window.RelicCacheOdds.loadSample();            // 重新载入内置样例
window.RelicCacheOdds.setWeight(i, j, '10');   // 改权重并重算
window.RelicCacheOdds.setLock(i, 9);           // 锁定藏点 i 到遗物 #9；null/'' 解锁
window.RelicCacheOdds.lookupTicket('14');      // 查验票号，返回可 JSON 序列化结果
window.RelicCacheOdds.getState();              // 当前可编辑状态（BigInt 均为十进制串）
window.RelicCacheOdds.getSnapshot();           // 总账 + 概率表 + 最近票号查询 + 见证文本
```

所有返回值中的大整数均为十进制字符串，可直接 `JSON.stringify`。

## 目录结构

```
index.html                 构建产物：自包含单页（仓库根入口，与 web/index.html 相同）
web/index.html             构建产物：自包含单页（以 web/ 为静态根时的入口）
styles.css                 全部样式（明暗双主题、响应式、表格/结果/截图友好）
src/engine.js               精确账本引擎（UMD，浏览器/Node 共用）
src/app.js                 页面控制器（状态、渲染、事件、导入导出、自动化钩子）
src/page.template.html     页面模板（构建时内联 CSS/引擎/样例/脚本）
scripts/build-web.cjs      内联构建 -> index.html + web/index.html
samples/relic-cache-odds.json  任务素材样例
tests/engine.test.js       node:test 黄金值 + 随机暴力对拍 + 校验 + 产物检查
tests/qa-acceptance.cjs    Playwright 端到端验收（自启服务器，10 场景）
.qa/                       验收截图（gitignore）
```
