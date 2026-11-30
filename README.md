# MKV 无损裁切核对台

纯前端的 Matroska 无损裁切与索引核对工具。自行实现 EBML/Matroska 读写，不依赖 ffmpeg、mkvmerge 或任何现成 MKV 库。

## 运行

```bash
# 任意静态服务器即可（浏览器不允许 file:// 下 fetch，本工具只用 <script>，也可直接打开）
python3 -m http.server 8080
# 然后访问 http://127.0.0.1:8080/
```

> 界面全部逻辑通过 `<script>` 加载，`file://` 直接打开 `index.html` 也能使用；本地服务器仅为方便。

## 功能

- **读取**：解析 1–4 字节元素 ID（最短编码校验）与 1–8 字节 Size VINT，构建带字节偏移的元素树。
- **四种 lacing**：无 lacing、Xiph、固定长度、EBML 差值，支持有符号 16 位簇内相对时间。
- **无损裁切**：按勾选轨道与 `[t0, t1)` 纳秒区间导出，回溯至不晚于 `t0 - SeekPreRoll` 的最近关键帧。
- **引用闭包**：保留 `BlockGroup` 的 `ReferenceBlock` 引用链，悬空引用报错。
- **元数据保留**：`CodecDelay`、`SeekPreRoll`、`DiscardPadding`（跨 t1 的音频末帧自动调整）。
- **音频重打包**：`none / xiph / fixed / ebml`，每块 1–8 帧；只合并相邻、无引用、无 DiscardPadding 且间隔等于 DefaultDuration 的帧，载荷字节不变。
- **分簇**：相对时间戳超出 `[-32768, 32767]` 或跨度超过 5000 刻时开新簇。
- **索引重写**：Segment 相对 `SeekHead`（Info/Tracks/Cues）与逐关键帧 `Cues`，迭代收敛变长 VINT 偏移。
- **界面**：元素树（偏移/长度/值）、Cues 字节核对、导出再导入核验、时间轴可视化、撤销/重做。
- **错误报告**：`{ code, byteOffset, elementId, message }`，失败时保留原文件与编辑状态。

## 目录

```
index.html          界面
styles.css          样式
src/ebml.js         VINT / 元素头 / 整数浮点编解码 / 错误模型
src/matroska.js     解析器：元素树、lacing、引用、Cues/SeekHead 校验
src/export.js       裁切计划、引用闭包、重打包、分簇、写出与偏移收敛
src/edit-state.js   编辑状态与撤销/重做
src/app.js          界面控制器
tools/generate.js   合成测试样例（含 200k 帧压力样例）
tests/run.js        核心测试（Node）
```

## 测试

```bash
# 生成测试样例（--big 额外生成 8 轨 20 万帧、约 75 MiB 压力样例）
node tools/generate.js tests/generated --big

# 运行核心测试（含满额性能与导出再导入全量核对）
node --max-old-space-size=4096 tests/run.js
```

性能参考（WSL2，Node 22）：20 万帧 / 75 MiB 样例解析约 0.4 s，导出约 1.0 s，导出后再解析约 0.5 s。

## 约定

完整规范见 `samples/cases/convention.md`。
