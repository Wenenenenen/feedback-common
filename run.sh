#!/usr/bin/env bash
# Launch the RF64 marker reel local service.
set -euo pipefail
cd "$(dirname "$0")"
export REEL_ROOT="${REEL_ROOT:-$HOME}"
export REEL_PORT="${REEL_PORT:-8841}"
exec python3 -I app/server.py
