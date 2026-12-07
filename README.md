# 净画幅 · 角标落位校片台（anamorphic-safe-insert）

老节目宽像素母版转过 90° 后的**净画幅裁切**与**角标回写落位**校片网页。
纯前端实现、零运行时第三方依赖；几何全程使用 BigInt 精确分数，
解决「监看框没越界、回写角标却切到半个色度格」的问题。

## 运行

```bash
# 推荐：http 来源（页面会自动 fetch 并解包 samples/clean-window-cases.zip）
python3 -m http.server 8123
# 浏览器打开 http://127.0.0.1:8123/
```

也可以直接双击 `index.html`（`file://`）：此时自动改用 `js/sample-data.js`
内嵌的同份样例（`delivery.json` + `master.ppm` 的 base64），功能完全一致。
页面还支持把任意 `.zip` 案例包（含 `delivery.json` 与 `*.ppm`）拖入或用按钮导入，
以及单独导入配置 JSON / PPM 母版。

## 样例与核对结果

`samples/clean-window-cases.zip`（已解压一份到 `samples/clean-window/`）：

- 母版 `master.ppm`：8 位 P6，96×64，偶数宽高；
- 配置：净画幅 `clean=[3/2, 2, 187/2, 62]`（源像素边坐标，92×60，左右各带 0.5 分数边），
  `sar="4/3"`，`rotation=90`（顺时针），监看框 `monitor=[128,112]`，`fit="contain"`；
- 两个角标 `#1=[40,15,72,33]`、`#2=[62,71,91,103]`（监看 M 坐标）。

管线关键分数（contain）：SAR 后 A 空间 `368/3 × 60`；旋转归零 P 空间 `60 × 368/3`；
倍率 `k=21/23`；居中偏移 `ox=842/23, oy=0`；实际显示内容 D=`[842/23, 0, 2102/23, 112]`
（监看中是居中竖条，两侧留黑）。

导出（源坐标、左闭右开、四边向内收至偶数）：

| 角标 | contain 导出 | cover 导出 |
|---|---|---|
| #1 | `[14, 24, 28, 58]` | `[34, 30, 38, 42]` |
| #2 | `[60, 4, 86, 34]` | `[54, 20, 64, 32]` |

## 几何规则（与 `samples/约定.txt` 一一对应）

坐标均为**像素边坐标**：左上原点，x 向右、y 向下，矩形四边依次 `[左, 上, 右, 下]`，
输出矩形总是**左闭右开**。配置分数接受整数或 `p/q` 字符串（分母为正），
UI 数字输入与拖拽产生的小数按精确十进制分数处理。

1. **裁净画幅**：`clean=[L,T,R,B]` 是源母版内的分数矩形；以其左上 `(L,T)` 为局部原点，
   局部源坐标 `(u,v)=(x−L, y−T)`，净画幅尺寸 `Wc=R−L, Hc=B−T`。
2. **像素宽高比**：源横轴乘 SAR —— A 空间 `(a,b)=(sar·u, v)`，尺寸 `Wa=Wc·sar, Ha=Hc`。
3. **顺时针直角旋转 + 外接框左上归零**：
   - 0°：`(p,q)=(a,b)`，P 尺寸 `Wa×Ha`；
   - 90°：`(p,q)=(Ha−b, a)`，P 尺寸 `Ha×Wa`；
   - 180°：`(p,q)=(Wa−a, Ha−b)`，P 尺寸 `Wa×Ha`；
   - 270°：`(p,q)=(b, Wa−a)`，P 尺寸 `Ha×Wa`。
4. **监看落位**：监看框 M=`[0,0,Mw,Mh]`。
   `contain` 取 `k=min(Mw/Wp, Mh/Hp)`，`cover` 取 `k=max(...)`；
   缩放后尺寸 `sw=Wp·k, sh=Hp·k`，两轴居中偏移
   `ox=(Mw−sw)/2, oy=(Mh−sh)/2`（cover 时偏移可为负，超出部分居中裁切）。
   `k/ox/oy` 全程 Rat 分数，只有送 Canvas 矩阵时才转 Number。
5. **求交**：实际显示内容 `D = 落位后的净画幅 ∩ 监看框`；
   每个监看角标框 B 先与 D 求交得 I（无正面积即空框）。
6. **回算源图**：I 的四角经「落位逆变换 → 旋转逆变换 → SAR 逆变换 → 净画幅原点平移」
   映射回源母版，得到分数源矩形 `S=[Xl,Yt,Xr,Yb]`。矩形按四角映射后取外接，
   90°/270° 轴交换也不会错位。
7. **偶数内收（安全插入色度格）**：
   - 左边/上边向内（+方向）收至 `≥ 边值` 的最小偶数：`evenCeil`；
   - 右边/下边向内（−方向）收至 `≤ 边值` 的最大偶数：`evenFloor`；
   - 收完若 `L'≥R'` 或 `T'≥B'`（剩不出面积），该角标标记**空框**，导出 `null`。

导出 JSON 按角标编号保存：`{ "1": [14,24,28,58], "2": null }`
（非空为源半开偶整数矩形，空框为 `null`）。页面可下载 `marks-source-rects.json`、
复制或在模态框预览完整 JSON。

## 页面交互

- **双预览联动**：
  - 左「源母版」：绘制完整 PPM、2px 色度格开关、青色分数净画幅、
    每个角标的琥珀虚线「回算原始分数边」与按编号着色的「偶数内收导出框」；
  - 右「监看框」：按完整链路 warp 净画幅画面（只显示净画幅内容，不含母版余量），
    绘制监看边界、角标框 B、与 D 的交区 I、空框（红=无交区 / 琥珀=内收塌缩）。
- **拖动/输入监看角标框**：画布上拖框体移动、选中后拖 8 个手柄缩放、
  方向键微移（Shift=5 单位）、双击空白新增；右侧四个数字框可直接输入
  L/T/R/B（支持小数与分数）；「贴合交区」把框设为 D；可新增/删除角标。
- 悬停或选中任一角标，两边画布与列表同步高亮；右侧检查器实时显示
  B、I、回算分数源矩形、偶数内收尝试与最终导出。
- `contain/cover` 一键切换，变换链面板实时显示每一级的精确分数与小数近似。
- 角标列表为**虚拟滚动**（只渲染可视行），支持按编号筛选；
  计算与渲染按颜色分桶批量 Path2D，支持**合计 2 万个角标**。

## 代码结构

```
index.html              页面结构与样式（无构建步骤）
js/rat.js               BigInt 精确分数 + p/q·小数解析 + 偶数内收
js/geometry.js          仿射链/求交/回算/偶数内收/导出映射（浏览器+Node 共用 UMD）
js/ppm.js               P6/P5 PPM 解码 → RGB / ImageData
js/zipio.js             只读 ZIP（store/deflate；Node zlib / 浏览器 DecompressionStream）
js/sample-data.js       官方样例内嵌副本（自动生成，供 file:// 离线打开）
js/app.js               载入、双 Canvas 渲染、指针/键盘/输入、虚拟列表、导入导出
tools/test-geometry.js  核心单测 + 326 组 Python 分数预言机夹具对拍 + 2 万角标基准
tools/test-e2e.js       zip→PPM→管线→导出 端到端 + schema 校验，落盘 work/out 样例导出
tools/test-browser.js   Playwright 浏览器 E2E（http/file://、拖拽、手柄、输入、下载、2 万压力）
tools/fixtures/         gen_fixtures.py 生成的几何对拍夹具（326 案例）
samples/clean-window-cases.zip   任务给定样例包（未改动）
samples/clean-window/            解压出的 delivery.json 与 master.ppm
work/                   本地解包/脚本/截图/测试产物（gitignore，不入库）
```

## 测试

```bash
node tools/test-geometry.js   # 15 组断言：Rat、样例精确值、326 夹具/3942 项对拍、
                             # 边界语义、PPM、ZIP、2 万角标 ~0.2s
node tools/test-e2e.js       # 完整样例链路与导出 schema
npm test                     # 以上两个
node tools/test-browser.js   # 需 Playwright + Chromium；自动起临时静态服务，
                             # 截图输出到 work/out/（含初始/contain/cover/拖拽/2万/file）
```

对拍夹具由 `work/scripts/gen_fixtures.py` 用独立的 Python `Fraction` 预言机生成
（固定随机种子，覆盖四种旋转、两种 fit、8 种 SAR、分数净画幅、越界/极小/自适应落框），
JS 核心在 Node 下逐案例比较导出映射与管道标量，并做 `M→S→M` 精确逆映射恒等校验。

## 性能（2 万角标）

- Node 精确分数全管线（含 BigInt 约分）+ 导出映射：约 **0.2 s**（`tools/test-geometry.js`）；
- 浏览器内 `applyConfig` + 全量重算：< 1 s（Playwright 实测阈值 2 s）；
- 画布叠加按调色板分桶为少量 Path2D 批量描边/填充，列表虚拟滚动仅渲染约 30 行 DOM，
  拖拽经 rAF 合并重绘，2 万角标下交互与滚动保持流畅。

## 输入配置格式（`delivery.json`）

```json
{
  "clean": ["3/2", "2", "187/2", "62"],
  "sar": "4/3",
  "rotation": 90,
  "monitor": [128, 112],
  "fit": "contain",
  "marks": [
    { "id": 1, "box": ["40", "15", "72", "33"] },
    { "id": 2, "box": ["62", "71", "91", "103"] }
  ]
}
```

`clean` 与 `marks.box` 均为 `[左,上,右,下]` 的 p/q 字符串或整数；
`rotation` 仅接受 0/90/180/270；`fit` 为 `contain` 或 `cover`。
