# AVC Slice Splicer

H.264 条带级无损拼接与排错网页。纯静态页面，无构建步骤、无后端、无第三方运行时依赖；所有解析、分组、改写与导出都在浏览器本地完成。

打开方式：直接用浏览器打开 `index.html`，或在该目录执行 `python3 -m http.server` 后访问。

## 能做什么

- **导入**：最多 4 路码流，合计 ≤ 64 MiB、≤ 200,000 个 NAL；支持 Annex B（3/4 字节起始码）与项目约定的 AVCC 容器（`AVCC` 魔数 + `u32be avcC_len` + `AVCDecoderConfigurationRecord` + 1/2/4 字节长度前缀 NAL）。
- **解析**：自行实现 NAL 分帧、`0x000003` 防竞争字节还原/重插、指数哥伦布读写、SPS/PPS（含 High Profile 缩放矩阵与 VUI）、SEI（Recovery Point）、切片头（至 `deblocking_filter_control`）完整解析。
- **分组**：按 ISO/IEC 14496-10 §7.4.1.2.4 合并多切片访问单元；按 §8.2.1 计算 `pic_order_cnt_type` 0/2 的 POC，含 `MaxPicOrderCntLsb` 半区间回绕与 `frame_num` 回绕，并按 IDR 分段给出显示序。
- **选段**：AU 表支持点击 / Shift 点击选择区间，按解码 AU 区间添加、排序、删除片段，支持撤销/重做（Ctrl+Z / Ctrl+Shift+Z）。
- **校验**：入点必须是 IDR AU 或紧随 Recovery Point SEI 的全 I 条带 AU；检出不可解前置（RASL）与悬空尾 B 帧，可自动裁剪并记录，否则拒绝并列出 AU；参考链断裂（`frame_num` 断层）直接拒绝并标出 AU 与 `frame_num`。
- **无损改写**：
  - SPS/PPS 编号冲突消解（去编号后语义相同即复用；冲突取最小未用编号），同步改写 PPS 与条带头 `pic_parameter_set_id`。
  - 相邻 IDR 的 `idr_pic_id` 冲突按 `(prev == 0 ? 1 : 0)` 改写。
  - CABAC 条带：重写头后在条带头末尾补 1 位对齐，slice_data 字节原样保留；CAVLC 条带：slice_data 与 trailing bits 整体按位平移。两种路径重新插入防竞争字节。
- **导出**：Annex B（4 字节起始码、IDR 前输出引用到的 SPS/PPS）或 AVCC（去重后的参数集写入 `avcC`，主体移除 SPS/PPS），附带审计 JSON。
- **核对**：导出后立即重新解析输出码流，校验参数集编号唯一、引用完整、相邻 IDR 不同号、参考链连续、无可解前置/悬空 B 帧，并逐 AU 比对属性与审计记录。
- **错误定位**：坏流或缺失参数集时指出流名、NAL 序号与字节偏移，并保留已载入的其它码流与片段。
- **性能**：满额 200,000 NAL / 38 MB 在浏览器中约 1.7 s 载入、1.3 s 导出并完成重导核对，满足 5 秒预算；AU 表超过 400 行自动虚拟滚动。

## 审计 JSON

```json
{
  "format": "annexb",
  "sps_remap":   [{ "stream": "a.h264", "old_id": 0, "new_id": 0 }],
  "pps_remap":   [{ "stream": "b.h264", "old_id": 0, "new_id": 1, "new_sps_id": 1 }],
  "rewritten_idrs": [{ "output_au": 8, "old_idr_pic_id": 0, "new_idr_pic_id": 1, "slice_count": 2 }],
  "pruned_aus":  [{ "clip_index": 0, "source_au": 3, "reason": "dangling_b", "poc": 6 }],
  "output_aus":  [{ "index": 0, "is_idr": true, "slice_count": 2, "pps_id": 0, "frame_num": 0, "idr_pic_id": 0, "poc": 0 }],
  "output_au_sources": [{ "index": 0, "stream": "a.h264", "source_au": 0, "sps_id": 0 }]
}
```

`output_au_sources` 为附加溯源字段；其余字段严格遵循约定。

## 目录

```
index.html        页面（三栏：码流/片段 · AU 表 · 导出与结果）
css/style.css     深/浅色主题、响应式布局
js/bitstream.js   EPB、位读写、指数哥伦布
js/parser.js      SPS/PPS/SEI/切片头解析与 span 重写
js/demux.js       Annex B / AVCC 解封装（含偏移）
js/model.js       AU 分组、POC、显示序、子集校验
js/exporter.js    校验规划、编号重映射、位级重写、导出与审计
js/verify.js      重导零冲突核对
js/samples.js     内嵌 samples/avc-slice-cases.zip 的样例
js/store.js       状态与撤销/重做
js/ui.js          交互与渲染
tests/            Node 测试与 Playwright 冒烟脚本
```

## 测试

```bash
node tests/run-all.js        # 核心 / 规划 / 导出 / 样例与性能
node tests/ui-smoke.js       # 浏览器冒烟（需本机 Playwright 与 Chromium）
```

测试覆盖：EPB 往返、指数哥伦布、Annex B/AVCC 解封装与错误偏移、多切片 AU、AU 边界规则、POC 0/2 回绕、显示序、入点/裁剪/参考链校验、编号冲突重映射、相邻 IDR 改写、CABAC 与 CAVLC 位级保真、AVCC 导出、审计字段、重导零冲突，以及 190k NAL 性能预算。
