# 漫反射配方校样台（diffuse-coating-inverse）

展品涂层漫反射配方的反演校样网页：只拿到几组涂层叠片的逐波段亮度差，
没有单独测底材时，按数据包 `samples/diffuse-coating-cases.json` 自带的规格，
**自行递推层间反复反射**（不使用任何光学堆叠库），把每个波段的底材
0–255 档按包内半开量化区间逐条读数求交，保留所有分离的可行档段，
并对可重排、可翻面的待校样叠片给出校样亮度码上下界。

## 运行

纯静态页面，无构建步骤、无运行时依赖（字体走 Google Fonts，离线时回退系统字体）。

```bash
# 推荐：在仓库根目录起静态服务器，页面会自动 fetch samples/diffuse-coating-cases.json
python3 -m http.server 8000
# 浏览器打开 http://127.0.0.1:8000/index.html
```

也可以直接双击打开 `index.html`：此时浏览器通常禁止 `file://` 下的 fetch，
页面会自动使用与 `samples/diffuse-coating-cases.json` 完全相同的内置样例；
要导入其他数据包（或仓库里的样例文件本身），用页面上的「导入 JSON」
或拖放区选择文件即可，文件只在本机浏览器内解析。

## 页面能做什么

1. **导入数据包**：选择/拖入符合 `spec` 约定的 JSON（`bands`、`layers`、
   `readings`、可选 `preview`）。导入前做完整校验：码值 0–255 整数、
   `Rf+T ≤ 255`、`Rb+T ≤ 255`、层引用存在、q 为整数或 null、
   叠片 ≤16 层、波段 ≤8、读数 ≤96（超限给提醒，结构错误拒绝载入并列出清单）。
2. **查看层库与读数**：每层每波段的 `[Rf,Rb,T]` 码与归一化彩条；
   每条读数的 a/b 叠片链（含翻面标记）与逐波段 q 合格区间；
   任一侧叠片可一键「送入校样台」。
3. **编辑校样叠片**：上下移动重排（也可拖拽）、单层翻面（交换朝向入射光的
   Rf/Rb）、删除、从层库添加；「整叠翻面」= 反转层序并把每层朝向一起翻转
   （对应把整片叠片翻过来打样）；可清空为裸底材 `[]` 或重置为包内 `preview`；
   `null` 黑参考也支持。
4. **逐波段结果**：
   - 可行底材档段（升序闭整数段，分离段全部保留）、可行档数与状态pill；
   - 校样亮度码 min/max（随校样台编辑实时重算）与每个档段的码界明细表；
   - 0–255 档轨道（可行段高亮、琥珀刻线标出中间值 128，悬停看档段码界）；
   - 实数差 `255·(Fa−Fb)` 曲线 + 选中读数的半开区间带，悬停显示该档的
     实数差、判定结果与当前校样码；点击读数表行切换曲线；
   - 逐读数求交过程表（本读数单独存活数、累计可行数、状态）；
   - 无档时红色冲突框指出**第一条把该波段筛空的读数号**（1-based）。
   - 「中间值猜测对照」直接展示按 s=127/128 猜底材会得到的校样码与
     可行码界的差档，复现「翻面打样经常差一档」的问题。
5. **导出**：
   - JSON（严格按包规格）：`{ "bands": [ { "band", "ranges", "firstConflict", "min", "max" } ] }`，
     可复制或下载；`ranges` 为升序闭整数档段数组，`firstConflict` 可行时为 `null`，
     无档时 `min/max` 均为 `null`。内容对应当前校样台叠片。
   - CSV：分段长表（波段、首冲突读数、档段上下界、档数、校样码上下界）。

## 计算约定（与数据包内 `spec` 一致）

- 码值除以 255；底材码同样除以 255，即初值 `B = s/255`（s ∈ 0..255）。
- 叠片数组按**入射侧 → 底材侧**列出，合成时从底材向入射侧逐层进行：
  `F = Rf + T²·B / (1 − Rb·B)`，其中 `B` 是下方组合反射率。
- 条目 `[层名, true]` 表示该层翻面：有效 `Rf = 原始 Rb`、`有效 Rb = 原始 Rf`。
- `T = 0` 的层不参与反复反射，直接取朝向入射光一面的反射率 `F = Rf`。
- 叠片为 `null` 是独立黑参考（F = 0）；`[]` 是裸底材。
- 读数约束：`q − 1/2 ≤ 255·(Fa − Fb) < q + 1/2`（负数同规则，左端包含、
  右端排除）；`q = null` 该波段无观测；多条读数按文件顺序求交。
- 校样绝对反射率用同一量化规则：码 `c` 满足 `c − 1/2 ≤ 255·F < c + 1/2`，
  即 `c = floor(255·F + 1/2)`，负数值与正中 tie 都归入高档。
- 实现上扫描热路径用 Float64（递推为正、稳定），凡距半开边界 1e-7 以内的
  档位改用 **BigInt 精确有理运算**仲裁；校样码边界 tie 同样走精确路径。
  因此边界档不会被浮点舍入误判。

样例数据的基准结果（`tools/sample-export.json`，由独立 Python 参考实现生成）：

| 波段 | 可行档段 | firstConflict | 校样码 min–max（包内 preview） |
|---|---|---|---|
| 短波 | `[123, 128]` | null | 106–106 |
| 长波 | `[90, 99]` | null | 89–89 |

长波若按中间值 s=128 猜底材，包内 preview 的校样码是 90，而可行档段对应 89——
正好差一档。

## 文件结构

```
index.html                       页面结构、样式（双主题、响应式、内联设计令牌）
engine.js                        零依赖计算内核：校验、精确有理、层间递推、求交、导出
app.js                           UI 控制器：导入、校样台编辑、结果卡、SVG 图表、导出
samples/diffuse-coating-cases.json   任务数据包（含 spec 契约与样例）
tools/verify.py                  独立 Python Fraction 参考实现，生成 tools/sample-export.json
tools/check_engine.js            Node 交叉校验：JS 引擎导出 deep-equal Python 基准 + 11 项单测
tools/smoke_dom.js               Playwright 真实浏览器冒烟（渲染/交互/截图/移动端溢出）
tools/build_artifact.js          由 index.html 生成 Artifact 发布片段到 .artifact/
tools/sample-export.json         Python 参考导出（check_engine 的对照基准）
```

## 验证

```bash
# 1) 独立参考实现（Python 标准库 Fraction，精确有理）
python3 -I tools/verify.py

# 2) JS 引擎与 Python 基准 deep-equal + 边界/翻面/黑参考/多段/首冲突等单测
node tools/check_engine.js

# 3) 浏览器冒烟（先在仓库根目录起 8937 端口静态服务）
python3 -m http.server 8937 --bind 127.0.0.1 --directory "$PWD" &
NODE_PATH=$(npm root -g) node tools/smoke_dom.js
# 截图输出到 /tmp/dc-shots/（桌面浅/深、冲突、多段、移动端）
```

`engine.js` 同时是浏览器全局 `window.DC`（经典 script）和 Node CJS 模块，
页面与校验脚本共用同一份计算代码。

## 隐私与部署

页面为纯静态、无后端：导入的 JSON 只经 `FileReader` 在本机读取，
不会发起任何数据上传（除可选的 Google Fonts 样式请求）。
可直接把整个目录放到任意静态托管，或用 `tools/build_artifact.js`
生成片段后通过 Artifact 发布。
