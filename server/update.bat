@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [1/3] Stopping FamilyCloud server...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }"
echo [2/3] Installing components (photos, HEIC, AI sorter)...
.venv\Scripts\python.exe -m pip install -r requirements.txt -q --disable-pip-version-check
if errorlevel 1 (
  echo ERROR: components were not installed. Check the internet connection.
  pause
  exit /b 1
)
where ffmpeg >nul 2>&1
if errorlevel 1 if not exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe" (
  echo [2b] Installing ffmpeg for video previews...
  winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements --silent
)
echo [3/3] Starting server...
start "FamilyCloud" /min "%~dp0start.bat"
timeout /t 5 >nul
start "" http://127.0.0.1:8080
echo Done! FamilyCloud is updated.
timeout /t 5 >nul
