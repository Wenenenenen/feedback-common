# 多队列 GPU 同步与管线屏障风险校验台（barrier-hazard-verifier）

面向图形 / 计算 / 传输三队列共享贴图与缓冲的静态校验与修补工具。**校验与修补全部自研**，不调用、不依赖 Vulkan 校验层或任何 GPU 驱动。规则契约见 `samples/barrier-hazard-cases.zip` 内的 `convention.md`（本仓库 `samples/cases/convention.md` 为解压副本，三个样例 JSON 同目录）。

## 打开

- 直接双击 **`index.html`**：单文件产物（样式、引擎、样例、界面全部内联，约 187 KiB），`file://` 离线可用，无外部网络依赖。
- 开发时改了 `src/` 后重建：

```bash
node build.js                 # 由 src/page.template.html + styles.css + engine.js + samples.js + app.js 生成 index.html
node tests/engine.test.js     # 19 项引擎回归（默认读 samples/cases，也可传解压目录参数）
npm test                      # 同上（package.json 脚本）
node tests/page.test.js       # 9 项 Playwright 浏览器交互测试（需要全局/本地 playwright + chromium）
node tools/bench.mjs          # 4000/256/10000 满额性能 + 样例修补往返基准
node tools/analyze-cli.mjs samples/cases/layout_and_raw_hazards.json            # 命令行报告（有问题退出码 2）
node tools/analyze-cli.mjs x.json --repair repaired.json                        # 同时输出修补后文档
node tools/build-samples.js   # 从 samples/cases/*.json 重新生成 src/samples.js
```

无 npm 依赖；`tests/page.test.js` 会自动回退到 `npm root -g` 下的全局 playwright。

## 界面

- **三队列泳道**：`graphics / compute / transfer` 三条横向泳道，按提交（submission）分组、命令按序排列；屏障命令为琥珀色芯片，普通命令显示类型与命令号；命令内每个访存记录是一个小色块（红=写、蓝=读，悬停看资源/阶段/访存/子资源区间）。
- **风险连线**：SVG 叠加层把冲突两端的访存点连起来并带方向箭头，颜色区分 `RAW/WAW/ALIAS`（红）、`WAR/LAYOUT`（橙）、输入非法（紫）、信号量环（青）；点击连线或风险卡片会高亮端点并滚动定位。可开关“风险连线 / 已覆盖同步链”。
- **风险面板**：按 `全部 / 数据风险 / 输入非法 / 信号量 / 可队内修补` 过滤；每条问题带**命令号/提交号、资源、子资源或字节区间、中文原因、是否可队内修补**，可一键定位。
- **屏障编辑**：点任意屏障芯片打开表单，可改命令 id、`srcStageMask/dstStageMask`（全部具体阶段 + `ALL_GRAPHICS/ALL_COMMANDS` 芯片点选，按链着色）、增删改 `memoryBarriers / imageBarriers / bufferBarriers`（资源下拉、mip/layer/字节区间数字框、8 种布局下拉、访存掩码芯片）；非屏障命令显示访存明细并可在其前插入屏障。命令芯片左上角 `＋`、工具栏“＋ 新增屏障”、泳道头“＋ 队尾屏障”三种新增入口。
- **撤销/重做**：所有增删改、载入、修补都进入快照历史（上限 100 步），按钮或 `Ctrl/Cmd+Z`、`Ctrl+Shift+Z / Ctrl+Y`；输入框内不拦截原生撤销。
- **导入/导出**：`导入 JSON`（按钮或把 `.json` 拖进窗口，FileReader 读取；解析失败只报错不动当前数据）、`导出 JSON`（下载当前文档；修补后导出的文件可再导入并零风险）、报告页签可复制报告 JSON 与做“导出→导入往返校验”。
- **资源/信号量页签**：256 资源表（贴图按 `(mip,layer)` 子资源格显示最终布局色；缓冲显示字节数与堆绑定）、堆别名信息、每个时间线信号量的发信/等待序列、跨队列先后边清单、提交依赖图（按三队列分列，环上节点与边红色高亮）与完整死锁环横幅。
- 浅色/深色主题切换（记忆到 localStorage，默认跟随系统），1600×1000 工作台与 420px 手机宽度均无横向页面溢出（宽泳道在面板内横向滚动）。

## 引擎 API（`src/engine.js`，UMD：Node `require` / 浏览器 `globalThis.BarrierEngine`）

```js
const BE = require('./src/engine.js');
const report = BE.analyze(doc);          // 只读，不修改 doc
// report.ok                       无 error 级问题
// report.findings[]               全部问题（见下“问题码”），每条含 code/message/commandId/si/ci/ai/
//                                 queue/submissionId/resource/subresource/endpoints/chain/cycle/fixableInQueue/repair
// report.links[]                  供界面画风险连线：{id,findingId,kind,code,fromEp,toEp,fromSubKey,toSubKey,crossQueue}
// report.coveredChains[]          已闭合的同步链（上限 600 条，含 via 屏障/信号量）
// report.semaphoreGraph           {nodes,edges,semEdges,cycles:[{nodes,ids}],cycleNodes}
// report.semaphores[]             每个信号量的 signals/waits 明细
// report.layoutSnapshots[q]       每队列每个贴图子资源的最终 {layout,initialized}
// report.resources[] / report.counts / report.byCode / report.durationMs

const result = BE.repair(doc);          // 深拷贝后修补，不修改输入
// result.doc / result.repairedDoc     修补后文档（仅新增屏障命令，不删改原命令、不改次序）
// result.insertions[]                 {id,queue,si,targetCommandId,targetCmdKey,barrier}
// result.count                        插入条数（约定区间刺穿贪心的最少条数）
// result.intraClean                   队内五类风险是否清零
// result.residual[] / result.unfixable[]

BE.parseJSON(text)   // -> {doc,error}，永不抛异常
BE.toJSON(doc)       // 2 空格缩进 JSON 文本
BE.generateStress({commands:4000,resources:256,accesses:10000,seed}) // 确定性满额用例
BE.makeViolationsDoc() / BE.makeDeadlockDoc() / BE.makeBlankDoc()
BE.CONST             // QUEUES / CHAINS 偏序 / 合法阶段-访存表 / LAYOUTS / FINDING_META / REPAIR_CODES
```

浏览器内另有调试钩子 `window.BHV`（`getDoc()/getReport()/loadSample(key)/loadDoc(doc)/repair()/state`），可供自动化评审直接驱动。

## 校验语义落点（对照 convention.md）

1. **规模与资源模型**：固定三队列；命令 ≤4000、资源 ≤256、访存 ≤10000 的生成与统计；贴图 `mipLevels*arrayLayers ≤ 64` 且每个 `(mip,layer)` 独立维护布局/初始化状态；缓冲半开区间 `[offset,offset+size)`；同一 `heapId` 且物理区间 `[heapOffset, heapOffset+byteSize)` 相交的跨资源访问按 `ALIAS_OVERLAP` 判定（`byteSize/byteSizeHeap` 字段兼容样例）。
2. **阶段偏序与合法掩码**：三条链按约定建偏序（`TOP/BOTTOM` 共享端点，跨链内部阶段互不可比）；`ALL_GRAPHICS` 展开为图形链非首尾阶段，`ALL_COMMANDS` 按所在队列展开；阶段-访存组合严格按掩码表校验，`TOP/BOTTOM_OF_PIPE` 携带非空 accessMask 或屏障侧掩码与阶段不配对均报 `INVALID_STAGE_ACCESS`（定位到命令号/屏障 id）。
3. **执行依赖 vs 可用/可见**：
   - 屏障节点构成队列内 DAG：`eventStage ≤ B.srcStageMask` 建立“先前操作→屏障”边，`B.dstStageMask ≤ eventStage` 建立“屏障→后续操作”边；屏障间按 `exists d∈B1.dst, s∈B2.src, d≤s` 建链接，BigInt 位集传递闭包求链可达。
   - **WAR**：仅需执行依赖链闭合。
   - **RAW/WAW**：还要求写沿链到达某个 `Available` 屏障（覆盖该资源/区间、`srcStageMask` 覆盖写阶段、`srcAccessMask` 覆盖写访存；全局 `memoryBarriers` 对所有资源生效，`imageBarriers/bufferBarriers` 按子资源/区间包含判定），且存在同一屏障或经偏序衔接的后续 `Visible` 屏障（`dst` 侧对称）；可用闭包与可见位集相交即闭合，并给出断链原因（无执行链 / 写未可用 / 读未可见 / 链式衔接断裂）。
   - **布局转换**：逐子资源扫描；`oldLayout≠UNDEFINED` 且与当前布局不符报 `LAYOUT_MISMATCH`（屏障命令与命令声明 `layout` 两种来源都查）；`oldLayout=UNDEFINED` 或初始 `UNDEFINED` 标记未初始化，下次写之前的读报 `UNINITIALIZED_READ`（屏障不能初始化数据，该类不自动修补）。
4. **时间线信号量**：同一信号量发信值按文档顺序严格递增且 `> initialValue`，重复报 `SIGNAL_DUPLICATE`、降序报 `SIGNAL_DESCENDING`（定位到提交号，原始数据保留）；等待 `(sem,w)` 与所有 `s≥w` 的最小发信值匹配（列表顺序无关，支持等待提交排在发信之前），无匹配报 `SEMAPHORE_UNSATISFIED`；依赖图 = 信号量边（发信提交→等待提交）+ 同队列提交顺序边，DFS 提取全部去重环（上限 12），报 `SEMAPHORE_DEADLOCK` 并输出完整环路提交编号；环上跨队列内存对不再重复报竞态。跨队列 RAW/WAW 由信号量 `signal` 自动可用、`wait` 对 `≥wait.stage` 自动可见（支持经多个信号量边 + 同队列提交前缀/后缀的路径），WAR 有图路径即可。
5. **最少插入修补**：按队列命令顺序扫描分析结果，把每个**目标命令**的全部未解决队内 `RAW/WAW/WAR/LAYOUT_MISMATCH/ALIAS_OVERLAP` 合并为紧邻该命令之前的**唯一一条**屏障：阶段掩码取两端阶段并集、数据冲突取最小必要 `src/dstAccessMask` 并汇成一条全局 `memoryBarrier`，布局问题生成 `oldLayout=当前实际 → newLayout=声明/所需` 的逐子资源 `imageBarrier`；同提交内按位置降序 splice 保证索引有效；多轮复验收敛，插入数 ≤48 时再做逐条试删冗余消除。不删除/不修改已有屏障与命令次序；跨队列死锁、未满足信号量、输入非法、未初始化读明确标记为不可仅靠队内屏障修补。修补产物重新 `analyze` 对五类队内风险零残留，`JSON.stringify` 往返后结论一致。

## 问题码

`RAW_HAZARD / WAW_HAZARD / WAR_HAZARD / ALIAS_OVERLAP / LAYOUT_MISMATCH / UNINITIALIZED_READ / CROSS_QUEUE_UNSYNCED / SEMAPHORE_UNSATISFIED / SEMAPHORE_DEADLOCK`（语义风险）；`INVALID_STAGE_ACCESS / BAD_ENUM / SUBRESOURCE_OUT_OF_BOUNDS / BUFFER_RANGE_OUT_OF_BOUNDS / RESOURCE_SPEC_VIOLATION / UNKNOWN_RESOURCE / UNKNOWN_SEMAPHORE / UNKNOWN_HEAP / UNKNOWN_QUEUE / SIGNAL_BAD_VALUE / SIGNAL_DUPLICATE / SIGNAL_DESCENDING / DUPLICATE_COMMAND_ID`（输入校验，均带命令号或提交号与原因）。

## 性能

满额确定性用例（4000 命令 / 256 资源 / 10000 访存 / 约 175 提交，含随机屏障与大量冲突）在本机 Node v22 上 `analyze` 最佳约 **0.83–1.0s**（5 次中位约 1.0s，门槛 1.5s，`tests/engine.test.js` 断言最快一次 <1500ms）；浏览器内同源引擎对同一用例约 **0.73s**（页面测试实测）。样例级分析为毫秒级。实现要点：阶段偏序用 11 位位集、屏障链可达用 BigInt 位集闭包、事件跳位按事件缓存、冲突按资源/子资源键与区间扫描分组、连线/列表渲染设上限。

## 目录

| 路径 | 作用 |
| --- | --- |
| `index.html` | 构建产物，单文件离线页面（评测/双击直接用） |
| `src/engine.js` | 校验/分析/信号量图/死锁/修补/规模生成，UMD，Node 与浏览器共用 |
| `src/app.js` | 界面控制器：泳道、SVG 连线、风险列表、编辑器、历史、导入导出 |
| `src/styles.css` | 令牌化浅/深主题与响应式布局 |
| `src/page.template.html` | 页面骨架与占位符 |
| `src/samples.js` | 由 `tools/build-samples.js` 生成的三个内嵌样例 |
| `build.js` | 内联构建 `index.html` |
| `tests/engine.test.js` | 19 项引擎回归（真实样例黄金判定 + 规则 + 修补 + 性能） |
| `tests/page.test.js` | 9 项 Playwright 页面交互测试 |
| `tools/bench.mjs` / `analyze-cli.mjs` / `build-samples.js` | 基准 / CLI / 样例打包 |
| `samples/barrier-hazard-cases.zip` | 任务原始样例包（约定 + 3 用例，未改动） |
| `samples/cases/` | 解压后的约定与三个用例（测试夹具） |
