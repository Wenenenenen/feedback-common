#!/usr/bin/env bash
# 端到端测试：无头 Chrome 打开页面，检查核心不变量与交互。
#
# 环境为 WSL NAT + Hyper-V 防火墙：WSL 收不到 Windows 方向的入站连接，
# 因此由 Windows 桥接（tests/cdp-bridge.ps1）主动连出到 WSL 中继
# （tests/cdp-relay.mjs），Chrome 的 DevTools 端口再经中继暴露给 Node。
set -euo pipefail
cd "$(dirname "$0")/.."

CHROME="/mnt/c/Program Files/Google/Chrome/Application/chrome.exe"
PS="/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
DEBUG_PORT="${DEBUG_PORT:-9240}"
FRONT_PORT="${FRONT_PORT:-9320}"
MANAGER_PORT="${MANAGER_PORT:-9321}"
DATA_PORT="${DATA_PORT:-9322}"
APP_PORT="${APP_PORT:-8010}"
WSL_IP=$(ip -4 addr show eth0 | grep -oP '(?<=inet\s)\d+(\.\d+){3}')
PROFILE_DIR="C:\\temp\\cdp-e2e-omt-$$"

cleanup() {
  "$PS" -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { \$_.CommandLine -like '*cdp-bridge.ps1*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" 2>/dev/null || true
  "/mnt/c/Windows/System32/taskkill.exe" //F //IM chrome.exe 2>/dev/null | head -1 || true
  [ -n "${RELAY_PID:-}" ] && kill "$RELAY_PID" 2>/dev/null || true
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null || true
}
trap cleanup EXIT

cp tests/cdp-bridge.ps1 /mnt/c/temp/cdp-bridge.ps1
mkdir -p /mnt/c/temp

python3 -I src/py/server.py --port "$APP_PORT" >/tmp/omt-server.log 2>&1 &
SERVER_PID=$!

FRONT_PORT=$FRONT_PORT MANAGER_PORT=$MANAGER_PORT DATA_PORT=$DATA_PORT \
  node tests/cdp-relay.mjs >/tmp/omt-relay.log 2>&1 &
RELAY_PID=$!
sleep 1

"$CHROME" --headless=new --disable-gpu --no-sandbox \
  "--remote-debugging-port=$DEBUG_PORT" "--user-data-dir=$PROFILE_DIR" \
  about:blank >/tmp/omt-chrome.log 2>&1 &
sleep 4

"$PS" -NoProfile -Command "Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','C:\temp\cdp-bridge.ps1','-WslIp','$WSL_IP','-ManagerPort','$MANAGER_PORT','-DataPort','$DATA_PORT','-ChromeHost','127.0.0.1','-ChromePort','$DEBUG_PORT') -WindowStyle Hidden"
sleep 4

curl -s --max-time 8 "http://127.0.0.1:$FRONT_PORT/json/version" >/dev/null || {
  echo "中继前端不可达"; cat /tmp/omt-relay.log; exit 1;
}

node tests/e2e.mjs "http://127.0.0.1:$FRONT_PORT" "http://localhost:$APP_PORT/"
