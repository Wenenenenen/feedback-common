# ABX 平衡审计

编码试听的 ABX 复核页：播放 A、B 与当次 X，按批预设的 A 数做等概率随机分配，算出计入后的实得分，
并把「命中总数 ≥ 实得分」的精确概率按约分分数给出。分布与概率完全用大整数精确计算，没有调用现成检验函数。

## 打开

- 直接用浏览器打开 `dist/abx-balance-auditor.html`（单文件，音频与示例记录都已内嵌，离线可用）。
- 左侧台账可直接改作答、取消计分；右侧听音台播 A、B、X，真值藏在 X 轨里。
- 「载入示例记录 / 打开 JSON… / 粘贴记录…」三种方式换成实际记录；记录格式见 `samples/abx-balance-cases.zip` 里的约定。

## 模型

- 每批在全部非 fixed 槽位里等概率指定恰好 `aCount − fixed 中为 A 的个数` 个槽位为 A；fixed 槽位始终等于记录真值；
  各批独立，分母是各批 `C(非 fixed 槽位, 非 fixed 的 A 名额)` 的乘积。
- 取消计分和未作答的槽位照样占分配名额，只是不进实际分。
- 实际分只数「计分、已作答、且猜中记录真值」的试次。
- 命中数分布用 `C(m₁,a)·C(m₂,b)·C(m₃,c)` 逐批归并后做大整数卷积；只列 0 到已计入且作答数，不可达写 `0/1`。
- 记录真值中某批 A 的数量与预设 `aCount` 不符时，标出该批并拒绝计算，不给概率。

## 开发

```
python3 tools/build.py          # src/page.html + src/core.mjs + src/app.js + 示例数据 → dist/
node tests/crosscheck.mjs       # 随机记录与暴力枚举对拍（500 组）
python3 tests/crosscheck.py     # 同一引擎的 CLI 与 itertools/fractions 独立实现对拍（120 组）
node tests/stress.mjs           # 1200 槽位极端情形与计时
node tools/functional.mjs       # 无头浏览器功能检查
node tools/preview.mjs          # 桌面/手机、亮/暗截图
node tests/cli.mjs trials.json  # 命令行对账，--csv 导出
```

`samples/abx-balance-cases.zip` 中的 A.wav / B.wav 与 trials.json 已复制到 `src/data/`，构建时内嵌。
