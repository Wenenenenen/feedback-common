# 场馆图文回放台 · Venue Page Reel

场馆图文播出记录的**纯网页回放与核查工具**。接收记录混着 8 个频道，地址码字与行数据
可能带坏字节；本工具按 `samples/venue-pages.json` 中的《约定》自研纠错与回放状态机，
支持最多 12 万条记录的导入、时间拖看、频道/页选择、格子最后写入包号查询、丢包原因
核查与当前页字符下载。**不使用任何现成图文（Teletext/CEA-608）解码器，无第三方
运行时依赖、无构建步骤、数据不出浏览器。**

## 运行

```bash
npm run serve          # http://localhost:8137 （node tools/serve.mjs [port]）
```

打开后会自动经 `fetch` 加载 `samples/venue-pages.json`（2 条规格样例）。也可以：

- 点右上角「导入 venue-pages.json」选择任意符合格式的 JSON（最多 12 万条）；
- 直接把 JSON 文件拖进页面；
- 通过自动化 API 注入：`window.VenueReelApp.loadData(json)`。

> 直接用 `file://` 双击打开 `index.html` 时，浏览器会拦截对 `samples/` 的 fetch，
> 页面会提示改用导入按钮或 `npm run serve`（经典脚本本身在 file:// 下可运行）。

## 测试与自检

```bash
npm test               # 10 个 Node 测试（规格锚点 / 纠错穷举 / 门控 / 隔离 / 一致性 / 12 万性能）
node tools/gen-fixture.js            # 生成 12 万条仿真夹具到 /tmp/venue-pages-generated.json
npm run check:browser  # Playwright 真实浏览器 35 项端到端检查（自动起服务、注入 12 万条、截图）
```

本机实测（WSL2 / Node 22 / 全局 Playwright 1.65 + Chromium）：

| 指标 | 实测 |
| --- | --- |
| 12 万条 `prepareDataset`（排序+纠错+480 万字节门控+全量顺播探针） | ≈ 0.4–0.6 s |
| 30 次随机时间跳看（含后退重放） | ≈ 0.2 s |
| 浏览器内导入 12 万条（含 JSON 解析/编译/首演） | ≈ 2.1 s |
| 浏览器内 14 次跳看 vs 独立 `replayTo` 前缀逐格比对 | 全部一致，单次 seek ≤ 40 ms |

## 实现的协议语义（与 samples/venue-pages.json《约定》逐条对应）

1. **频道与页存储**：`m ∈ 0..7`；每频道独立维护「当前页」，每个页号保存一份
   24 行 × 40 列字符网格，以及每格的「最后写入包号」（`-1`/空 表示无）。
2. **地址纠错**：`page`/`row` 各含两个码字，**先高半字节**；以数据自带
   `codebook`（16 项，两两汉明距离 ≥ 4）的**下标**还原半字节，合成地址
   `(hi<<4)|lo`（页号 0–255，界面同时显示两位十六进制与十进制；行号合法 0–23）。
   收到的码字与码表项汉明距离 ≤ 1 且唯一命中时纠正（距离 1 记为单比特纠正并列入
   「纠错记录」）；距离 ≥ 2、无法唯一命中、码字越界、字段结构错误时，
   **整包丢弃**，原因与明细进「丢包原因」面板。
3. **行数据奇校验门控**：`hex` 必须是恰好 80 个十六进制字符（40 字节）。逐字节
   做含最高位的奇校验（popcount 为奇数）：
   - 校验**失败**的字节**不覆盖**对应格子——旧字符与旧包号原样保留（这正是坏字节
     不会擦掉旧页正确字的关键）；
   - 校验通过取低 7 位：`32..126` 直接显示，其余归一为空格（该字节仍算一次写入，
     包号更新为本包）。
4. **清页标记**：`erase: true` 的页地址包只清空**本频道、page 字段解码出的目标页**
   （24×40 全部置空格、所有格包号置空），不影响其他频道或同频道其他页。
   不带 `erase` 的页包只切换当前页，旧页内容保留。
5. **时间与顺序**：记录按 `(ms, 原文件下标)` 排序演算；**包号 = 原 `records`
   数组下标，从 0 起**；时间查询包含所有 `ms ≤ T` 的记录（含等时刻），同毫秒按
   文件顺序。时间轴拖看、精确 ms 输入、上一/下一时刻、播放都走同一个状态机：
   前进用增量 `applyEvent`，向后跳看用 `replayTo(k)` 整体重放前缀，二者共用
   同一 apply 路径，因此**跳看结果与顺播严格一致**（有逐格等价测试与浏览器比对）。
6. **空页**：从未写入或清页后的页呈现为 24×40 空格，所有格最后写入包号为空；
   页号输入框可直接跳转任意 0–255 页（十进制，或 `0x41` / 两位十六进制）。

## 界面功能

- **时间拖看**：毫秒滑块（带已演算进度填充）、精确 ms 输入、⏮ 开头 / ◀ 上一时刻 /
  ▶ 播放（0.5–16× 速度，空格快捷键）/ 下一时刻 / ⏭ 结尾。
- **频道选择**：8 个频道页签，显示各频道当前页（`P41` 形式）与记录数；各频道的
  固定查看页选择互相独立，切回旧页内容不变。
- **页号选择**：下拉列出当前时刻该频道已知的全部页（标注「当前」），可直接输入
  页号跳转，「恢复跟随」回到按时间演算的当前页。
- **点格核查**：点击 24×40 网格任一格，侧栏/检查条显示行、列（均从 0 起）、
  字符与码位（空格显示 U+0020）、**最后写入包号 `#n`** 及其 ms/频道/行；
  可一键「定位该包时刻」。方向键可在格间移动。
- **丢包原因**：按包号列出全部丢弃包（静态结构/纠错类 + 顺播探针得到的运行期类
  `row-no-current-page`），含原因码、中文说明、JSON 明细；支持原因筛选与包号
  精确查找；点击任意行跳转到该包时刻并切到对应频道。
- **纠错记录**：列出所有发生地址单比特纠正的包及「原始码字 → 半字节/码表值」明细。
- **统计/说明**：总量、时间跨度、成功/丢弃、纠正处数、奇校验跳过字节数、写入字节数、
  丢包原因分布与规则说明。
- **下载当前页字符**：把当前所见频道/页/时刻的 24 行 × 40 列原文（每行恰好 40 字符、
  空格保留、`\n` 连接）下载为 `venue-m{频道}-p{页HEX}-t{ms}.txt`；另有「复制本页文本」。
- **导入**：按钮 / 拖拽 / `VenueReelApp.loadData`；编译失败保留当前已加载数据并
  显示错误，不白屏。

## 目录结构

```
index.html              界面骨架（中文，无外部资源）
css/style.css           深色播出控制台主题、24×40 网格、响应式
js/engine.js            无 DOM 引擎：码表纠错、hex 奇校验门控、编译排序、
                        状态机/Session、跳看重放、视图与导出文本（浏览器全局
                        window.VenueReel；Node 可 require）
js/app.js               DOM 控制器：加载/拖拽、时间轴与播放、频道页选择、
                        网格 diff 渲染、格检查、丢包/纠错/统计、下载复制、
                        自动化 API window.VenueReelApp
tools/serve.mjs         零依赖静态服务器（默认 8137）
tools/gen-fixture.js    确定性 12 万条仿真夹具生成器（含全部异常类别），
                        既可 CLI 也可被测试 require
test/engine.test.js     node:test 语义与一致性/性能测试（10 项）
test/browser-check.mjs  Playwright 端到端检查（35 项，自启服务）
samples/venue-pages.json  任务规格《约定》+ codebook + 2 条锚点记录（保持原样）
```

## 自动化 / 评测钩子

页面暴露稳定 API（`test/browser-check.mjs` 即基于它与真实 DOM 双重验证）：

```js
window.VenueReel                 // 引擎纯函数：prepareDataset / createSession /
                                 // replayTo / boundaryAtTime / resolveView / pageToText ...
window.VenueReelApp.loadData(json)      // 直接导入数据对象
window.VenueReelApp.seekTime(ms)        // 拖看（同步），返回快照
window.VenueReelApp.setChannel(0)
window.VenueReelApp.selectPage(65)      // null = 跟随当前页
window.VenueReelApp.getSnapshot()       // { rows: string[24], lastPkt: number|null[24][40],
                                        //   channel, currentPage, viewPagePinned, stats, drops ... }
window.VenueReelApp.clickCell(r, c)
window.VenueReelApp.getDrops()
window.VenueReelApp.downloadCurrentPage()
```

关键 DOM 钩子：`#timeSlider[data-testid=time-slider]`、`#timeInput`、
`#channelTabs .ch-btn[data-channel]`、`#pageSelect`、`#pageInput`、
`#playBtn`、`#downloadBtn`、`#fileInput`、`#grid .cell[data-r][data-c][data-pkt]`、
`#cell-inspector`、`#dropList .drop-row[data-pkt]`、`#dropBadge`。

## 设计取舍

- 引擎用 `Uint8Array(960)` 存字符码（初值 32）、`Int32Array(960)` 存最后包号
  （初值 -1），页按 `Map<pageId, page>` 懒创建；12 万条全量状态内存占用很小。
- 跳看一致性不靠快照缓存，而靠「同一 applyEvent + 前缀折叠」的纯函数基准
  `replayTo`；Session 前进增量、后退重放，两条路径在测试中逐格比对。
- 网格 960 个按钮只建一次，渲染时按 `字符码+包号` 签名 diff，播放/拖看不重建节点。
- 所有解码（码表纠错、奇校验、半字节合成、文本导出）均为本仓库自研代码。
