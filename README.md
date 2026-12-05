# 技能树退点核对

技能树改版后的退点方案核对工具：在"保留一项必须连带其全部前置、互相依赖同留同退"
的约束下，求全局最小费用的保留/退款方案，并标出每项在所有最优方案中的状态。

## 运行

```bash
python3 -m http.server 8000
# 打开 http://localhost:8000/
```

直接双击 `index.html`（file://）也能用，只是求解会回退到主线程（大数据时页面会短暂卡顿）。

## 功能

- **导入**：按 `samples/talent-refunds.json` 格式导入（`id` 唯一非负整数，费用 0~1e9 整数，
  `requires` 为前置技能 id，`lock` 取 `keep`/`refund`/`free`），合计最多 60000 项，导入时逐项校验。
- **单项锁定**：表格中每项可切换 自由/锁留/锁退；互相依赖组（强连通分量）会标出组号，
  点击组徽章进入组视图，可整组锁留/锁退/解锁（锁定任一项即锁定整组）。
- **求解**：每项按最终选择计一次费用（保留付 `keep`，退款付 `refund`），求全局最小总费用。
  算法为自实现的最小费用闭包：Tarjan 缩点 + Dinic 最小割，无任何现成流量/优化库。
- **每项标记**：由最小割残余网络推出——源点可达集中的项在所有最优方案里**必留**，
  可达汇点的**必退**，其余**可选**。
- **预览**：展示所有最优方案中保留项最少的一套（残余图中源点可达集即最小最优闭包）。
- **锁定冲突**：锁留项的保留闭包中含有锁退项时，给出一条连接两端锁项的依赖链
  （同组冲突会注明"必须同留同退"），链上 id 可点击跳转。
- **导出**：下载 `refund-plan.json`，含最小总费用、预览方案（keep/refund 两列 id）、
  每项标记（`must-keep`/`must-refund`/`optional`、预览中是否保留、所属组）及当前锁定。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.html` / `styles.css` / `app.js` | 页面与交互 |
| `solver.js` | 求解器（同时作为 Web Worker 加载；浏览器/Node 均可运行） |
| `samples/talent-refunds.json` | 示例数据 |

求解器可用 Node 直接验证：

```bash
node -e "console.log(JSON.stringify(require('./solver.js').solve(require('./samples/talent-refunds.json').skills)))"
```
