@echo off
chcp 65001 >nul
title BiliLocalSub Local ASR Server
setlocal

set "PYTHONUTF8=1"
set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

if not defined MODELSCOPE_CACHE if exist "E:\VoxCPM\cache\modelscope" set "MODELSCOPE_CACHE=E:\VoxCPM\cache\modelscope"
if not defined HF_HOME if exist "E:\VoxCPM\cache\huggingface" set "HF_HOME=E:\VoxCPM\cache\huggingface"

set "PY_EXE="
if defined BILI_ASR_PYTHON if exist "%BILI_ASR_PYTHON%" set "PY_EXE=%BILI_ASR_PYTHON%"
if not defined PY_EXE if exist "%SCRIPT_DIR%\.venv\Scripts\python.exe" set "PY_EXE=%SCRIPT_DIR%\.venv\Scripts\python.exe"
if not defined PY_EXE if exist "E:\VoxCPM\.venv\Scripts\python.exe" set "PY_EXE=E:\VoxCPM\.venv\Scripts\python.exe"
if not defined PY_EXE set "PY_EXE=python"

echo ========================================================
echo   BiliLocalSub - Local GPU ASR Server (RTX / CUDA)
echo   URL    : http://127.0.0.1:18765
echo   Python : %PY_EXE%
echo   VRAM   : Lazy load, auto-unload after 3 min idle
echo   Notice : Keep this window open while using extension
echo ========================================================
echo.

"%PY_EXE%" "%SCRIPT_DIR%\asr_server.py"
echo.
echo [INFO] Server stopped.
pause
