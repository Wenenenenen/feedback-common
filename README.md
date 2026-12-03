# 相位一致性重建台

从 48 kHz 双声道**幅度谱**与**稀疏相位约束**（单耳锚 + 双耳相位差）迭代补回相位、重建可试听立体声的自包含网页。核心是带约束投影的 Griffin–Lim 迭代，全部数值在浏览器内用 `Float64` 完成，可用内置 FFT（无第三方数值库，仅打包时用到 fflate 解压 zip）。

## 运行

```bash
npm run build        # 生成 dist/index.html（单文件，可直接双击在浏览器打开）
```

打开 `dist/index.html`，导入 `samples/phase-consistency-cases.zip`（或解压后的 `.json`）即可。也可直接用静态服务器：

```bash
npx serve dist
```

## 算法（严格遵循样本包 guide.txt）

- 固定 48 kHz；窗长 `n ∈ {256,512,1024}`，帧步长 `H = n/4`；帧 `t` 起点 `s_t = tH + H − n`，起点 `< length` 的帧全部保留，域外补零。
- 窗 `w[i] = sqrt((1−cos(2πi/n))/2)`；正变换负指数、不缩放，逆变换除以 `n`；负频点按共轭补全，直流/奈奎斯特只取实相位。
- 每轮：
  1. **联合约束投影**（单耳锚与双耳相位差在同一轮、同一函数内一起处理，绝不串行）：
     - 非耦合点取 `z` 的单位相位；
     - 耦合点无锚时取 `ML·zL + MR·conj(D)·zR` 的单位相位为左相位，右相位 = 左相位 × `D`；
     - 单侧锚唯一决定两耳；双锚必须相合，否则在导入/求值前拒绝并定位到**帧与频点**；
     - 任何取单位相位时模 `< 1e-12` 取 `+1`；
     - 幅度为 0 时仍可规定单位相位，但系数本身严格为 0（不产生 NaN，也不改变约束）。
  2. 共轭补全 → 逆 DFT → 按窗加权重叠累加（时域回代）。
  3. 重新加窗正变换得到回分析谱，供下一轮；残差 = 回分析系数与本轮投影系数之差的半谱复数平方模总和。
  4. 逐样本除以窗平方和做重叠归一化，输出长度固定为 `length`。
- 从**全正实幅度**起步。每次改锚、相位差或轮数后都从这同一个初始谱重新求值，因此同设置结果逐位可复现。
- PCM16：样本 ×32768，中点远离零（half away from zero），饱和到 16 位。

## 并行与性能

- 投影在主线程完成（需要同时看到两耳）；两个 Web Worker 各负责一个声道，运行与单线程完全相同的逐帧「逆变换→重叠→立即重分析」循环。两耳相互独立，因此按声道分片与单线程**逐位一致**。
- 实测（`taskset -c 0,1`，2 核）：2400 帧、`n=1024`、16 轮约 **6.5–7.0 s**，满足 12 s 时限。无 Worker 环境自动回退到同数值的进程内路径。

## 导出

- **PCM16 WAV**：试听用，最后一轮重建。
- **未量化 Float64 WAV**（IEEE float，format tag 3）：保留全精度；与包内计算规则的绝对误差为 0（远小于 `2×10⁻⁶` 要求）。
- **残差 JSON**：每轮残差、最终残差、生效设置与冲突说明。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/fft.js` | 自研 radix-2 FFT（`Float64`，预计算旋转根） |
| `src/validate.js` | 结构校验、重复约束与双锚/相位差冲突（定位到帧/频点） |
| `src/projection.js` | 锚 + 双耳相位差的联合投影 |
| `src/transforms.js` | 共轭补全、逆变换、加权 OLA、重分析、归一化、PCM16 |
| `src/engine.js` | 单线程确定性引擎（数值基准） |
| `src/parallel-engine.js` | 按声道分片的 Worker 调度 + 进程内回退 |
| `src/worker.js` | Worker 端单声道逐帧循环 |
| `src/exporters.js` | PCM16 / Float64 WAV、残差 JSON |
| `src/app.js` | 页面状态、约束编辑、图表、试听、导出 |
| `build/` | HTML 模板与打包脚本 |
| `validation/reference.py` | Python 参考实现（oracle） |
| `validation/gen_cases.py` | 边界案例与 oracle 生成 |
| `tests/` | 对拍、分片一致性、Worker、打包与浏览器 E2E |

## 测试

需要先用 `python3 -I validation/gen_cases.py` 生成边界案例 oracle，并跑一次 Python 参考实现产出 `/tmp/ref-out.json`：

```bash
python3 -I validation/gen_cases.py
python3 -I validation/reference.py /tmp/pc-cases-extract/tones.json 8 /tmp/ref-out
npm test                 # 数值对拍 + 边界案例 + 分片一致性 + Worker + 打包
node tests/e2e.mjs       # 真实 Chromium 端到端（需 Playwright）
```

覆盖：与 Python oracle 的逐位对拍、零幅度/DC/奈奎斯特/单双侧锚/双锚冲突/重复约束等 12 个边界案例、分片与单线程逐位一致、真实 Worker 往返、2400 帧 12 s 时限、确定性重求值、三种导出回读。
