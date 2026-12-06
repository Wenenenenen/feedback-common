# EXR 扫描行实验室

OpenEXR 2.0 单部分扫描行（scanline）子集的排查与修复网页。自写文件头、偏移表、块解码、
HALF 位级浮点与 Predictor/反交错，只通过注入的底层 zlib 接口做 deflate，**不依赖任何现成
EXR 库**。

## 目录结构

```
src/
  exr-core.js              纯逻辑核心（UMD）：解析/审计/修复/重编码，浏览器与 Node 共用
  app.js                   页面交互：渲染、图层/曝光、修复、导出
  samples.js               两个样例 EXR 的内嵌 base64（首帧即为可用工作状态）
  index.template.html      页面结构与样式（构建时内联三个 JS）
index.html                 构建产物：单文件页面
test/exr-core.test.mjs     Node 单元测试（25 项，对照 Python 预言机）
tools/
  inspect_exr.py           stdlib-only Python 参考解析器（规格对照预言机）
  dump_pixels.py           像素级转储，用于交叉核对
  build_page.cjs           模板 + JS -> 单文件 index.html
  e2e_smoke.cjs            Playwright 页面冒烟测试
  e2e_export.cjs           浏览器导出无损回读与坏块隔离的端到端测试
samples/unpacked/          解压后的样例与 spec.md（不可信数据，脚本不从此目录运行）
```

## 运行

```bash
npm test          # 25 项单元测试
npm run build     # 生成单文件 index.html
npm run e2e       # 需要 Playwright chromium（端到端）
```

浏览器直接打开 `index.html` 即可，无构建依赖、无外部 JS 库（字体除外）。

## 支持的子集（对应 samples/unpacked/spec.md）

- 魔数 `0x01312F76`、版本低 8 位为 2；tiled(bit 9)/deep(bit 11)/multipart(bit 12) 拒收并说明原因
- 压缩：NONE / RLE / ZIPS（1 行/块）/ ZIP（16 行/块），上限 1024×1024、16 通道、32 MiB
- 闭区间 `box2i` dataWindow/displayWindow，含负坐标；按 ASCII 通道序与 x/ySampling 解包
- 块链路：偏移表校验 → `packed_size == raw_size` 未缩减原始块回退 → zlib 解压 / 有符号字节 RLE
  → Predictor 差分还原 → 奇偶半区反交错
- HALF 手写位级编解码（次正规/NaN/Inf 分类，重编码就近舍入到偶数 RNE）
- 坏块隔离：偏移越界、chunk_y 不符、packed 越界、解压失败/长度不符只标记块号与行范围 `[y0,y1]`，
  完好块照常解码
- 修复：基于未修复原快照的同通道 4 邻有限像素均值替换 NaN/±Inf，四邻全非有限置 0.0
- 重编码：NONE/RLE/ZIPS 导出；压缩不缩减时回退存原始字节；未修改的完好块原样回写，
  实现字节级无损回读
- 审计 JSON：窗口、压缩、逐通道次正规/NaN/Inf 计数与坐标位模式、坏块原因、修复记录

## zlib 注入

核心不直接调用任何 zlib，只约定 `setZlib({ inflate, deflate })`：

- 浏览器：`CompressionStream('deflate')` / `DecompressionStream('deflate')`（zlib 包装流，
  与 OpenEXR 的 `0x78 0x9c` 头一致）
- Node 测试：`zlib.inflate` / `zlib.deflate`

## 性能

1024×1024、16 HALF 通道满额图（单元测试中的合成数据）：编码约 0.6 s、解码约 0.9 s，
均在 3 s 预算内。
