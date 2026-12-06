# 角色表情修形校样台 · Pose Corrective Field

按 `samples/pose-correctives.json` 导入带三角面的基础网格与最多 **48** 个标定姿势，
用题面规定的**有限范围核**自行联立求解修形场；标定姿势逐点精确还原，漏填位移按零参与；
当前姿态超出所有核范围时回到基础网格；支持改控制量、半径、样本位移；
方程不可逆时指出一组相关样本并冻结上次有效结果；三维预览与导出都从
**基础网格 + 最新有效位移** 生成，导出坐标一律为**约分分数**。

纯原生 HTML/CSS/JavaScript，**零运行时第三方依赖**（3D 为自研 Canvas 2D 投影，
求解为自研秩揭示 LU 与 BigInt Bareiss 精确分数），没有使用任何现成散点插值器。

## 运行

推荐用静态服务器（页面会 `fetch` 同目录的 `samples/pose-correctives.json`）：

```bash
npm run serve            # 或 python3 -m http.server 8761
# 打开 http://127.0.0.1:8761/
```

也可以直接用浏览器打开 `index.html`（`file://` 下 fetch 会失败，页面自动载入
`src/sample-fallback.js` 中与样例逐语义一致的内置副本；其它数据用「导入 JSON」）。
页面支持拖入 `.json` 文件导入同构数据。

## 测试

```bash
npm test                 # node --test test/field.test.js：15 组数值/黄金向量/规模/校验测试
npm run e2e              # Playwright 端到端：38 项检查，重放全部验收点并捕获导出
```

`npm run e2e` 使用本机全局 Playwright（脚本内按 `/home/wendy/.nvm/.../playwright/index.mjs`
绝对路径导入，与同机其它任务一致），会自建 `127.0.0.1:8761` 静态服务器，
截图与下载产物落在 `/tmp/pose-proof-shots/`。

## 目录

| 文件 | 职责 |
| --- | --- |
| `index.html` | 校样台界面：双控制杆 + 四滑杆、半径、3D 视口、顶点核对、标定表/稀疏位移编辑、导出 |
| `src/field.js` | 核函数 `K=max(0,1-D/R²)²`、核矩阵/权重、秩揭示 LU 多右端联立、标定残差、相关样本提取、BigInt Bareiss 约分分数、OBJ/分数 JSON 导出、输入校验 |
| `src/view3d.js` | 零依赖 Canvas 2D 三维视口：透视投影、画家排序、双面 Lambert、位移热力、基础网格虚线叠影、标定箭头、坐标轴 gizmo、轨道/平移/缩放/捏合、顶点拾取 |
| `src/app.js` | 状态机与 DOM 接线：导入/重载、编辑→rAF 合并重算、奇异冻结与恢复、分数核对面板、下载、`window.__poseProof` 质检钩子 |
| `src/styles.css` | 全部样式与响应式布局 |
| `src/sample-fallback.js` | `samples/pose-correctives.json` 的内置回退副本（测试校验二者 deepEqual） |
| `test/field.test.js` | 数值测试，含验收点全部黄金分数 |
| `test/acceptance.e2e.mjs` | Playwright 验收回放（真实 UI + 下载 + 移动端） |
| `test/fixtures/acceptance.json` | 验收黄金向量双样本夹具 |
| `test/server.mjs` | 独立静态服务器（`npm run serve`） |

## 数学约定（与 `samples/pose-correctives.json` 的 format 一致）

- 四个控制量为 `[-32,32]` 整数；共用整数半径 `R ∈ [1,64]`；`D = Σₖ₌₀³ (aₖ−bₖ)²`。
- `K(a,b) = max(0, 1 − D/R²)²`；`D ≥ R²`（含边界 `D == R²`）时严格为 0，核有限范围。
- 对每个顶点 `v` 的每个分量 `q`，以全部 `n ≤ 48` 个姿势建 `K·c_q = d_q`，
  `d_{i,q}` 取姿势 `i` 对该顶点分量的整数位移；未列出即 **0**。K 对所有分量共用，
  一次部分主元消元后对 `3V ≤ 12288` 个右端列回代。
- 当前位移 `Δ_q = Σⱼ c_{j,q}·K(cur, pⱼ)`；当前坐标 = 基础整数坐标 + Δ。
- 秩亏（主元 `< 1e-11`）时停止求解，用消元上三角提取一组依赖支撑，
  映射回姿势编号给出「相关样本」与近似零向量系数；界面保留 `lastGood`
  （最近一次有效文档快照 + 当前姿态 + 浮点网格），视口不重绘、导出改用该快照。
- 分数导出走对偶精确解：整数缩放矩阵 `Aᵢⱼ = (R²−Dᵢⱼ)²`（`D<R²`，否则 0），
  Bareiss 精确消元求 `K·w = kcur`（公共因子 `R⁴` 抵消），
  坐标分数 = 基础整数 + Σᵢ dᵢ·wᵢ，BigInt  gcd 约分、分母恒正。

## 验收黄金向量（已固化为测试与 e2e）

双样本夹具 `test/fixtures/acceptance.json`：`R=4`，姿势 `#11=[0,0,0,0]` 只给顶点 0
的 x 位移 `1`，姿势 `#19=[2,0,0,0]` 只给顶点 1 的 x 位移 `1`。

- 中点 `(1,0,0,0)`：两顶点 x 位移均为 `9/16`。
- `(6,0,0,0)`：到最近样本距离恰为 `4=R`，所有位移为 0（基础网格）。
- `(-1,0,0,0)`：顶点 0 x 位移 = `3159/2800`（顶点 1 x 绝对坐标 = `4359/2800`）。
- 把 `#19` 控制量改成 `[0,0,0,0]`（与 `#11` 相同、位移相异）：报告 `#11/#19`
  方程相关，预览与下载维持上次有效坐标；恢复 `[2,0,0,0]` 后继续编辑。
- `(-1,0,0,0)` 处半径 `4→2→4`：顶点 0 x 位移依次 `3159/2800 → 9/16 → 3159/2800`，
  两次 R=4 的导出文件逐字相同。

随仓库原始样例（`R=5`、`#11=[0,0,0,0]` 动顶点 1 的 z、`#19=[2,3,0,0]` 动顶点 3）
在初始控制量 `[1,1,0,0]` 下，顶点 1 的 z 位移精确分数为 `273025/369889`，
页面分数面板与导出同源，可用于人工核对。

## 质检 / 自动化钩子

页面暴露 `window.__poseProof`：

```js
__poseProof.loadJSONText(jsonText, name)   // 导入同构 JSON
__poseProof.setCurrent([c0,c1,c2,c3])      // 改当前控制量
__poseProof.setRadius(4)                   // 改半径
__poseProof.setPoseControls(1, [2,0,0,0])   // 改标定姿势控制量
__poseProof.setPoseDelta(1, [[1,1,0,0]])   // 整体替换某姿势稀疏位移
__poseProof.getVertex(0)                   // {base, coordFrac, dispFrac, numeric, frozen}
__poseProof.getExportText('obj'|'json')   // 最新有效（奇异时为上次有效）导出文本
__poseProof.getStatus()                    // {solveOk, singular, correlated, maxResidual, frozen, ...}
```

关键 DOM 锚点：`#radiusNum/#radiusRange`、`#curNum0..3/#curRange0..3`、
`#poseTbody tr[data-i] .pose-ctrl-input[data-i][data-k]`、
`#deltaList .delta-row[data-di] .d-v/.d-x/.d-y/.d-z`、
`#vDispFrac`、`#alertBar`、`#correlatedList`、`#recoverBtn`、
`#exportObjBtn/#exportObjTop/#exportJsonBtn/#exportJsonTop`、`#vertexSelect`。
