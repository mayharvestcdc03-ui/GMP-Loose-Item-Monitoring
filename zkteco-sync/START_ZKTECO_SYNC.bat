@echo off
title MHC ZKTeco uFace800 -> Supabase Live Sync
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js is not installed. Download LTS from https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\zkteco-js" (
  echo [SETUP] Installing zkteco-js dependency (first run only)...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check internet connection.
    pause
    exit /b 1
  )
)

echo.
echo ================================================================
echo  May Harvest Corporation - ZKTeco uFace800 Live Cloud Sync
echo ================================================================
echo  Edit zkteco-config.json if you want to change the default IP.
echo.
set /p OVERRIDE_IP="Enter uFace800 IP (press Enter to use zkteco-config.json): "
if "%OVERRIDE_IP%"=="" (
  node zkteco-uface800-sync.js
) else (
  node zkteco-uface800-sync.js --ip "%OVERRIDE_IP%"
)
pause
