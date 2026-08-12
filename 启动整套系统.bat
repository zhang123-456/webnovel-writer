@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Webnovel Writer - Unified Launcher

rem Defaults. The first argument overrides PROJECT_DIR; the second overrides PORT.
set "APP_DIR=%~dp0webnovel-writer"
set "PROJECT_DIR=%~dp0demo"
set "PORT=8765"

if not "%~1"=="" set "PROJECT_DIR=%~f1"
if not "%~2"=="" set "PORT=%~2"

echo ============================================================
echo   Webnovel Writer - Unified Launcher
echo ============================================================
echo App:     %APP_DIR%
echo Project: %PROJECT_DIR%
echo URL:     http://127.0.0.1:%PORT%/writer
echo.
echo Usage: "%~nx0" [project-directory] [port]
echo You can also drag a project directory onto this BAT file.
echo.

if not exist "%APP_DIR%\package.json" (
    echo [ERROR] App directory not found: %APP_DIR%
    echo Keep this BAT file next to the webnovel-writer directory.
    goto :failed
)

if not exist "%PROJECT_DIR%" (
    echo [ERROR] Project directory not found: %PROJECT_DIR%
    goto :failed
)

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js was not found. Install Node.js 22 or newer.
    goto :failed
)

where npm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] npm was not found.
    goto :failed
)

for /f "tokens=1 delims=." %%V in ('node --version') do set "NODE_MAJOR=%%V"
set "NODE_MAJOR=!NODE_MAJOR:v=!"
if not defined NODE_MAJOR (
    echo [ERROR] Could not read the Node.js version.
    goto :failed
)
if !NODE_MAJOR! LSS 22 (
    echo [ERROR] Node.js !NODE_MAJOR! detected; version 22 or newer is required.
    goto :failed
)

rem Reuse an already-running healthy instance instead of starting a duplicate.
powershell -NoProfile -Command "try { $h = Invoke-RestMethod 'http://127.0.0.1:%PORT%/api/health' -TimeoutSec 2; if ($h.ok) { exit 0 } } catch {}; exit 1" >nul 2>nul
if not errorlevel 1 (
    echo [OK] The complete system is already running. Opening the browser...
    start "" "http://127.0.0.1:%PORT%/writer"
    exit /b 0
)

rem Fail clearly if another application owns the selected port.
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >nul 2>nul
if not errorlevel 1 (
    echo [ERROR] Port %PORT% is occupied by another application.
    echo Example with another port: "%~nx0" "%PROJECT_DIR%" 8766
    goto :failed
)

pushd "%APP_DIR%"

if not exist "node_modules" (
    echo [1/3] Installing dependencies for the first run...
    call npm install
    if errorlevel 1 (
        popd
        echo [ERROR] npm install failed.
        goto :failed
    )
) else (
    echo [1/3] Dependencies are ready.
)

echo [2/3] Building the TypeScript runtime and frontend...
call npm run build
if errorlevel 1 (
    popd
    echo [ERROR] Build failed. Review the error output above.
    goto :failed
)

echo [3/3] Starting Dashboard, Writer API, Pi Agent, SSE, RAG and file watcher...
echo Keep this window open. Press Ctrl+C to stop all services together.
echo ============================================================
node dist\cli.cjs --project-root "%PROJECT_DIR%" start --port "%PORT%"
set "SERVER_EXIT=!ERRORLEVEL!"
popd

if not "!SERVER_EXIT!"=="0" (
    echo.
    echo [ERROR] Server exited with code !SERVER_EXIT!.
    goto :failed
)

echo.
echo All services stopped.
pause
exit /b 0

:failed
echo.
echo Startup did not complete. Review the message above.
pause
exit /b 1
