# AOI 滞回校验台

多人游戏空间 AOI 视野与事件流校验网页。逐拍结算每个观察者的可见集，
输出严格的 Leave/Enter 增量事件流，并用双环视图核对「上拍可见→离开半径留存」
与「新候选须进进入半径」的滞回行为。

## 运行

直接打开 `dist/index.html`（单文件，引擎与样例已内联，无需服务器或依赖）。

- 打开即载入人群演示：2000 实体 / 8 观察者 / 1000 拍，t=0 展示同队强制可见
  （无视距离、不占 K）与 K=24 截断。
- 「生成 2000/500/1000 压测输入」：完整规模压测，浏览器内约 2 秒。
- 调整 `r_in / r_out / K / h_bonus` 后按「重算」；导出 JSON；导入自定义输入。

## 规则实现（与 `samples/` 约定一致）

- 每拍先应用全部事件，再同步结算存活观察者；距离用整数平方比较。
- 可见前提：位面相交 `(O.phase & E.phase) != 0` 且 `(!E.stealth || O.detect)`，
  不满足者绝对不可见并立即丧失老驻留资格。
- 同队（`team_id > 0` 且相等）满足前提即强制可见，无视距离、不占普通上限 K。
- 普通候选：上拍可见者 `d² ≤ r_out²` 留存且 `eff = priority + h_bonus`；新候选
  `d² ≤ r_in²` 且 `eff = priority`。按 `eff 降序 → d² 升序 → id 升序` 取前 K。
- 事件流：`Leave = sort(V_{t-1} − V_t)`、`Enter = sort(V_t − V_{t-1})`，先 Leave 后 Enter。

## 结构

- `src/engine.js` — 自实现空间网格 + 滞回结算引擎（无第三方空间索引）。
- `src/page.html` — 页面模板（双环 canvas、事件表、曲线、参数与导出）。
- `tools/build-page.js` — 打包 `dist/index.html`。
- `tools/brute.js` — O(观察者×实体) 朴素参考实现，仅用于交叉校验。
- `tools/verify.js` — 引擎对照 brute 的逐拍全量比对 + 2000/500/1000 性能。
- `tools/make-demo.js` / `tools/make-scenes.js` — 生成演示与说明场景。

## 校验

```
npm test        # 13 组样例逐拍比对（事件流 + 每拍可见快照），并测性能
```

引擎以脏观察者增量为常态、每拍只需重算受事件影响的观察者；`dist/` 构建为
单文件网页，服务端与 CLI 均可 `require('./src/engine.js')`。
