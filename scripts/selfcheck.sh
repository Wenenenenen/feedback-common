#!/usr/bin/env bash
# 离线自检：JS 语法 + Node 核心测试（含与 Python Fraction 黄金 WAV 逐字节一致）
set -euo pipefail
cd "$(dirname "$0")/.."

node --check js/hum-core.js
node --check js/zipio.js
node --check js/app.js
node --test tests/hum-core.test.cjs

echo
echo 'Self-check passed.'
