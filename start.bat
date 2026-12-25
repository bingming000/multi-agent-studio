@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 Multi-Agent Studio (多模型主从指挥台)...
start "" http://127.0.0.1:3890
"G:\AI\tools\nodejs\node.exe" server.js
pause
