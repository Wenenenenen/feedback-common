# 陷印校样台 · ink-trap-proofer

多色版包装印刷的自动陷印与错位漏白校样网页。引擎全部自实现（`src/engine.js`），未使用任何现成印前分色库。

## 输入格式

见 `samples/ink-trap-cases.zip` 内 `spec.md`。要点：

- `width` / `height` ≤ 512 × 512；`inks` 2–8 版（`rgb`、`nd`、`opaque`）。
- `params`：`trap_width`(1–6)、`paper_threshold`、`color_diff_threshold`、`step_ratio`、`centerline_threshold`、`trap_tint`、`tac_limit`、`misreg_radius`(0–3)、`gap_threshold`。
- `plates`：每版整数数组或 `{"encoding":"base64_u8","data":"…"}`。

## 算法实现要点

1. **连通区**：颜色元组逐像素相同即 4 邻连通，光栅序编号。
2. **方向判决**（`runTrap`）：纸白抑制 → 颜色差抑制 → 不透明专色单向 → 中性密度比步进 / 中心线双扩（同 ND 取区域号大者为高侧）。
3. **门控扩张**：对源区与目标区 4 邻接的边界像素，遍历整数欧氏盘，只写入 `region_id(q) == dst` 的像素；细线、别色、纸白一律不穿透。候选墨量 `floor(src_c × trap_tint + 0.5)`，按目标像素逐通道取各邻区提案最大值。
4. **TAC 保底**：`orig` 永不削减；原墨已达上限时不新增；仅按剩余预算等比缩减新增增量，余数按小数部分从大到小、同值取小通道号分配。输出分离 `out_plates` 与 `trap_delta_plates`。
5. **最坏漏白扫描**（`scanWorstGaps`）：安全内区 `R ≤ x ≤ W-1-R`、`R ≤ y ≤ H-1-R` 内原图非纸白像素；每版独立在 `[-R,R]²` 找使 `out_c(x-dx, y-dy)` 最小的偏移（同值先小 `dx`、再小 `dy`），总墨低于 `gap_threshold` 记漏白，记录坐标、最坏总墨与各版偏移向量。实现用可分离最小值滤波，逐版横纵两遍，复杂度 O(C·N·R)。
6. **手工偏移**：`(x,y)` 采样 `out_c(x-dx_c, y-dy_c)`，越界取 0；安全内区按 `max(R, 各版最大偏移绝对值)` 内缩，另做一次漏白检查。

## 网页

- 三档视图：**合成 / 分版 / 陷印增量 / 漏白热图**；分版可逐版切换，陷印增量单独可视化。
- 中央看版台：滚轮缩放、拖动平移、单击锁定像素；放大镜与像素读数联动；安全内区虚线框。
- 右侧：连通区 / 陷印像素 / 漏白像素 / TAC 缩减读数；最坏漏白表（含各版偏移向量），「定位」跳转并套用偏移；方向判决分布与逐对明细。
- 左侧：内置 6 个校样案例、拖入 JSON、9 个参数滑杆、手工逐版 ±3 px 偏移（按钮 / 拖动 / 滚轮）。
- 导出：陷印 & 漏白审计 JSON（`out_plates`、`trap_delta_plates` base64、`worst_gaps` 及各版偏移）与判决明细 JSON，可一键复制。
- 明暗主题、400 px 手机宽度自适应、键盘方向键切换漏白点。

## 运行

```bash
npm run build   # 生成 dist/index.html（独立打开）与 dist/page.html（Artifact 片段）
npm run serve   # http://127.0.0.1:8123/
npm test        # 回归测试（摘要与独立参考实现比对 + 性能预算）
node tools/parity.mjs  # 全量逐像素对拍（JS vs Python）
```

`tools/ref_engine.py` 是仅用标准库的独立参考实现，`npm test` 中的金标摘要由它逐像素比对得出；`node tools/parity.mjs` 可对全部 fixtures 做逐像素全量对拍。

## 性能

Node v22 下 512×512、8 色、`trap_width=6`、`misreg_radius=3` 的随机噪声最坏案例：陷印约 0.8 s、扫描约 0.3 s，总计约 1.1 s，在 3 s 预算内（浏览器实测约 1.15 s 就绪）。
