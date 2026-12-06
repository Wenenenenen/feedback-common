# 各向异性体素 Mipmap + 圆锥追踪间接光工作台

纯原生 ES Module 实现，无任何第三方体素 / 全局光照库。引擎约定见
`../samples-extracted/spec.md`（与交付样例 `samples/aniso-voxel-cases.zip` 同源）。

## 目录结构

```
web/
├── index.html          页面骨架与样式（发布时由宿主注入 doctype/charset/viewport）
├── serve.py            本地服务器，显式声明 UTF-8（避免无 charset 时浏览器回退旧编码）
├── data/thin_wall_room.json   内置样例（单格红薄墙房间，取自交付样例）
└── src/
    ├── engine.js       核心：输入校验、6 方向 Mipmap、三线性/跨层采样、5 锥追踪、压测用例
    ├── util.js         色调映射、sRGB、顺序型蓝 ramp、圆锥分类色
    ├── heatmap.js      表面缓冲热图（RGB / 亮度蓝阶）与点选映射
    ├── slices.js       Mip 切片查看器与 L0 体素落笔编辑
    ├── inspector.js    5 锥轨迹卡、逐步明细表、X-Z 俯视轨迹 SVG
    ├── smoke.js        浏览器端冒烟测试（7 项约定自检）
    ├── export.js       spec §5 JSON 导出（下载 + 沙箱文本兜底）
    ├── app.js          状态编排与事件绑定
    ├── selftest.js     Node 引擎自测（40 项断言）
    └── cdp-test.mjs    无头浏览器集成测试（CDP，无第三方依赖）
```

## 运行

```bash
python3 -I serve.py 8923        # 打开 http://127.0.0.1:8923/index.html
```

## 测试

```bash
node src/selftest.js            # 引擎数学：over 方向、8 格平均、越界归零、
                                # 跨层插值、圆锥基、薄墙遮挡率、64³ 性能预算

# 浏览器集成（先启动 serve.py，再启动一个带 CDP 的 headless chrome）
chrome-headless-shell --remote-debugging-port=9313 --headless --no-sandbox about:blank
CDP_PORT=9313 HTTP_PORT=8923 node src/cdp-test.mjs
```

## 实现要点与故障注入

- **Mipmap（spec §2）**：L0 各向同性；L≥1 拆 ±X/±Y/±Z 六套，沿对应前进顺序
  先 `over(前, 后)` 预乘源覆盖合成，再对垂直 2×2 取平均；L≥2 同方向链逐级传递。
  各向同性对照模式每层直接 8 格算术平均——单格薄墙因此在粗层级 α 稀释而漏光。
- **采样（spec §3）**：按方向符号选三套轴向网格，以分量平方加权混合；
  三线性权重基于 `u = p/2^L − 0.5`；越界格点一律 `(0,0,0,0)` 不钳位；
  浮点 mip 在两层间线性插值（L0/L1 使用独立缓冲，避免共享数组互相覆盖）。
- **圆锥（spec §4）**：确定性正交基，锥 0 沿法线（w=0.28），四斜锥各 w=0.18；
  起点沿法线偏移 normal_bias，步长 `max(1, D·step_factor)` 前向累积至阈值或离界。
- **三个故障开关**：颠倒 over 前后顺序（方向正反）、越界钳位边界、起步偏移置零，
  用于对照演示漏光与发黑的具体成因。
- **性能**：64³ 网格 + 128×96 表面满额，构建加 5 锥追踪约 0.4–0.6 秒（预算 3 秒）。
