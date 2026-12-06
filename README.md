# 描述符扰动排查台（descriptor-perturb-reel）

图形命令流的**管线绑定核对 + 描述符扰动归因**网页。自己实现命令流状态机与归因，
不使用任何现成图形校验层 / 第三方运行时依赖；浏览器端零依赖、可离线打开。

题给规则与样例在 `samples/descriptor-perturb-cases.zip`（内含 `spec.md` 与
`graphics_compute_basic.json`，规则副本见 [`docs/SPEC.md`](docs/SPEC.md)）。

## 它解决什么问题

合批切管线或写 Push Constant 时，布局的 Push Range 规范化集合 / 高号 Set 布局前缀
一旦不兼容，会把已绑定的高号集级联置为 `DISTURBED`，随后绘制读到错误资源；
而 GRAPHICS / COMPUTE 两个绑定点共享状态、以及着色器未静态使用的槽位与字节，
又很容易产生误报。本工具把 `spec.md` 的状态机逐命令执行，并把每条失效归因到
**上游肇事命令号**，支持步进快照溯源、改插命令重算与 JSON 导出。

题给样例的预期结论：命令 `#9` 从 `P_G_A/PL_G_A` 切到 `P_G_B/PL_G_B`
（Push Range 规范化集合不同），把 GRAPHICS 的 set 0/1 扰动（culprit=`9`）；
命令 `#10` 的 Push 又把旧 VERTEX 字节 `[0,16)` 失效（culprit=`10`）；
命令 `#11` 的 draw 只静态使用 set0.binding0(VERTEX) 与 set1.binding0(FRAGMENT)，
产出 **2 条 `SET_DISTURBED`（cmd=11, culprit=9）**；中间命令 `#4..#7` 的
COMPUTE 绑定/分派与命令 `#8` 的 GRAPHICS draw 均不得误报（双绑定点隔离）。

## 运行

无需构建、无需安装依赖：

```bash
# 方式一：直接用浏览器打开 index.html（内嵌题给样例，file:// 下完整可用）
xdg-open index.html

# 方式二：本地静态服务（“读取仓库 zip”按钮需要 HTTP 相对路径 fetch）
node tools/serve.mjs            # 默认 http://127.0.0.1:8931/
# 或
python3 -m http.server 8931
```

页面打开即载入内嵌样例并自动停在首条违规帧。也可以：

- **导入 JSON / ZIP**：选择题给 case JSON，或直接选择 `samples/descriptor-perturb-cases.zip`
  （页面内置极简 ZIP 解析，deflate 走浏览器 `DecompressionStream('deflate-raw')`）；
  也支持把文件拖进窗口。
- **读取仓库 zip**：通过 HTTP 直接 fetch `samples/descriptor-perturb-cases.zip`。
- **40k 压测**：一键生成 40000 命令 / 512 Pipeline 布局 / 2048 绘制分派的确定性合成流并全量校验。

## 页面与交互

- **左栏 · 命令流**：虚拟滚动（4 万行只挂载可视区约 20 行 DOM）；每行显示命令号、
  操作徽标、绑定点、资源摘要、本命令违规/扰动计数与行内 插入/编辑/删除；
  支持关键词搜索、按 op / 绑定点筛选、“涉违/肇事”过滤。
- **步进传输**：首帧 / 上一步 / 播放（4–80×）/ 下一步 / 末帧 + 滑块；
  快捷键 `←` `→` `Home` `End`，`Ctrl+Z / Ctrl+Shift+Z` 撤销重做，`Esc` 关模态。
- **中栏 · 快照溯源**：当前命令原文与本命令产生的违规；GRAPHICS / COMPUTE 双 Tab
  （状态完全隔离）；当前帧的管线/布局、8 个 Set 槽卡片（`UNBOUND/VALID/DISTURBED`
  + ds/layout + 可点击的 `上游肇事 #n`）；**128 字节 × 3 阶段 Push 矩阵**
  （绿=有效、红=被失效、灰=从未写入；琥珀顶条=当前布局 range、青描边=本管线
  `used_push_ranges`；点单元格看 阶段/有效性/写入布局/归因）；
  draw/dispatch 时给出“本次分派检查台账”（含被抑制的静默槽位/字节）。
  可切换“看执行前”帧。
- **右栏 · 违规与归因**：虚拟列表展示全部违规（kind 徽标、消息、set/binding/
  byte_range/stages、可跳转的上游肇事芯片）；底部“误报抑制”汇总未被静态使用、
  因而按规则不上报的扰动观测，芯片同样可溯源。
- **改插命令重算**：行内或编辑栏 插入/编辑/删除，模态按 op 生成表单
  （pipeline / bind_point / layout / first_set / sets / dynamic_offsets /
  stages / offset / size）；也可“编辑整份 JSON”直接改文档；所有变更进入撤销历史，
  每次变更全量重算并刷新快照与归因。
- **导出 JSON**：按 spec 第 4 节输出
  `{ summary, violations, commands }`；`violations` 每行恰好含
  `cmd_index, bind_point, kind, set, binding, byte_range, stages, culprit_cmd`
  8 个字段，按 `cmd_index` 升序（同命令按产生顺序）；支持下载与复制。

## 状态机实现要点（与 spec 逐条对应）

核心在 [`js/engine.js`](js/engine.js)，UMD 形式同时供浏览器与 Node 使用，无依赖：

- **双绑定点隔离**：`GRAPHICS` / `COMPUTE` 各持 `pipe / pipeLayout / sets[8] /
  push[3 stages][128 bytes]`。`bind_pipeline` 命令本身不带绑定点，按
  `pipelines[id].bind_point` 路由——不可能写错绑定点。
- **兼容性**：`pc_compat` 比较 `push_ranges` 按 `(offset,size,sorted(stages))`
  排序去重后的规范化签名；`set_compat(L1,L2,k)` 还要求 `set_layouts[0..k]`
  的绑定列表按 binding 排序后逐项 `(binding,type,count,stage_set)` 相同。
  前缀比较带无序布局对缓存（`pref[k]` 一旦在低位失败，所有更高 k 均失败），
  这正是“低位集不符令高号集级联失效”的机制。
- **`bind_pipeline`**：换管线后对所有 `VALID` 槽做 `set_compat(...,s)`，
  失败置 `DISTURBED, culprit=命令号`（扰动事件进归因链，不在绑定时直接报违规；
  绘制读到时才按规则上报）。
- **`bind_descriptor_sets`**：校验 `first_set`/批范围/DS 布局与目标 set layout
  一致；动态偏移按 `j` 升序、集合内 `dynamic_ranges` 按 `binding` 升序建消费计划，
  数量严格匹配，逐项查非负、`off % min_offset_alignment == 0`、
  `off + range <= buffer_size`，违例报 `DYNAMIC_OFFSET_ERROR` 并把对应槽置扰动；
  随后依次做低位检查、写入通过槽为 `VALID`、高位级联检查。
- **`push_constants`**：区间须在 `[0,push_constant_size]` 内且被**单条**包含全部
  `S_cmd` 的 push range 完整覆盖，否则报 `INVALID_COMMAND`；随后对所有有效字节
  按各自写入布局做 `pc_compat`，不符即失效并记 `culprit=idx`（从 0 号字节起、
  全阶段）；对所有 `VALID` 集合做 `pc_compat`，不符则从 0 号集起全扰动；
  最后把命令区间×阶段写为 `{valid:true, layout:L_cmd, culprit:-1}`。
- **`draw`/`dispatch`**：无管线报 `NO_PIPELINE`；只遍历管线
  `used_bindings`（`UNBOUND→SET_UNBOUND`，`DISTURBED→SET_DISTURBED` 附
  `culprit_cmd`）与 `used_push_ranges`（逐字节×阶段判定，按连续区间 + 相同
  culprit + 相同失败阶段集合并为 `PUSH_CONSTANT_INVALID`）。未静态使用的
  失效槽位/字节只记入 `drawReports.latent*` 供页面展示，**绝不产生违规**。
- **`reset_bind_point`**：清空该绑定点管线与 8 槽（`UNBOUND, culprit=idx`），
  Push 字节全部置无效并把归因记到复位命令。
- **步进快照**：每命令记录紧凑帧（13 帧/样例；4 万命令约 4 万帧），Push 网格
  每 64 帧存一个检查点；任意帧的网格由最近检查点克隆并重放至多 64 条命令的
  网格效果（push 与 reset 共用同一 `applyGridEffect`），与主运行严格一致
  （测试逐字节比对终态）。

## 性能（本机实测，预算 2 s）

`node tools/test_engine.cjs` 内置 40000 命令 / 512 布局 / 2048 分派的确定性压测
（`DPEngine.makeStressCase`，也供页面“40k 压测”按钮使用）：

- Node 纯校验五次中位约 **0.17–0.25 s**（最小 ~0.16 s）；带逐帧快照约 **0.23–0.34 s**。
- `taskset -c 0,1` 限 2 核：中位约 **0.18 s**，带快照 ~0.23 s。
- 浏览器（Playwright Chromium，1440×900）压测按钮显示校验 **~0.17–0.25 s**；
  命令列表虚拟滚动，DOM 行约 18 个，画布高度 `1,840,000 px` 由占位撑起。

## 测试与验收

```bash
npm run oracle   # python3 -I tools/diff_oracle.py
                 # 独立 Python 参考预言机：复现样例金标准 + 生成 91 个随机/定向用例
                 # （4564 条期望违规行）到 tools/generated/diff_cases.json
npm test         # Node 差分：JS 引擎 vs Python 预言机逐行 deepEqual；
                 # 快照重放一致性；隔离/级联/未用槽位定向断言；<2s 性能预算
npm run smoke    # Playwright 端到端 26 项：样例渲染/归因跳转/步进/键盘/
                 # 插入重算/导出 8 字段/撤销/zip 载入/40k 虚拟列表/420px 无横向溢出/模态
npm run serve    # 本地静态服务（端口 8931，可用 REEL_PORT 覆盖）
```

最近一次结果：差分 **91/91 用例、4564 行全部一致**；浏览器冒烟 **26/26 通过**，
无控制台错误；截图在 `tools/.smoke-shots/`（git 忽略）。

## 目录

```
index.html               单页结构（三栏工作台 + 三个模态 + 拖放层）
css/styles.css           深色仪表主题与响应式布局（无外部字体/CDN）
js/engine.js             自研状态机/兼容性/快照/导出/压测生成器（UMD，Node+浏览器）
js/sample.js             内嵌题给样例（由 tools/build_sample.cjs 从 zip 生成）
js/zipread.js            零依赖 ZIP 读取（中央目录 + DecompressionStream deflate-raw）
js/app.js                渲染、虚拟列表、步进、编辑历史、导入导出、压测、快捷键
tools/diff_oracle.py     独立 Python 预言机 + 差分用例生成（-I 隔离运行）
tools/test_engine.cjs    差分/一致性/定向/性能测试
tools/browser_smoke.mjs  Playwright 端到端冒烟（使用全局 Playwright + 已装 Chromium）
tools/serve.mjs          零依赖静态服务器
tools/build_sample.cjs   从 samples zip 重建 js/sample.js
tools/generated/         预言机生成的差分用例（提交，供无 Python 环境直接 npm test）
docs/SPEC.md             spec.md 副本
samples/descriptor-perturb-cases.zip  题给素材（权威输入）
```

## 边界说明

- 输入规模按题面支持 40000 命令、最多 8 个 Set 槽（`0..7`）、Push 常量按
  `push_constant_size`（样例 128）建字节网格；引擎对 >100000 命令的输入直接拒绝。
- 页面不发起任何网络请求（除“读取仓库 zip”这一用户主动按钮的相对路径 fetch），
  不加载 CDN / 字体 / 图形 API；所谓“校验层”就是本仓库自带的规则状态机。
- 导出的 `summary` 在 spec 字段之外附带了计数与耗时，`violations` 行严格为
  spec 规定的 8 个字段，`commands` 为当前（含编辑后的）命令数组。
