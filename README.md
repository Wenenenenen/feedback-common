# 半球可见域核对台

核对展品表面挡片对测点法线前半球的**方向并集遮挡**，自行解析积分可见立体角与
一阶向量积分，不调用任何现成环境遮蔽（AO）接口。多片在同一方向重叠时按并集计一次，
不会逐块相加导致表面过暗。

## 目录

- `web/index.html` — 单文件网页（内联全部算法与样式，无外部依赖），浏览器直接打开。
- `web/hemisphere.js` — 网页核心算法的 ES 模块版，与 Python 参考逐行对应。
- `web/cross_test.mjs` — JS 与 Python 参考的对等测试（硬阈值 2e-5）。
- `web/e2e_test.mjs` — Playwright 端到端测试（载入、计时、查询、无方向、导出、双主题）。
- `ref/hemisphere_ref.py` — 纯 Python 参考实现（三元组向量，便于与 JS 对照）。
- `ref/validate.py` — 解析特例（八分球、球冠）+ 独立蒙特卡洛交叉核对。
- `ref/perf_test.py` — 满额性能/精度脚手架。
- `samples/hemisphere-visibility.json` — 示例输入。

## 算法

1. **球面投影**：每个三角片相对测点投影为球面三角形；三方向共面（片所在平面过测点）
   为零立体角掠过，直接剔除。
2. **半球裁剪**：用测点法线的大圆弧把球面三角形裁到前半球（Sutherland–Hodgman 球面版，
   交点用弦线参数解）。
3. **并集遮挡**：前半球分解为 16 个以法线为极点的球面三角形扇，对每个遮挡片做半空间
   凸集减法，带廉价排斥跳过不相交碎片。遮挡取所有片覆盖方向的**并集**，天然不重复计数。
4. **自行积分**（对每个结果球面凸多边形）：
   - 可见立体角：Girard 角超 `Ω = Σ内角 − (k−2)π`；
   - 一阶向量积分：Stokes 闭合式 `∫ d̂ dΩ = ½ Σ θᵢ·normalize(vᵢ×vᵢ₊₁)`，`θᵢ` 为边心角。
   - 可见比例 = `Ω / 2π`；弯曲法线 = 积分向量的单位方向，其长度 < `1e-8` 时判**无方向**。
5. **射线查询**：Möller–Trumbore，t 严格为正、含边界、共面掠过不计；同距取编号最小片。

## 精度与性能

- JS 与 Python 参考在 128 片 / 64 点满额随机场景上逐分量最大误差约 `5e-11`，
  远优于 `2e-5` 要求（`web/cross_test.mjs`）。
- 满额载入到出结果浏览器实测约 **0.35–0.4 秒**（预算 10 秒）。
- 蒙特卡洛独立积分在 12 个随机场景上与解析结果一致（Ω 偏差 ≤ 0.004，受 MC 采样噪声限制）。

## 运行测试

```bash
# 1) 由 Python 参考生成对等/端到端夹具（/tmp 下三个 json）
PYTHONPATH=<numpy site-packages>:ref python3 -s ref/make_fixtures.py

# 2) JS 核心 vs Python 参考，硬阈值 2e-5
node web/cross_test.mjs

# 3) 参考实现：解析特例 + 独立蒙特卡洛交叉核对
PYTHONPATH=<numpy site-packages>:ref python3 -s ref/validate.py

# 4) 端到端（需本机 Playwright；全局安装时用其绝对路径）
node web/e2e_test.mjs
```

本机 numpy 在 user site（`python3 -c "import numpy,sys;print(sys.path)"` 可查），
隔离模式用 `-s` 并经 `PYTHONPATH` 显式给出，避免隐式路径注入。

## 输入 / 导出

输入 JSON 形如 `samples/hemisphere-visibility.json`，上限 128 个双面三角片、64 个测点，
测点须带非零法线。导出为每点一条记录：

```json
{ "probeId": "up", "visibleRatio": 0.82897, "vectorIntegral": [x, y, z], "bentNormal": [x, y, z] }
```

无方向时 `bentNormal` 为 `null`。
