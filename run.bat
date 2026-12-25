@echo off
setlocal
cd /d "%~dp0"

if not defined HOST set HOST=127.0.0.1
if not defined PORT set PORT=8000

if not exist ".venv" (
    echo [StemLab RX] Creating Python virtual environment...
    python -m venv .venv
    .venv\Scripts\pip install --upgrade pip
    .venv\Scripts\pip install -r requirements.txt
)

echo [StemLab RX] Starting server at http://%HOST%:%PORT%
.venv\Scripts\uvicorn backend.app:app --host %HOST% --port %PORT%
