# 伸缩镜头回放台 · Camera Boom Replay

跟随镜头伸缩臂的碰撞规划与逐帧回放网页。导入 `samples/camera-boom.json`
（最多 **5000 帧 / 256 个挡盒**），按本项目自实现的 AABB 几何与档位规则计算每帧
实际臂档，提供三维场景检视、指定档挡盒查询、跳帧播放与逐帧记录导出。

**零第三方运行时依赖、不使用任何现成碰撞库**：三维与曲线均为原生 Canvas 手写，
碰撞判定全部使用 `BigInt` 精确有理数 / 整数比较，擦边（闭盒边界）一律算碰撞。

## 运行

方式一：直接用浏览器打开 `index.html`（内置了与样例完全一致的副本，首屏即有数据；
此时“从 `samples/camera-boom.json` 回源”的静默加载会因 `file://` 限制跳过，不影响使用）。

方式二（推荐，完整路径）：在仓库根目录起静态服务：

```bash
npm run serve          # 等价 python3 -m http.server 8123
# 或：npx serve .
```

然后打开 <http://127.0.0.1:8123/index.html>。页面会自动 fetch 仓库里的
`samples/camera-boom.json`；也可以点「导入 JSON」或把文件拖进页面。

## 数据格式（与样例 guide 一致）

```json
{
  "radius": 1,            // 镜头半宽（整数）：所有挡盒按三轴各扩 radius
  "extend": 128,          // 每帧伸长上限，单位：档
  "frames": [
    { "look": [0, 0, 0], "ideal": [10, 0, 0], "cut": true }
  ],
  "boxes": [
    { "id": 1, "min": [6, -1, -1], "max": [7, 1, 1],
      "from": 0, "to": 1, "kind": "arm" }
  ]
}
```

- 坐标为整数，绝对值 ≤ 1 000 000；帧号从 0 开始。
- `look` 是伸缩臂原点（跟随点），`ideal` 是理想机位。
- 挡盒为闭 AABB；帧窗是**半开区间 `[from, to)`**：`from ≤ frame < to` 才启用。
- `kind: "arm"` 挡整段臂；`kind: "point"` 只挡机位。

## 规划口径（实现即规格）

1. 臂上均分 **0..1024 档**（1025 个候选点）。第 `t` 档候选机位
   `P(t) = look + (t/1024)·(ideal − look)`。
2. 每个挡盒先按镜头半宽扩盒：`min − radius`、`max + radius`（三轴分别扩）。
3. **arm 盒**：扩盒与闭线段 `look → P(t)` 相交 → 禁该档。臂段随档位是嵌套前缀，
   所以一个 arm 盒的禁档集合是后缀 `[t_min, 1024]`，`t_min = ceil(1024·s_enter)`。
4. **point 盒**：`P(t)` 落在扩闭盒内 → 禁该档；离散禁档为连续整数区间
   `[ceil(1024·s_lo), floor(1024·s_hi)]`，可能为空。
5. **切镜帧**：第 0 帧恒为切镜，或 `frame.cut === true`；在全部 0..1024 档中
   取最大可用档（不受上一镜档位置约束——修复“切镜后被上一镜缩臂拖住”）。
6. **续镜帧**：只在 `0 .. min(1024, 上拍实际档 + extend)` 中取最大可用档。
7. 候选全禁：记 `tier = 0` 且 `blocked = true`；下一帧的“上拍实际档”取该记录零档。

选择器把所有禁档区间合并（相邻相接也合并）后，从上限向下跨过禁块左沿，
一次得到最大可用档；`[0, ceiling]` 全禁时返回 -1 并落零档阻塞。

## 页面能力

- **三维检视器**（`js/view3d.js`）：轨道旋转 / 滚轮缩放 / 双指缩放 / 视角预设
  （立体·正视·侧视·俯视·重置，双击重置）；绘制原始闭盒、扩盒虚线轮廓、
  arm/point 实体色、当前档碰撞盒红色高亮、黄色接触段/接触点、伸缩臂、
  相机体积盒（半宽 radius）与朝向原点的视锥、0/128/…/1024 档位刻度、
  世界轴 gizmo；点击盒可选中并与右侧列表联动；悬停高亮。
- **跳帧查档**：帧滑块 / 帧号输入 / 播放条步进 / 键盘 ←→（Shift 跳 10）/
  Home/End/空格；时间轴曲线点击拖动跳帧。检查档滑块（0..1024）可脱离实际档
  任意指定，右侧逐盒给出启用状态、禁档区间与「碰撞/通过/未启用」，
  三维中同步高亮碰撞盒与接触位置；「跟随实际档」一键复位。
- **逐帧曲线**（`js/timeline.js`）：实际档实线、选择上限虚线、阻塞帧红点、
  切镜竖线、悬停十字线与 tooltip。
- **逐帧记录**：表格列出每帧 切镜/状态/档/上限/机位坐标/相关盒，点击行跳帧，
  当前行高亮、阻塞行红底；支持 **导出 CSV**（带 BOM，Excel 可直接打开）与
  **导出 JSON**（含完整记录与统计）。
- **导入**：按钮选择或拖拽 JSON；严格校验帧数/盒数上限、坐标整数范围、
  radius/extend、kind、帧窗，并给出错误/警告（min/max 逆序自动交换）。
- 播放：6/12/24/30/60 fps、循环开关。响应式到 390px 窄屏，表格内部横向滚动，
  页面本身无横向溢出；支持 `prefers-reduced-motion` 与键盘焦点样式。

## 代码结构

```
index.html            页面骨架与全部面板
css/app.css           深色仪器台主题（token 化、响应式）
js/boom-core.js       纯逻辑：校验、精确几何、区间推导、档位规划、CSV/JSON 导出（UMD，可 Node require）
js/sample-data.js     samples/camera-boom.json 的内置副本（由该文件生成，保证一致）
js/view3d.js          原生 Canvas 3D 检视器（投影/绘制/拾取/交互）
js/timeline.js        逐帧档位曲线组件
js/app.js             状态与 UI 接线；暴露 window.BoomApp 供自动化
samples/camera-boom.json  官方样例（3 帧 / 1 盒）
test/verify-core.js   核心算法 2500+ 断言（样例锚点、60 组随机全档对拍、边界、性能）
test/e2e-smoke.js     Playwright 端到端冒烟（自带静态服务器，截图到 test/shots/）
```

## 验证

```bash
npm test               # 核心算法：node test/verify-core.js
npm run e2e            # 浏览器 E2E：node test/e2e-smoke.js（使用本机缓存的 Chromium）
```

核心测试包含：

- 样例锚点：帧 0 在扩盒擦边（t=512 触面 x=5）时最大可用档为 **511**；
  帧 1 半开窗已关闭，上限 511+128=**639** 取 639；帧 2 `cut:true` 切镜取 **1024**。
- 60 组随机文档（最多 24 帧 / 12 盒）上，区间推导与「逐档逐盒精确暴力」
  在全部 1025 档上完全一致；精确 BigInt 判定与独立朴素浮点 slab 实现全档一致。
- 边界：擦边闭盒、point 离散区间、全禁零档阻塞、阻塞后下帧上限按零档累加、
  半开窗 `[from,to)` 两端语义、`look==ideal` 退化、`extend=0`、超上限/坏数据拒绝。
- 最大规模 5000 帧 × 256 盒同步规划约 0.3–0.5s（异步分块带进度）。

E2E 覆盖首屏自动加载、锚点 DOM、跳帧、指定档碰撞、键盘、真实文件导入、
CSV 下载内容、时间轴点击、500×40 合成数据、390px 无横向溢出、零页面异常。

## 自动化接口

页面暴露 `window.BoomApp`：`loadObject(raw, name)`、`seekFrame(f)`、
`setInspectTier(t)`、`setFollow(bool)`、`togglePlay()`、`getCSV()`、
`getJSON()`、`getState()`（含 `records / stats / doc / frame / tier`）。
