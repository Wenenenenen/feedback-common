# 分区背光校片台（backlight-slew-proof）

调电视样片时，单帧贪心往往能压住漏光，却会在下一帧撞上供电限额或档位爬升（slew）限制。
本项目是一个纯静态网页工具：导入 `samples/backlight-slew.json` 风格的灰阶序列，
在 **四区档位 0–5、首帧从 0 起步、相邻帧每区至多差 1 档、每帧档位和不超过 power、手工锁档必须满足**
的约束下，求**全片**最优档位序列，并提供目标/模拟/误差三张预览、像素级贡献核查与 JSON 导出。

## 运行

无需构建、无外部依赖、数据不出本机：

```bash
# 方式一：静态服务器（推荐，可直接 fetch samples/ 样片）
python3 -I -m http.server 8000
# 浏览器打开 http://127.0.0.1:8000/index.html

# 方式二：直接双击 index.html（file:// 下自动使用与 samples 相同的内置样片，
#        “导入 JSON / 拖放 / 下载”均可用）
```

也可以用任意静态服务器（`npx serve .`、VS Code Live Server 等）。

## 使用流程

1. 打开页面即自动载入 `samples/backlight-slew.json`（经 HTTP 时 fetch 仓库文件；
   `file://` 时回退到 `index.html` 内联的同一份样片）并自动求解。
2. 「导入 JSON」或把 `.json` 拖进窗口导入新序列；格式校验失败会列出全部问题。
3. 在「当前帧约束」或底部「逐帧约束与求解表」中修改每帧 `power` 与四区锁档。
   - 修改立即作废旧解、禁用导出；160ms 防抖做可达性检查，冲突时横幅与徽章指出
     **首个不可达帧**并跳转到该帧。
4. 点击「求解全片最优」：进度条 + 耗时；不可达时不产生解、不导出。
5. 帧运输（按钮 / 滑块 / ←→ 键 / 空格播放）同步三张画面与图表游标。
6. 点击任意预览像素，右侧列出四区 `profile 系数 × 档位` 贡献、`B`、黑位下限 `⌈B/8⌉`、
   目标码 `y`、实际码 `c=clamp(y,⌈B/8⌉,B)`、码差与加权误差。
7. 「下载档位 JSON」`backlight-levels.json`、「下载逐帧误差 JSON」
   `backlight-frame-errors.json`（含每帧逐像素误差数组）。导出内容始终对应当前求解结果，
   参数改动后必须重新求解。

## 计算规则（与样片 guide 一致）

- 最多 8 个权重组 `profiles`，每组 4 个非负整数、和为 16；`profile_map`、`weights` 按行优先。
- 每像素背光量 `B = Σ_z profile[g][z] · L_z`。
- 最低显示码 `lo = ceil(B/8) = (B+7) >> 3`；实际码为区间 `[lo, B]` 内最接近目标码 `y` 的整数：
  `c = clamp(y, lo, B)`。
- 全片误差 `C = Σ_f Σ_p weights[p] · |c − y|`。

优化目标按字典序依次最小化：

1. 累计加权绝对码差 `C`；
2. 累计档位和 `S = Σ_f Σ_z L[f][z]`；
3. 逐帧逐区扁平档位序列 `(L₀₀..L₀₃, L₁₀..)` 的字典序。

## 求解器与最优性

`js/solver.js` 是无 DOM 依赖的精确动态规划（Node 与浏览器共用）：

- 状态空间 `6⁴ = 1296` 个档位向量；slew 关系预计算为每状态的前驱表，全片每帧仅 65 536 条有向边。
- 像素代价按「权重组 × 目标码直方图」聚合为 `F_g(B)`（`B=0..80`，前缀和 O(81)），
  单帧状态代价 `C_f(s)=Σ_g F_g(B_g(s))`，与像素数无关；逐像素模拟仅用于预览/导出/复核。
- DP 每层保留每状态字典序最优的 `(C, S)` 与路径字典序秩（秩按 `(前驱秩, 状态编码)` 排序，
  状态编码本身即四区字典序），回溯得到全局三元组最优解。
- 可达性另用 BigInt 位集传播，供编辑约束后的即时冲突提示。
- 规模上限：≤8 组、≤900 帧、累计 ≤200 万像素；最坏 900 帧全状态允许在单核上约 0.6–0.9 s
  （阈值 12 s，见 `test/stress.js` 与 E2E 浏览器内计时）。

## 测试

```bash
node test/verify.js     # 样片对拍 + 60 个随机小模型与 Python 全枚举预言机逐例比对 + 性能
node test/stress.js     # 900 帧 / 180 万像素帧 / 冲突提前终止压测（可 taskset -c 0 绑单核）
NODE_PATH=$(npm root -g) node test/e2e.js   # Playwright + Chromium 全流程（自动起随机端口静态服务）
python3 -I tools/oracle_bruteforce.py <model.json>  # 独立暴力预言机
```

最近一次验证：`test/verify.js` 366/366 通过（含与 `tools/oracle_bruteforce.py` 的
最优三元组与字典序序列完全一致）；`test/e2e.js` 全部通过（导入、自动求解、点像素、
改锁冲突→首个不可达帧、解除→重解、两份 JSON 下载内容校验、文件导入、明暗主题、
390px 无横向溢出、Chromium 内 900 帧 886 ms、无控制台错误）。

## 目录

```
index.html            页面结构
css/app.css           主题 token 与全部样式（明/暗 + 响应式）
js/solver.js          精确 DP 求解器 / 规范化 / 可达性 / 逐像素模拟（UMD，可 require）
js/app.js             状态、导入编辑、调度、Canvas 预览与图表、表格、导出
samples/backlight-slew.json  任务样片（3×2、3 帧，最优解 C=0）
tools/oracle_bruteforce.py   独立暴力对拍预言机
test/verify.js        对拍 + 约束用例 + 性能
test/stress.js        性能压测
test/e2e.js           Playwright 端到端
```

样片最优轨迹为 `[1,0,0,0] → [2,1,0,0] → [1,2,0,0]`，三帧加权误差均为 0，累计档位和 7。
