# 潮池预演 · Aquarium idle-offline settlement

一个水族养成游戏的离线收益预演工具：按周期表、升级门槛、开关/相位设置，
精确跳时核算玩家离池后的累计收益，不按平均速度估算。

输入格式见 [`samples/aquarium-idle.json`](samples/aquarium-idle.json)。

## 规则（与样本 `rules` 字段一致）

- 拍号从 0 起；查询 `T` 只结算 `[0, T)`，即「拍首状态」不包含第 `T` 拍本身。
- 各池起始珠数、余量（进度）为 0，倍率为 1。
- 相位是相对全局拍的偏移，周期索引为 `(t + phase) mod len(period)`（非负）。
- 每拍先按**文件顺序**应用该拍的开关与相位设置。
- 暂停的池不积攒进度，但全局周期照走。
- 启用的池当拍把 `base[t] × 当前倍率` 加到进度上；每满一个 `unit` 产一颗珠，
  余量保留；**一拍可产多颗**。
- 产出后，累计珠数跨过的每个门槛都会升级；**新倍率下一拍才生效**。
  达到门槛即算跨过。
- 所有整数精确无损（Python `int` / JS `BigInt`），十进制字符串也接受。
- 反查（`firstTotal`）只在 `[0, horizon]` 内进行；达不到时明确标记。

## 为什么能跳时

朴素做法逐拍模拟，10¹² 拍不可能在时限内跑完。这里把每个池的时间轴切成
「配置恒定」的区段（启用、相位、倍率都不变）。区段内产出是周期性的：
整周期一次 O(1) 结算，剩余不足一个周期最多 `len(period)` 拍直接走完，
门槛跨越点可直接由整数除法求出。于是 10¹² 拍与 10 拍耗时相同。

## 文件

| 路径 | 作用 |
| --- | --- |
| `src/aquarium_engine.py` | Python 实现（权威参考实现）+ 导入/导出 |
| `src/aquarium_engine.js` | JS 实现（页面使用），BigInt 精确解析 |
| `src/cli.py` | 命令行批处理 |
| `web/template.html`, `web/ui.js` | 网页界面 |
| `web/index.html` | 构建产物（单文件，可直接打开） |
| `test/brute_force.py` | 逐拍暴力参考实现 |
| `test/fuzz.py` | 跳跃引擎 vs 暴力，随机差分测试 |
| `test/semantics.py` | 针对性语义用例 |
| `test/gen_js_cases.py` + `test/js_compare.mjs` | JS 与 Python 结果对齐 |

## 使用

命令行：

```bash
python3 -I src/cli.py samples/aquarium-idle.json out.json
```

网页：直接打开 `web/index.html`（或发布为 artifact）。修改池子、开关/相位、
查询后会自动重新核算；可导出「设置」（可再次导入复现）与「精确结果」
（所有整数为十进制字符串，含每条查询和每个升级的生效拍）。

重新构建网页：

```bash
python3 -I web/build.py
```

## 验证

```bash
python3 -I test/semantics.py        # 11 项语义用例
python3 -I test/fuzz.py 4000        # 随机差分（与逐拍暴力逐一比对）
python3 -I test/gen_js_cases.py 1000 /tmp/js_cases.json
node test/js_compare.mjs /tmp/js_cases.json   # JS 与 Python 对齐
```

在设计上限下（64 池 × 64 拍、1024 个门槛、2048 条设置、512 条查询、
horizon 10¹²）跳时核算约数十毫秒；即使在浏览器里连解析带渲染，
满额数据导入到出结果也远低于 8 秒。
