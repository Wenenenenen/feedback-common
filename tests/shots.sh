#!/usr/bin/env bash
# 截图留档：默认态、选中节点、浅色、窄屏（需先运行 tests/run_e2e.sh 的同款编排或手动起 Chrome）。
# 用法：bash tests/shots.sh [CDP 中继地址] [页面地址]
set -euo pipefail
cd "$(dirname "$0")/.."
node tests/shots.mjs "${1:-http://127.0.0.1:9330}" "${2:-http://localhost:8010/}" /tmp/omt
