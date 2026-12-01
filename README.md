# 游戏资源包热更 · 原地补丁空间核对台

在“机器只够留原包 + 一块备用区”的约束下，对等长 4KiB 块资源包做原地热更的
计划生成、可中断演练与崩溃恢复。全部算法自研，不调用任何补丁工具。

## 约束与保证

- 块大小固定 4096 字节，包等长，最多 16384 块。
- 块分类：
  - 同位置内容未变 → `keep`（不动）；
  - 其余在旧包中找内容完全相同的块，**取最小块号** → `copy`；
  - 旧包没有同内容块 → `literal`（字面内容随计划携带）。
- 机器模型只有：当前包（磁盘）、一块备用区、只存元数据的进度日志。
- 四类独立持久动作，任意两步之间都可停机：
  写备用块 → 记 SPILL；写目标 → 记 WROTE；记进度（日志追加）；释放备用区 → 记 RELEASED。
- 复制前先哈希源块，**绝不读取已被改写的旧源**；复制成环时用单备用区旋转拆解。
- 进度日志是哈希链（每条记录含前驱摘要与自身摘要），不含任何块内容。
- 计划带旧包/新包整体 SHA-256 与计划自摘要；旧版不符、计划或日志截断/篡改一律拒绝，
  且拒绝时不改动当前项目。
- “目标已写但还没记进度”能自动补记；导出成品逐字节等于新版（含整体 SHA-256 校验）。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `src/crypto.js` | SHA-256、规范化 JSON、base64、字节工具 |
| `src/plan.js` | 计划生成与校验（keep/copy/literal、最小块号规则） |
| `src/scheduler.js` | 引用计数调度 + 成环检测与单备用区拆环 |
| `src/machine.js` | 磁盘/备用区/日志机器模型与读写审计 |
| `src/engine.js` | 持久动作、崩溃注入、哈希链日志、恢复对账、补记、终检 |
| `src/bundle.js` | IAP1 现场容器（成员哈希 + 总长 + 整体 SHA-256） |
| `web/` | 网页模板与应用控制器 |
| `tools/cli.mjs` | 命令行演练器 |
| `tools/build-web.mjs` | 把模块打包成自包含 `dist/index.html` |
| `test/run-tests.mjs` | 24 项引擎/容器/性质测试 |
| `test/browser-e2e.mjs` | 16 项真实浏览器端到端测试 |

## 快速开始

```bash
# 引擎与容器测试（含 30 组随机包、每个物理动作边界掉电恢复、双环、截断/篡改拒绝）
node test/run-tests.mjs

# 构建自包含网页到 dist/index.html
node tools/build-web.mjs

# 命令行端到端：对样本在每个掉电边界做“崩溃 → 新实例恢复 → 逐字节核对”
node tools/cli.mjs demo samples/depot-old.bin samples/depot-new.bin /tmp/iap-demo

# 单独生成计划 / 执行 / 指定动作掉电 / 凭现场包跨进程续跑
node tools/cli.mjs plan   samples/depot-old.bin samples/depot-new.bin /tmp/p/plan.json
node tools/cli.mjs run    samples/depot-old.bin /tmp/p/plan.json /tmp/p/out.bin
node tools/cli.mjs run    samples/depot-old.bin /tmp/p/plan.json /tmp/p/c.bin --crash-at 2
node tools/cli.mjs resume /tmp/p/c.crash.iap1 /tmp/p/plan.json /tmp/p/resumed.bin
```

浏览器测试（需要 Playwright）：

```bash
PLAYWRIGHT_PATH=$(npm root -g)/playwright node test/browser-e2e.mjs
```

## 网页功能

- 上传旧包/新包生成计划，展示块依赖、复制环、调度时间线、当前包块视图与哈希链日志。
- 单步执行、自动执行、在任意物理动作后“模拟掉电”。
- 导出 IAP1 现场包；在新页面（或新进程）仅凭现场包对账后续跑。
- 完成后导出成品包，网页侧再做一次逐字节比对。

## IAP1 现场容器布局

```
magic "IAP1" | version | memberCount
重复成员： id | length | sha256(32B) | payload
尾部： payloadLength(u32) | payloadSha256(32B)
```

成员：1=plan.json，2=disk.bin，3=spare.bin（可空），4=log.jsonl。
任何截断都会在长度字段、成员哈希或整体哈希处被检测到并拒绝。
