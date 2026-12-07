# 微动放大 · 坏点与切镜保护

展品短片的微动放大网页。底片有坏点（`null` 缺测）和切镜（`cut` 开新镜头），
不做跨帧朴素平均，避免前后镜头带出假闪。

## 使用

直接打开 `index.html`（或 `python3 -m http.server` 后访问），导入符合
`samples/motion-band.json` 格式的包（累计像素 ≤ 400 万），调参数后点「重算」。

- **算法**（按包内「约定」）：每帧每个有效点取图内 3×3 有效邻域均值作背景，
  差值 = 原码 − 背景；短/长时窗以目标帧为中心、半径为帧数、两端包含，
  每个方向在切镜或该点首个缺测处停止；增量 = gain ×（短窗差值均值 − 长窗差值均值），
  夹在 ±cap 后叠回原码，夹到 0–255，最后才就近舍入（半值向上）。缺测仍缺测。
- **精确算术**：差值以 2520（1–9 的最小公倍数）为分母存成整数，
  窗口求和与限幅、舍入全在整数域完成，无浮点漂移。
- **页面功能**：短/长半径（0–64，short ≤ long）、增益（0–8）、限幅（0–255）可调；
  逐帧左右对照（缺测显示为品红）；点击像素查看其连续有效区间、短长窗口范围与均值、
  增量（原始 → 限幅后）与输出码；可下载结果 JSON（格式同输入包）。

## 文件

- `index.html` — 页面（UI + 交互）
- `motion-band.js` — 计算核心（浏览器 / Node 通用）
- `samples/motion-band.json` — 样片
- `tests/reference.py` — 朴素参考实现（精确有理数）
- `tests/gen.py` — 随机包生成器（含切镜与坏点）
- `tests/check.js` — JS 与参考实现逐像素对拍 / 性能基准
- `tests/e2e.js` — 无头浏览器端到端冒烟（需 playwright）

## 验证

```sh
python3 -I tests/gen.py /tmp/r.json 17 11 23 7
python3 -I tests/reference.py /tmp/r.json 1 4 2 32 > /tmp/ref.json
node tests/check.js /tmp/r.json 1 4 2 32 /tmp/ref.json   # 逐像素一致
node tests/check.js --bench /tmp/big.json 3 20 4 64       # 400 万像素重算约 0.1–1 秒
NODE_PATH=$(npm root -g) node tests/e2e.js                # 端到端
```

满额（400 万像素）导入后点重算到结果可查远低于 6 秒（实测浏览器内约 0.2 秒，
最极端的 400 万单像素帧形状约 1 秒）。
