@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 지하길 로컬 서버: http://localhost:8000  (끄려면 이 창을 닫으세요)
start "" http://localhost:8000
python -m http.server 8000
if errorlevel 1 py -m http.server 8000
pause
