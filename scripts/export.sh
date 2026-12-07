#!/usr/bin/env bash
# 用 Python 精确参考实现导出分类树 JSON。
# 用法：./scripts/export.sh <输入.json> [输出.json]
set -euo pipefail
cd "$(dirname "$0")/.."
IN="${1:?用法: ./scripts/export.sh <输入.json> [输出.json]}"
OUT="${2:-}"
if [ -n "$OUT" ]; then
  exec python3 -I src/py/opacity_tree.py export "$IN" --out "$OUT"
fi
exec python3 -I src/py/opacity_tree.py export "$IN"
