@echo off
REM RidgeRiceTalk Windows Electron 诊断脚本
REM 在完整 Windows 桌面会话中，使用 PowerShell 或双击运行本脚本，收集 ICU data 错误日志。

setlocal enabledelayedexpansion

set EXE_PATH=%~dp0..\release\win-unpacked\RidgeRiceTalk.exe
set LOG_FILE=%USERPROFILE%\Desktop\rrt-electron-log.txt
set ENABLE_LOGGING=1

echo RidgeRiceTalk Electron 诊断启动...
echo 可执行文件: %EXE_PATH%
echo 日志文件:   %LOG_FILE%
echo.

if not exist "%EXE_PATH%" (
    echo [错误] 未找到打包产物: %EXE_PATH%
    echo 请先运行: npm run build
    pause
    exit /b 1
)

echo [信息] 启动 RidgeRiceTalk.exe 并记录日志...
set ELECTRON_ENABLE_LOGGING=%ENABLE_LOGGING%
set ELECTRON_ENABLE_STACK_DUMPING=1
"%EXE_PATH%" --enable-logging --v=1 --no-sandbox > "%LOG_FILE%" 2>&1

echo.
echo [信息] 进程已退出。请检查日志文件: %LOG_FILE%
pause
