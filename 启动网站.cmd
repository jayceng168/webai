@echo off
setlocal EnableExtensions
chcp 65001 >nul
title 名侦探AI 本地网站

rem 无论从哪个工作目录双击或调用，都以本文件所在目录为项目根目录。
set "ROOT=%~dp0"

where node >nul 2>nul
if errorlevel 1 goto :no_node

pushd "%ROOT%"
node "%~dp0scripts\start-local.mjs" %*
set "CODE=%ERRORLEVEL%"
popd

if not "%CODE%"=="0" (
  echo.
  echo 启动未成功，请查看上面的提示。
  pause
)
exit /b %CODE%

:no_node
echo.
echo 未找到 Node.js。
echo 请先安装 Node.js 22.12 或更高版本（https://nodejs.org/），
echo 然后重新双击本文件。
echo.
pause
exit /b 1
