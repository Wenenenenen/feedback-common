# Meshlet 分簇与法线锥背面剔除核对台

纯前端（无第三方运行时依赖、无 meshoptimizer 等现成分簇库）的 Meshlet 确定性分簇、
精确法线球冠/包围球/透视锥顶计算、snorm8 保守量化与**零误剔**核对工具。
支持最多 4 万面索引网格，4 万面全流程（分簇 + 几何 + 剔除核对 + MSHL 编码）实测约 0.4–0.6 s。

## 运行

```bash
# 任意静态服务器从项目根启动
python3 -m http.server 8000
# 浏览器打开 http://localhost:8000/index.html
```

也可直接用文件方式打开，但内置样例通过 `fetch` 加载，建议走静态服务器。

## 目录结构

```
index.html            页面骨架
css/style.css         深色主题样式
js/
  matvec.js           向量/4x4 行主序矩阵、视锥平面、谱半径
  crc32.js            IEEE CRC-32（覆盖 MSHL 全文）
  mesh.js             JSON 载入、严格校验（错误带位置）、退化面检测、压力网格生成
  cluster.js          确定性邻接前沿分簇（自实现，无外部库）
  geometry.js         精确最小包围球(Welzl)、最小法线球冠、透视锥顶、snorm8 保守量化
  culling.js          簇级保守背面/视锥剔除 + 逐三角形真值核对
  mshl.js             MSHL 二进制读写 + CRC 校验
  app-state.js        管线编排、参数严格校验、撤销/重做历史
  render.js           自研 Canvas 软件 3D 渲染（轨道观察相机/球/锥/视锥）
  ui.js               交互控制、文件 I/O、状态联动
tests/
  run-tests.js        单元+集成（包围球/球冠暴力对照、零误剔、MSHL 往返、错误输入、确定性、4 万面性能）
  random-sweep.js     随机实例/相机 480 组合零误剔扫描
  extreme-sweep.js    极端相机/强缩放/镜像 600 组合扫描
  browser-smoke.js    Playwright 端到端（交互、撤销重做、MSHL 往返、坏 CRC、性能）
```

## 核心算法与约定对应

### 1. 确定性邻接前沿分簇（`cluster.js`，对应 convention §2）
- 预建“顶点 → 关联三角形”邻接表；退化零面积面不参与。
- 种子 = 当前未访问三角形中**关联未访问邻居数最少**者，平局取最小编号。
- 前沿候选过滤会使唯一顶点数超 `maxVerts` 者；得分
  `score = shared/3 - coneWeight*(1-dot(n_tri, avg_norm))`，平局取最小编号；
  前沿耗尽或面数达 `maxPrims` 即封簇。
- 每个非退化三角形恰好属于一个簇；输出 `globalVertices` 与 `uint8` `localIndices`。

### 2. 精确几何（`geometry.js`，对应 convention §3）
- **最小包围球**：Welzl 1–4 点支撑球，含共面/共线退化回退。
- **最小法线球冠**：三层 Welzl 球面最小包围圆（固定种子洗牌 → 确定性），
  1/2/3 点边界构造；最终以轴对全部面法线的**真实最大夹角**复核，保证合法覆盖。
  最小半角 ≥ 90°（`pi/2 - 1e-6`）标记 `cullable=false`。
- **透视锥顶**：`t* = max_k dot(n_k, c-v0)/dot(n_k, axis)`，`A = c - t*·axis`。

### 3. snorm8 保守量化（对应 convention §4）
- 轴 `clamp(round(axis*127),-127,127)`；零向量或不可剔除 → `cutoff=127`。
- 解码轴 `a_dec` 后，**重新计算所有面法线到 `a_dec` 的真实最大夹角 θ_cons**
  （严格覆盖量化轴向误差），`cutoff = min(127, ceil(sin θ_cons ·127 + 1e-6))`，
  达到保留值 127 即判不可剔除；并用 `a_dec` 重算保守锥顶。

### 4. 实例与相机核对（`culling.js`，对应 convention §4）
- 逐实例在**世界空间**重建保守法线锥：解码轴经实例矩阵变换（`det<0` 镜像取负，
  匹配翻转后的正面绕序），对变换后的真实世界法线重算最大夹角与世界锥顶。
  这避免了非均匀缩放下固定球冠角不保守的问题。
- 透视用世界锥顶 + sin 阈值；正交用指向相机方向与 `-axis` 夹角。
- 视锥：世界包围球（半径按线性部分谱半径 `maxLinearStretch` 放大）对 6 平面保守测试。
- 真值：逐三角形世界空间叉积背面判定（天然计入镜像绕序）+ Sutherland–Hodgman 视锥裁剪。
- **误剔 = 簇被剔除但其中存在真实可见三角形；全部测试严格为 0。**

### 5. MSHL 二进制（`mshl.js`，对应 convention §5）
- 24 字节头 + 每条 48 字节定长记录（尾部 4 字节保留填充）+ 全局顶点 u32 +
  局部索引 u8 + 全文 CRC-32。
- 读取先验 CRC，再校验魔数/版本/参数范围/偏移紧凑/索引越界/面覆盖完整性，
  任何错误抛 `MSHLError` 并带字节偏移；导出再导入字节级一致。

## 错误处理（失败保留原状态）
- 退化零面积面：记录编号并跳过分簇，不产生 NaN。
- 越界/非整数索引、参数越界、奇异实例矩阵、相机退化：`MeshError` 带 JSON 位置。
- 坏 CRC/截断/魔数错误：`MSHLError` 带字节偏移。
- 所有错误经 UI toast 呈现，且不修改当前历史快照。

## 测试

```bash
node tests/run-tests.js
node tests/random-sweep.js
node tests/extreme-sweep.js
NODE_PATH=$(npm root -g) node tests/browser-smoke.js   # 需 Playwright 与运行中的静态服务器
```

测试环境结果：Node 三套全绿；随机/极端共 1080 组实例×相机零误剔；
浏览器端到端稳定通过；4 万面全流程约 0.4–0.6 s（预算 2.5 s）。
