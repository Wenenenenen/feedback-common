#!/usr/bin/env bash
# 一键浏览器 E2E：在仓库根起静态服务（端口可由 PORT 覆盖），跑完 tests/browser-smoke.cjs 后关闭。
# 依赖：node >= 18、可被 require 到的 playwright（脚本会尝试全局 nvm 路径与 NODE_PATH），
# 以及本机缓存的 Chromium（或用 PLAYWRIGHT_MODULE / PW_EXECUTABLE 覆盖）。
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-26510}"
URL="http://127.0.0.1:${PORT}/index.html"

python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 &
SRV_PID=$!
trap 'kill "$SRV_PID" 2>/dev/null || true' EXIT

for i in $(seq 1 30); do
  if curl -s -o /dev/null "$URL"; then break; fi
  sleep 0.2
done

QA_URL="$URL" node tests/browser-smoke.cjs
