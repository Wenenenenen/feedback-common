# 双声道掉点耦合修复台（dropout-covariance-repair）

磁带转录时只有一耳掉点、另一耳仍有线索；两段坏区即使隔几个好采样，只要落在
同一阶预测窗内就会通过共享残差互相影响。本页面按案例包 `guide.txt` 给出的
**两耳耦合预测误差 + 缺失码正则**，把并集掩膜内的全部缺失码作为联合变量，
求该二次问题的**唯一最小值**（λ>0，法方程严格正定），不调用任何现成音频
修复接口——求解器是自写的带状 Cholesky。

纯前端、无构建步骤、无第三方运行时依赖；数值核心同时可在 Node 下直接调用。

## 运行

```bash
# 仓库根目录起任意静态服务器
python3 -m http.server 8123
# 打开 http://127.0.0.1:8123/
```

也可以直接双击 `index.html`（`file://`）：页面与求解都能工作，求解会自动从
Web Worker 回退到主线程；只是浏览器禁止 `file://` 下 `fetch` 本地样例，
此时点「导入案例 ZIP」选择 `samples/dropout-repair-cases.zip` 即可。

「载入内置样例」会读取仓库内解压好的 `samples/dropout.wav` 与
`samples/fit.json`（与 `samples/dropout-repair-cases.zip` 内容一致）。

## 支持范围（硬约束，导入时按字段定位报错）

- WAV：48 kHz、双声道、PCM16、总时长 ≤ 60 s（≤ 2 880 000 帧）。
- 模型阶数 p ≤ 12；每个 A[k] 是 2×2 有限矩阵且 |元素| ≤ 4；
  `w = [w0,w1]` 为 1..8 的整数；`λ ∈ [0.001, 4]`。
- 并集掩膜内缺失标量码合计 ≤ 100 000（两耳合计）。
- 坏区记录为半开区间 `[声道, 起帧, 结束帧)`，帧从 0 起、结束帧不含；
  同声道多条记录取并集，重叠/相邻自动合并。

## 页面工作流

1. **载入**：「载入内置样例」或导入案例 ZIP（根目录含 `dropout.wav`、
   `fit.json`、`guide.txt`，支持 Store/Deflate）；也可分别导入 WAV 与
   模型/工程 JSON，或直接拖放文件到窗口。
2. **标记/擦除坏区**：选择「＋ 标记坏区」或「－ 擦除坏区」工具，在对应
   声道泳道上拖拽出半开区间（单击产生 1 帧区间）；侧栏每个声道列出区间，
   可直接改起止帧、删除单段、点击行选中。`Ctrl+Z / Ctrl+Y`（或
   `Ctrl+Shift+Z`）撤销/重做，`Delete` 删除选中区间，`Space` 播放/停止。
3. **模型**：A[1..p] 矩阵单元格、`w0/w1`、`λ` 可编辑，「应用参数并重新
   求解」前逐字段校验，非法值给出 `a[k][r][c]`、`w[c]`、`lambda` 路径。
4. **求解**：掩膜或参数变更后防抖自动求解（也可点「求解修复」）。满规模
   求解在 Web Worker 中进行并回传 `Float64Array`；状态条显示进度、耗时、
   法方程残差。
5. **对比与读数**：波形叠加三种模式（叠加对比 / 仅原音 / 仅修复）；灰色
   为原 PCM 包络，琥珀色只在并集掩膜内画修复目标；青色/紫色色带标出
   两耳坏区。顶部总览条可导航，滚轮以光标为中心缩放、`Shift+滚轮` 或
   选择工具拖空白平移，滑杆/按钮缩放、「适应全曲」复位。鼠标悬停逐帧
   显示两耳原码、未量化目标值与量化值；下方表格分页列出当前选中区间
   （或全部）缺失位置。
6. **区间试听**：点击色带或区间行选中后，「▶ 试听选中区间」按当前试听源
   （原音/修复后）播放；勾选「循环区间」可反复听短坏区；双击色带直接
   试听。主「▶ 播放」播放全曲，播放头与时间读数跟随。
7. **导出**：
   - `导出 WAV`：与输入同采样率/声道/位深/帧数；**已知码逐样本原样保留**
     （直接复制原始 Int16），缺失值取未量化解，按**中点远离零**四舍五入
     后夹到 `[-32768, 32767]`。
   - `导出未量化 JSON`：含源信息、模型、并集掩膜、目标函数分项与
     `missing[]`（每点 `channel/ch`、`frame`、`timeSeconds`、`before`、
     `target/unquantized`、`quantized`）。
   - `保存工程 JSON`：把当前 WAV 以 base64 内嵌，连同模型与两耳区间一起
     下载；「载入工程 JSON」可完整恢复。
8. **坏文件与工程保留**：JSON/WAV/ZIP 任何字段或格式非法时，顶部红色
   横幅列出精确路径（如 `holes[0][2]`、`a[0][0][0]`、`w[1]`、
   `lambda`、`fmt.channels`、`fmt.sampleRate`、`data.frames`）；所有校验
   与解码都在状态提交之前完成，因此导入失败不会清空当前工程、结果与
   撤销栈。

## 数学形式（与 guide.txt 完全一致）

记 `x[n] ∈ R²` 为第 n 帧两耳的 PCM 原始码值（实数）；录音域外
`x[m]=0`。设 JSON 中 `a` 的第 k 个矩阵为滞后 k 的耦合矩阵 `A[k]`
（k=1..p），则对 `n = 0 … N+p−1`（开头负索引与 `n ≥ N` 的尾部行都
按补零参与）：

```
r[n] = x[n] − Σ_{k=1..p} A[k] x[n−k]
J(u) = Σ_n Σ_{c=0,1} w[c] · r[n,c]²  +  λ · Σ_{missing i} u_i²
```

域内未标损坏的码值固定；只有并集掩膜内的标量码是变量 u。把已知值并入
右端项 `d = B·k₀`，残差算子为 C，则法方程为

```
H u = b,  H = Cᵀ W C + λI,  b = −Cᵀ W d
```

按帧主序交错排列变量时，两个变量只要帧距 ≤ p 就会在同一残差行出现，
故 H 是下半带宽 `2p+1` 的带状正定矩阵。`js/solver.js` 直接逐残差行累加
带外积与右端项（尾部行、边界补零、跨声道耦合都在同一遍扫描里），
随后做**带状 Cholesky 分解 + 两轮迭代精炼**（用原始 H 校正），再回代。
目标值分项由 `J* = dᵀWd − bᵀu` 等代数恒等式给出，并在测试中与直接
重算残差对拍。

> 关键：被好采样隔开但帧距 ≤ p 的缺口共享残差行，因此系统是**全局**
> 组装、一次求解，而不是逐洞独立插值。

## 文件

```
index.html            页面结构（所有控件带 data-testid）
styles.css            深色工作站主题 / 响应式
js/wav.js             WAV(PCM16) 解码、编码、半远离零量化、base64（UMD）
js/solver.js          字段校验、并集掩膜、带状 QP 组装/Cholesky/精炼、
                      导出载荷（UMD，浏览器/Node/Worker 通用）
js/zip.js             无依赖 ZIP 读取（Store + DecompressStream deflate-raw，
                      中央目录解析 + 路径穿越防护）
js/waveview.js        Canvas 双声道波形/掩膜/总览/缩放平移/拖拽交互
js/solve-worker.js    Worker 包装（importScripts solver.js，回传 Float64）
js/app.js             状态、历史撤销、求解调度、音频试听、面板表格、导入导出
js/solve-cli.js       命令行求解入口
tools/reference_oracle.py  独立 Python/numpy 稠密参考实现（逐行字面构造 + LU）
test/run-tests.mjs    Node 测试（无依赖）：oracle 对拍、随机稠密对拍、
                      校验路径、WAV/ZIP、CLI、满规模 8 秒预算
test/e2e.mjs          Playwright 浏览器验收（自带静态服务器，36 项断言）
test/fixtures/expected-sample.json  Python oracle 对样例的期望解
samples/               案例 ZIP 及解压出的 dropout.wav / fit.json
```

## 命令行求解

```bash
node js/solve-cli.js samples/dropout.wav samples/fit.json \
    /tmp/result.json /tmp/repaired.wav
```

输出与页面「导出未量化 JSON」同构的结果，并可同时写出修复 WAV；
stdout 打印规模、分阶段耗时与法方程残差。

## 测试与验证

```bash
npm test            # node test/run-tests.mjs（15 组，含满规模性能）
npm run test:e2e    # 真实 Chromium 端到端（需全局 Playwright；缺失时自动跳过）
```

独立 oracle（需要 numpy）：

```bash
python3 -I tools/reference_oracle.py \
    samples/dropout.wav samples/fit.json work/verify/expected.json
```

已测得：

- 样例（N=24 000 帧、p=2、M=150）JS 解与 Python/numpy 稠密 LU 参考的
  最大逐点误差 **≈ 3.9e-11**（要求 ≤ 1e-4）；法方程残差 ~5e-12。
- 导出 WAV 的量化结果与参考实现逐样本一致；全部已知码与原 WAV 逐样本
  相同（E2E 下载后独立解码核对）。
- 6 个随机/边界用例（嵌套洞、相隔 3 帧共享残差、头尾边界与尾部行、
  p=12、长连续双声道洞、大量碎洞）带状解与独立稠密高斯消元最大误差
  ≤ 1e-7，目标函数与直接重算一致。
- 满规模 `N=2 880 000`（60 s）、p=12、`M=100 000`、w=[8,8]、λ=0.001：
  本机 Node 求解约 **0.9 s**；`taskset -c 0,1` 绑定 2 核复测约
  **0.83–0.90 s**，远低于 8 s 预算（测试内断言 < 8000 ms）。
- Playwright E2E 36 项全过：样例自动载入 + Worker 求解、导出 JSON/WAV
  数值核对、拖拽标记/擦除的状态与 DOM、撤销/重做、坏 JSON 精确字段路径
  且原工程保留、区间循环试听、ZIP 导入、缩放/复位、零页面错误与控制台错误。
