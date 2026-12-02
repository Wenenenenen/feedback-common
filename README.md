# TrueType 解析 · 排版 · 光栅化校验网页

一个**零第三方字体/光栅依赖**的 TrueType（`.ttf`）工程校验台：自行实现 SFNT 表校验、
`cmap`/`loca`/`glyf` 解析、复合字形递归展开、`hmtx`/`kern`/`GPOS` 排版、
按非零绕数的精确解析覆盖光栅化、3× RGB/BGR LCD 子像素滤波与线性光合成，
以及带合法校验和的 `.ttf` 导出与回导一致性校验。

样例与规则约定见 [`samples/truetype-raster-cases.zip`](samples/truetype-raster-cases.zip)
（解压后含 `convention.md` 与两个自制样例 `compact_short.ttf`（短 loca）、
`bench_sans.ttf`（长 loca）；两份 TTF 也已松散放在 [`samples/`](samples/)）。

## 运行

无需安装依赖（纯原生 ESM + Canvas/ImageData）：

```bash
# 方式一：静态服务器（推荐，模块脚本）
python3 -m http.server 8317 --bind 127.0.0.1
# 打开 http://127.0.0.1:8317/index.html

# 方式二：直接打开自包含单文件构建（双击即可，样例已内嵌）
#   dist/truetype-raster-checker.html
# 重新构建单文件（需要 esbuild，仅构建期）：
npm install --no-save esbuild && npm run build:single

# 核心测试（13 项，含精度回归、导出往返、坏表/循环复合、8 层深度、性能）
npm test
```

页面启动时自动载入内嵌的 `compact_short` 样例；也可点击顶部按钮载入另一个样例，
或上传/拖入任意 ≤16 MiB、≤4096 字形的 `.ttf`。所有处理均在浏览器本地完成。

## 功能对照（任务约定）

| 要求 | 实现 |
| --- | --- |
| SFNT 表校验和 + 整文件 `0xB1B0AFBA` | `src/core/sfnt.js`：4 字节零填充大端求和；`head` 校验时先把 `checkSumAdjustment` 置 0；目录逐表报告 expected/computed |
| 短/长 loca | `head.indexToLocFormat` 0（u16×2）/1（u32），带越界校验与缓存 |
| cmap Format 4（含非零 idRangeOffset） | 严格按自相对公式 `&idRangeOffset[i] + idRangeOffset + 2*(c-startCode)` 查表；Format 12 二分/分组；优先 F12(p3e10/p0e4) 回退 F4(p3e1)；未映射→gid 0 |
| 简单字形 + 隐式中点 | REPEAT_FLAG 解压增量坐标；连续离曲线点间插入 `(P_i+P_{i+1})/2`；全离曲线轮廓首尾每对相邻控制点插中点；输出二次/直线段 |
| 复合字形（≤8 层） | 全部标志位：WORDS/BYTES 参数、XY/点对齐、单缩放/XY/2×2 F2Dot14(`raw/16384`)、MORE、USE_MY_METRICS、SCALED/UNSCALED_OFFSET |
| 位移约定 | XY 且 SCALED 置位：`t=M·(dx,dy)`；否则直接 `(dx,dy)`；点对齐：`parentPts[arg1] − M·childPts[arg2]` |
| 负行列式绕向修正 | `det(M)<0` 时反转该组件每条轮廓段序与端点，保证非零绕数内外环绕向一致 |
| 循环/超深报错 | 递归路径链检测循环（如 `A→B→A`）、`level>8` 判非法；`FontError` 带 `table='glyf'` 与具体 `gid`；输入字节永不修改 |
| hmtx 尾项复用 | `gid<numberOfHMetrics` 读自身 `(aw,lsb)`；否则复用第 `n-1` 项 advance、读自身 lsb |
| kern Format 0 | 无符号键 `(left<<16)|right` → 有符号 xAdvance，记录值偏移供补丁编辑 |
| GPOS PairPos 1/2 | 关联 `kern` 特性的 Lookup Type 2，按 Lookup/Subtable 顺序首命中；F1 PairSet 精确对（含双 ValueFormat）；F2 Coverage1/2 + ClassDef1/2 类别矩阵；读 `ValueFormat1 & 0x0004` 的 xAdvance；**值为 0 的结构性命中也算命中**（不回退 kern） |
| 优先级与浮点原点 | `gpos-first` / `kern-only` / `none` 三档；`scale=pxSize/unitsPerEm`，原点 `(x_f,y_f)` 全程浮点、不吸附 |
| 精确解析覆盖 | `src/core/raster.js`：有向边穿越 + 非零绕数游走；每行条带在顶点/边交点细分微带，区间端点线性移动，对单元列做分段梯形**解析面积积分**；二次曲线自适应展平（矢高公差 ~0.0015 px）。与独立 GEOS 逐单元裁剪参考比对：直线/LCD 用例 maxDiff=0，曲线用例 ≤0.0007（预算 1/512≈0.001953） |
| 3× RGB/BGR + 5 抽头 | 每像素 3 个宽 1/3 子列先算 `3W×H` 覆盖，再卷积 `[1/9,2/9,3/9,2/9,1/9]`（边界补 0），按 RGB/BGR 取 `(3i,3i+1,3i+2)` |
| 线性光合成 | sRGB↔线性 IEC 61966-2-1 分段传递；`out_lin=fg_lin·cov+bg_lin·(1-cov)`；转回 sRGB 四舍五入 8 位（编码 LUT） |
| 轮廓/覆盖查看 | 轮廓检查器：覆盖率位图 + 自有路径叠加（在曲线点/离曲线控制点/隐式中点）、悬停显示单元覆盖率、组件树与点列 |
| 编辑 + 撤销重做 | 复合组件 dx/dy、arg1/arg2、F2Dot14 四矩阵、缩放位移开关；kern/GPOS 任意 xAdvance 数值编辑；快照式历史（去重、60 步）、按钮与 Ctrl+Z / Ctrl+Shift+Z |
| `.ttf` 导出 | `src/core/export-ttf.js`：编辑后的复合字形按规范重编码并重建 glyf/长 loca 与 head.indexToLocFormat；字距值按偏移外科补丁；SFNT 重排、4 字节对齐、重算全部表校验和与 `head.checkSumAdjustment`（`B1B0AFBA`） |
| 重导一致 | 「导出并回导校验」在内存重解析导出字节、同参数重渲染，比对 `coverage_sha256`；测试中断言编辑态与回导态哈希完全相等 |
| JSON 报告 | 字段 `font_info{unitsPerEm,numGlyphs,checksum_valid}`、`layout[{codepoint,gid,x_px,y_px,advance_px,kern_fu}]`、`raster{width,height,mode,coverage_sha256}`，可复制/下载 |
| 性能 | 浏览器实测 512 字 / 1024×512 RGB ≈ 0.4–0.9 s（Node 测试断言 <1.5 s）；逐字形区域光栅 + blit，热点为解析积分 |
| 错误报告 | 坏表/越界/校验和不符/循环复合/超 8 层/超限文件均在顶部错误条给出**表名 + 字形号**；加载失败时保留当前已加载字体 |

## 代码结构

```
index.html                  页面骨架（标签页：渲染 / 轮廓 / 字距 / 报告）
src/styles.css              深色工程台样式
src/app.js                  UI 控制器：状态、历史、画布、表格、导出回导、拖放
src/core/
  binary.js                 Reader/Writer、SFNT 校验和、SHA-256（WebCrypto + 纯 JS 回退）
  sfnt.js                   SFNT 目录解析、表校验、整文件 adjustment 验证
  cmap.js                   Format 4（含 idRangeOffset）/ Format 12
  glyf.js                   loca、简单字形、隐式中点、递归复合展开、绕向修正、glyf 重编码
  kerning.js                hmtx 尾项复用、kern F0、GPOS PairPos F1/F2、补丁
  layout.js                 码位→gid→度量→字距→浮点原点→贪心换行；512 字基准文本
  raster.js                 非零绕数解析覆盖、曲线展平、3× 子像素 5 抽头、线性光合成
  pipeline.js               端到端渲染与单字形检查渲染
  export-ttf.js             SFNT 重排 + 校验和 + adjustment + 下载
  sample-data.js            内嵌两个样例 TTF 的 base64（由 tools/gen 脚本生成）
test/core.test.mjs          13 项 node:test（npm test）
tools/build-singlefile.mjs  单文件构建（esbuild）
samples/                    任务样例 zip 与两个松散 TTF
work/                       本地分析/参考校验脚本与产物（gitignore，不属交付）
```

## 精度与正确性验证（离线）

- `npm test`：13/13 通过，含与独立矩形并集参考的覆盖数值比对、g2 孔顶点回归
  （GEOS 参考 0.917695，容差 1/512）、导出回导 SHA-256 一致、循环复合/坏表/
  4097 字形/OTTO 版本报错、8 层深度边界、512 字性能。
- 独立 Python + GEOS(shapely) 参考（`work/scripts/ref_compare.py`）：对每个样例字形
  用「二次曲线高精度展平 + 逐单元 Sutherland-Hodgman/GEOS 裁剪 + Shoelace 面积」
  独立计算覆盖，与本实现逐单元比较：g0/g1/g2/g3/g6/g8/g9 及 g9 的 K=3 LCD 网格
  **maxDiff = 0**；曲线字形 g4/g5/g7 maxDiff ≤ 0.00075（< 1/512）。
  g10 含同号重叠组件，有符号绕数和在重叠区为 2，本实现按非零规则取并集（钳为 1），
  另由合成重叠矩形测试与目视确认。
- Playwright + Chromium 端到端：自动载入、渲染像素、四个标签页、复合编辑/撤销/重做、
  字距编辑、导出下载与回导哈希一致、文件上传、模式切换、基准按钮全部通过，
  无页面错误（仅 favicon 404，已改内联图标）。

## 合规说明

本工具仅用于字体解析、排版与光栅化的校验/教学；未使用 opentype.js、fontkit、
FreeType 或浏览器 `fillText/strokeText` 等文字绘制接口——画面像素全部由
`src/core/raster.js` 计算后经 `putImageData`/自有路径绘制。导出的 TTF 为标准
SFNT 结构（4 字节对齐、表校验和与 `checkSumAdjustment` 正确），可被常规字体工具
重新解析。
