@echo off
title Image2 Local Proxy
cd /d "%~dp0"
echo Image2 local proxy starting...
echo.
echo Open this URL in your browser:
echo http://127.0.0.1:8765/
echo.
echo Keep this window open while using the page.
echo.
node "%~dp0server.mjs"
pause
