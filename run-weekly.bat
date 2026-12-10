@echo off
setlocal
REM ScraperV2 - weekly pull (Fridays). Runs every cadence:'weekly' dashboard feed
REM (currently Section C: reservation-by-creation-date) and uploads it.
REM Scheduled by Windows Task Scheduler for Friday (see SCHEDULE.md). Runs in YOUR
REM logged-in session so it can drive the 3 Chrome windows (ports 9222-9224) you keep open.

REM Work from this script's own folder (the ScraperV2 checkout), wherever it lives.
cd /d "%~dp0"
if not exist logs mkdir logs

REM Locale-proof, sortable timestamp for this run's log file.
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "TS=%%i"
set "LOG=logs\weekly-%TS%.log"

echo [ScraperV2] weekly run %TS% > "%LOG%"

REM 1) Pick up the latest pushed code (best-effort; a failed pull never stops the run).
REM    GIT_TERMINAL_PROMPT=0 + credential.interactive=false: NEVER pop a credential
REM    prompt — an unattended scheduled run has no one to answer it, so git must fail
REM    fast (we carry on with the current code) instead of hanging the pull forever.
set GIT_TERMINAL_PROMPT=0
echo --- git pull --- >> "%LOG%"
git -c credential.interactive=false pull >> "%LOG%" 2>&1

REM 2) Run every weekly feed and upload it. A new feed joins automatically once it
REM    carries cadence:'weekly' in config\reports.js - nothing to edit in this file.
echo --- weekly feeds --- >> "%LOG%"
node src\weekly.js >> "%LOG%" 2>&1
set RC=%ERRORLEVEL%

echo [ScraperV2] done rc=%RC% >> "%LOG%"
endlocal & exit /b %RC%
