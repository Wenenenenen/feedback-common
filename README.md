# 等距游戏精灵深度拆片工具

按逐像素深度把互相遮挡的等距精灵（摊位、拱门等）切成连续竖片，并求出无环的绘制顺序，
解决"整张贴图换排序总有一边画反"的问题。纯前端、零依赖、不调用任何外部约束求解器。

## 规则模型

- 画布最大 **320×240**，最多 **14 张**精灵，整数摆放位置 `(x, y)`，逐像素 `depth`。
- 深度 `0` 表示透明，不参与任何约束；正值**越小越近**；同深度时精灵编号小的在前。
- 每张精灵最多 **4 个预设拆法**：0 号不切（整片），其余用局部整数横坐标切成
  **连续半开竖片** `[x0, x1)`，片间像素不相交。
- 对画布每个像素，收集所有覆盖它的不透明片，按 `(depth, 精灵编号)` 从前到后排序，
  **所有两两配对**都生成一条"后排片先画 → 前排片后画"的有向约束（即使两片都被第三片挡住，
  约束也完整保留并作为证据）。
- 只有所选拆法组合让约束图成为 **DAG** 时才有解。

## 优化目标与搜索

1. **总片数最少**；
2. 平手时按精灵编号升序、拆法编号升序取字典序最小的组合。

实现为按精灵编号的 DFS（拆法编号升序尝试）+ **迭代加深总片数预算 T**，
每加入一张精灵就增量建图并做 DFS 环检测剪枝，配合成对约束缓存。
首个成功预算下的第一个解即全局最优。

绘制顺序用 Kahn 拓扑：每一步在所有"先序约束已满足"的就绪片中，
取 `(精灵编号, 片序)` 最小的先画。

无解时不导出任何方案：改用 0 号整片建图，找出一条有向环，
每条环边都附带一个见证像素坐标，在画布与侧栏环图中标出。

## 文件

| 文件 | 作用 |
| --- | --- |
| `src/solver.js` | 求解核心，UMD，浏览器与 Node 通用，无依赖 |
| `app.js` / `index.html` / `style.css` | 网页界面 |
| `samples/sprite-depths.json` | 样例数据 |
| `tests/run-tests.mjs` | 求解器单元测试与压测入口 |
| `tests/make-stress.mjs` | 14 精灵 ×4 拆法的成组交叉压测场景生成器 |
| `tests/dom-test.mjs` | 基于 jsdom 的网页集成测试 |

## 使用

```bash
# 任意静态服务器即可（file:// 下 fetch 样例会被浏览器拦截）
python3 -m http.server 8000
# 打开 http://localhost:8000
```

网页功能：

- **导入 JSON** / 载入样例；精灵卡片上可勾选**禁用任意拆法**（至少保留一个）。
- 顶部切换 **拆分前（整片按编号序）/ 拆分后（约束绘制序）**。
- 开关网格、片边界、冲突/环标记；**点击任意像素**在侧栏查看覆盖片、深度排序与两两约束证据。
- 无解时画布叠加原整片图与环见证像素，侧栏画出带证据边的环图，且导出按钮禁用。
- 可解时**导出 JSON**（每片半开坐标 + 完整绘制顺序）或导出渲染 PNG。

### 导出 JSON 结构

```jsonc
{
  "canvas": { "width": 6, "height": 3 },
  "objective": { "totalSlices": 3, "rule": "..." },
  "schemes": [{ "spriteId": 1, "scheme": 1, "cuts": [2] }],
  "slices": [{ "spriteId": 1, "slices": [
    { "localX0": 0, "localX1": 2, "globalX0": 1, "globalX1": 3 } ] }],
  "drawOrder": [{ "step": 0, "spriteId": 1, "slice": 1,
    "gx0": 3, "gx1": 4, "gy0": 1, "gy1": 2, "localX0": 2, "localX1": 3 }],
  "metrics": { "constraintEdges": 2, "nodesVisited": 3, "solveMs": 0.42 }
}
```

## 测试

```bash
node tests/run-tests.mjs                                   # 10 项单元测试
node tests/make-stress.mjs tests/scenarios                 # 生成 4 个压测场景
node tests/run-tests.mjs tests/scenarios/*.json            # 含 8 秒性能门槛
# DOM 集成测试需在仓库外安装 jsdom：
#   mkdir -p /tmp/sdom && cd /tmp/sdom && npm i jsdom
node tests/dom-test.mjs
```

14 张精灵、每张 4 拆法的成组交叉场景在普通笔记本上约 **0.03–0.6 秒**完成
（要求 8 秒内），并通过逐像素 `validateSolution` 校验。

## 输入 JSON 格式

```jsonc
{
  "width": 6, "height": 3,
  "sprites": [{
    "id": 1, "name": "门架",
    "x": 1, "y": 1, "width": 3, "height": 1,
    "color": [190, 80, 40],
    "depth": [2, 1, 3],          // 长度 = width*height，行优先；0 透明
    "cuts": [[], [2]]            // 0 号必须为 []；切点严格递增且在 1..width-1
  }]
}
```
