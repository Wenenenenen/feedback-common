#!/usr/bin/env bash
# 一键自检：Python 精确参考、JS 移植、两者随机差分。
# 不需要浏览器；浏览器端到端另见 tests/run_e2e.sh。
set -euo pipefail
cd "$(dirname "$0")/.."

echo "================ 样例：Python 参考实现 ================"
python3 -I src/py/opacity_tree.py export samples/opacity-microtriangles.json

echo
echo "================ 样例 + 蛮力 + 随机差分（Node） ================"
node tests/differential.mjs
