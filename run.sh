#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Bind strictly to localhost (127.0.0.1) by default for security on shared Wi-Fi/LAN.
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"

if [ ! -d ".venv" ]; then
  echo "[StemLab RX] Creating Python virtual environment..."
  python3 -m venv .venv
  ./.venv/bin/pip install --upgrade pip
  ./.venv/bin/pip install -r requirements.txt
fi

echo "[StemLab RX] Starting server at http://${HOST}:${PORT}"
exec ./.venv/bin/uvicorn backend.app:app --host "$HOST" --port "$PORT"
