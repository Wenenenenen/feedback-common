# 马达挡位整定台

双马达共供电的手柄震动交付调校页。单文件成品：`haptic-duty-conformer.html`（直接双击打开，无构建依赖、无网络请求，仅字体走 Google Fonts，缺失时回退系统字体）。

## 规则

数据格式与 `samples/haptic-duty.json` 一致：

```json
{ "power": 4, "cool": [2,2], "heatCap": [12,12], "tailCap": [4,4],
  "ticks": [ { "target": [0,1], "weight": [1,2], "lock": [null,null] } ] }
```

- 每拍每侧挡位 0–3，与上一拍相差不超过 1（首拍与初始 0 挡比较）
- 左侧 + 右侧挡位之和不超过 `power`
- 温度：先减冷却且不低于 0，再加新挡位平方，不超过 `heatCap`
- 末拍两侧必须为 0 挡，且温度不超过 `tailCap`；不补拍
- 最多 1800 拍，每拍 20 ms

目标按字典序：① 全片加权绝对偏差 `Σ weight·|gear−target|` ② 两侧合计换挡次数 ③ 逐拍按（左, 右）挡位序最小。

## 求解方法

`src/solver.js` 自写精确动态规划，不依赖现成调度求解器：

1. 状态 `(gearL, gearR, tempL, tempR)`，枚举全部合法组合与转移。
2. 前向可达性逐拍推进，只施加逐拍约束（不施加尾条件）；一旦某拍为空即为**前缀断点**。
3. 从末拍倒推，原点取「两侧 0 挡且尾温在限内」，得到精确最优值；代价编码 `偏差×(2N+4) + 换挡`，逐拍取最小挡位码打破平局，得到字典序最小解。
4. 若前缀可行但根节点不可达，再做一次放宽尾温、仍要求末拍 0 挡的诊断 DP，报出最接近的末温与参考路径，即**仅尾条件无解**。

## 结构

| 文件 | 作用 |
| --- | --- |
| `haptic-duty-conformer.html` | 交付页（构建产物，含内联求解器） |
| `src/page.html` | 页面源码（样式、结构与前端逻辑，含 `/*__SOLVER__*/` 占位） |
| `src/solver.js` | 求解器（UMD，可 Node 直接 require） |
| `src/build.js` | 把求解器注入页面：`node src/build.js` |
| `tests/verify.js` | 5000 组随机小模型与独立暴力搜索逐项比对 |
| `tests/smoke.md` | 验收清单 |
| `samples/practice-600.json` | 页面内置练习片段（600 拍） |

## 开发

```bash
node tests/verify.js     # 求解器差分测试
node src/build.js        # 重新生成单文件页面
```
