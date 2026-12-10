@echo off
setlocal
REM ScraperV2 - daily morning pull. Runs every daily dashboard feed and uploads it.
REM Scheduled by Windows Task Scheduler (see SCHEDULE.md). Runs in YOUR logged-in
REM session so it can drive the 3 Chrome windows (ports 9222-9224) you keep open.

REM Work from this script's own folder (the ScraperV2 checkout), wherever it lives.
cd /d "%~dp0"
if not exist logs mkdir logs

REM Locale-proof, sortable timestamp for this run's log file.
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "TS=%%i"
set "LOG=logs\daily-%TS%.log"

echo [ScraperV2] daily run %TS% > "%LOG%"

REM 1) Pick up the latest pushed code (best-effort; a failed pull never stops the run).
REM    To freeze on the current code, comment out the `git ... pull` line below.
REM    GIT_TERMINAL_PROMPT=0 + credential.interactive=false: NEVER pop a credential
REM    prompt — an unattended scheduled run has no one to answer it, so git must fail
REM    fast instead of hanging the whole pull forever.
set GIT_TERMINAL_PROMPT=0
echo --- git pull --- >> "%LOG%"
git -c credential.interactive=false pull >> "%LOG%" 2>&1

REM 2) Run every daily feed and upload it. A new feed joins automatically once it
REM    carries cadence:'daily' in config\reports.js - nothing to edit in this file.
echo --- daily feeds --- >> "%LOG%"
node src\daily.js >> "%LOG%" 2>&1
set RC=%ERRORLEVEL%

echo [ScraperV2] done rc=%RC% >> "%LOG%"
endlocal & exit /b %RC%
