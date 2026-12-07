#!/usr/bin/env bash
# 全部自检：纯求解差分、页内求解器等价、UI 交互、导出往返。
set -euo pipefail
cd "$(dirname "$0")"
node dev/diff-test.mjs            # 4,000 份随机文档：快解 vs 独立朴素参考实现
node dev/page/build.mjs --dev     # 开发构建（带只读测试钩子）
node dev/equiv-test.mjs           # 300 份随机文档：页内求解器 vs dev 求解器
node dev/func-test.mjs            # 容差、换帧、预览、缩放、导出数据
node dev/export-roundtrip.mjs     # Base64 → base64 -d → PGM 字节级比对
