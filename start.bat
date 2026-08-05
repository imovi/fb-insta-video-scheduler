@echo off
setlocal
title FB Reels Scheduler
cd /d "%~dp0"

echo ==========================================
echo   FB Reels Scheduler
echo ==========================================
echo.

REM ---- Node installed? ----
where node >nul 2>nul
if errorlevel 1 (
  echo [X] Node.js pawa jaynai.
  echo     https://nodejs.org theke Node 20+ install koro, tarpor abar chalao.
  echo.
  pause
  exit /b 1
)

for /f "delims=" %%v in ('node -v') do set NODEVER=%%v
echo [ok] Node %NODEVER%

REM ---- .env ache? ----
if not exist ".env" (
  if exist ".env.example" (
    echo [!] .env nai - .env.example theke copy kora holo.
    copy /y ".env.example" ".env" >nul
    echo     Token bosate dashboard-er "Change token" button use koro.
  ) else (
    echo [!] .env nai. Dashboard theke token bosano jabe.
  )
)

REM ---- Dependencies ----
if not exist "node_modules" (
  echo [..] node_modules nai - npm install cholche, ektu somoy lagbe...
  call npm install
  if errorlevel 1 (
    echo.
    echo [X] npm install fail korlo. Upore error dekho.
    pause
    exit /b 1
  )
) else (
  echo [ok] Dependencies ready
)

REM ---- Browser khulbe 3 second por ----
start "" cmd /c "timeout /t 3 /nobreak >nul & start "" http://localhost:3000"

echo.
echo [..] Server start hocche - http://localhost:3000
echo      Bondho korte: ei window-e Ctrl+C, othoba window close.
echo.

node server\index.js

echo.
echo Server bondho hoye gelo.
pause
