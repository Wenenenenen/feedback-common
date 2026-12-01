# KFR1 关键帧压包工作台

游戏角色 2D 整数骨骼姿势的关键帧压缩网页：导入 `samples/pose-key-budget.json`
（最多 **1200 帧 × 48 骨**），旋转逐字节原样保留，只对**局部平移**做共享关键帧分段；
按包内 **KFR1 字节数全局最小**求最优分段，同大小按「段尾帧编号 → 模式编号」逐段字典序破平。
全部编解码与优化算法用原生 JavaScript 自研，**不使用任何动画压缩库**，数据不出本机。

## 运行

无需构建、无依赖：

```bash
# 方式一：任意静态服务器（推荐，自动加载 samples/pose-key-budget.json）
python3 -m http.server 8000
# 浏览器打开 http://127.0.0.1:8000/index.html

# 方式二：直接双击 index.html（file:// 下 fetch 样例失败时会自动回退到内置样例副本）
```

也可以直接把 `samples/pose-key-budget.json` 拖进页面，或用左侧「点击选择」导入。
满额数据可由 `tools/gen_full.py` 生成（1200×48，确定性随机）：

```bash
python3 -I tools/gen_full.py /tmp/full.json
```

## 功能

- **参数**：世界骨点横/纵误差整数限值 `tol`（默认取 JSON 的 `tolerance`）；锁帧编号
  （默认取 JSON 的 `locked`，可文本编辑、点时间轴「锁」泳道切换、锁定当前帧）。
  改参数后复用一次性构建的误差画像，满额数据重算约几十毫秒（Chromium 实测 63–190 ms，
  远低于 12 s 要求；首次导入含画像构建约 2.2 s）。
- **对比**：舞台画布叠加绘制原始姿势（蓝色虚线）与解码姿势（青色实线），红色虚线连接
  同名骨的原始/解码世界点，超限骨加红环；支持滚轮缩放、拖拽平移、双击/按钮复位。
  时间轴可拖动/点击 scrub，含分段带（紫=保持，橙=线性）、关键帧刻度、逐帧最大世界误差
  曲线与 `tol` 阈值线、锁帧菱形、播放头；支持播放（12/24/48 fps）与 ←/→/空格快捷键。
- **点骨查误差**：点击或悬停任意关节/骨段，右侧面板显示该骨当前帧原始/解码世界点、
  Δx/Δy、是否超限/锁帧精确，以及全片峰值与所在帧；下方单骨误差曲线可点击跳帧。
- **产物**：一键下载 `pose-key-budget.kfr1`（原始 KFR1 字节）；「重新打开压包」或把
  `.kfr1` 拖到页面任意位置即可严格解码并与当前 JSON 逐帧比对。
- **坏包**：魔数、截断、父编号范围、旋转/位移长度与范围、非规范 ULEB128、段长越界、
  非法模式、尾字节等全部严格检查；失败时横幅给出**字节偏移（0 基）与第 N 字节**、
  原因和附近字节，且**不替换当前预览**（旧方案与画布保留）。

## KFR1 格式（与样例 `说明` 字段一致）

```
ASCII "KFR1" | u16LE 帧数 N | u8 骨数 B | i8[B] 父编号（根 -1，父<子）
| u8[N*B] 逐帧逐骨局部逆时针四分之一转数（帧主序，原样写入）
| 首帧逐骨 x,y：zigzag(v)= v>=0 ? 2v : -2v-1，再写规范（最短）无符号 LEB128
| 连续段记录...
```

段记录：`u8 模式`（`0`=保持，`1`=线性）+ `ULEB128 段长 L=b-a`（≤36）+
逐骨 `段尾原始平移 − 段首原始平移` 的 x/y（同样 zigzag+ULEB128）。
到最后一帧即结束，不许尾字节。

语义要点（实现与独立参考实现一致）：

- 世界骨点 `p[b] = p[parent] + R(父骨世界旋转)·t[b]`；世界旋转为沿链四分之一转之和（模 4）。
- 段 `[a,b)` 覆盖帧 `a..b-1`：保持=解码为原始 `a` 平移；线性对最终局部坐标做
  `round_half_away((t_a·L + (t_b−t_a)·j)/L)`（半数远离零，全整数运算）；
  尾端点 `b` 取原始值，即下一额头/末帧关键帧，首尾必留。
- 锁帧只要求该帧**世界骨点两轴完全相等**；旋转原样保留且 FK 可逆，等价于该帧全部骨
  局部平移精确——锁帧不必是段尾（样例锁帧 3 位于唯一段 `[0,7)` 内部仍零误差）。
- 优化：每条候选段字节代价 = `1(模式)+1(段长,L≤36)+Σ骨[uleb(zz(Δx))+uleb(zz(Δy))]`；
  前向/后缀 DP 求最小总字节，再按 `(段尾帧 b 升序, 模式号 0→1)` 贪心重建字典序最小
  破平序列。模式不影响字节数，故同分段下优先保持（`mode=0`）。

## 文件

| 文件 | 说明 |
|---|---|
| `index.html` | 页面结构（根目录，任意静态服务器根目录即仓库根） |
| `styles.css` | 深色工程主题与响应式布局（色板经 dataviz 校验） |
| `kfr-engine.js` | 自研 KFR1 编解码、层级 FK/误差、画像缓存、最优 DP；浏览器 `window.KFREngine` 与 Node `require` 双用 |
| `app.js` | UI 状态、三张 Canvas 渲染与交互、播放、下载/重开、坏包定位、`window.PoseApp` 自动化 API |
| `sample-embedded.js` | 样例 JSON 的内置回退副本（自动生成） |
| `tools/kfr_ref.py` | 独立 Python 参考实现：严格解码 + 约束校验 + 独立最优 DP/破平比对（CLI `verify`/`optimize`） |
| `tools/gen_cases.py` / `run_js_cases.js` | 72 组边界/随机用例生成与 JS 求解 |
| `tools/gen_full.py` / `bench.js` / `bench_profile.js` | 1200×48 满额数据与性能基准 |
| `tools/e2e.mjs` | Playwright 端到端（29+ 项断言，含坏包、真实点击、12 s 性能、截图） |

## 自测

```bash
# 1) 引擎对样例
node -e "const K=require('./kfr-engine.js'),fs=require('fs');const o=JSON.parse(fs.readFileSync('samples/pose-key-budget.json'));const d=K.parsePoseInput(o);console.log(K.solvePlan(d,o.tolerance,o.locked).size)"
# => 48

# 2) 72 组随机/边界用例：JS 产出 -> Python 独立 oracle 校验最优性与破平
python3 -I tools/gen_cases.py /tmp/kfrtest/cases
node tools/run_js_cases.js /tmp/kfrtest/cases
python3 -I - <<'PY'
import sys, os; sys.path.insert(0, 'tools'); import kfr_ref as K
d='/tmp/kfrtest/cases'; ids=open(d+'/cases.txt').read().split(); f=0
for cid in ids:
    r=K.verify_file(f'{d}/case_{cid}.json', f'{d}/case_{cid}.kfr1')
    if not r['ok']: f+=1; print(cid, r['errors'][:3])
print(f'{len(ids)-f}/{len(ids)} PASS'); sys.exit(1 if f else 0)
PY

# 3) 满额性能（Node 直接调引擎）
python3 -I tools/gen_full.py /tmp/kfrtest/full.json
node tools/bench_profile.js /tmp/kfrtest/full.json /tmp/kfrtest/full.kfr1

# 4) 浏览器端到端（需要全局 playwright 与缓存 Chromium；脚本自带静态服务器）
node tools/e2e.mjs
```

最近一次验证结果：72/72 交叉用例 PASS；满额 1200×48 包经 Python 独立 DP 确认
字节最优且破平序列一致（默认参数 231843 B/1199 段；tol=100000 时 64435 B/35 段）；
Playwright 31 项端到端断言全部通过，浏览器控制台无错误。

## 自动化 API（供评测脚本驱动）

页面暴露 `window.PoseApp`：`loadJSONObject(obj,name)`、`loadJSONText(text)`、
`setTolerance(n)`、`setLocks(arr)`、`compress()`、`getBytes(): Uint8Array`、
`openKFRBytes(bytes,name)`、`download()`、`seek(f)`、`selectBone(b)`、
`toggleLock(f)`、`getState()`（含 `plan.size/keys`、`lastPackageError.offset`、
`previewIntact` 等）。
