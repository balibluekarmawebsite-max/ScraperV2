@echo off
setlocal
REM ScraperV2 - one-shot HISTORY backfill for the monthly Arrival Guest feed.
REM Pulls every month in the range (default 2024-01 .. last complete month) for all 3
REM hotels, one month at a time, and uploads each to the dashboard. Runs in YOUR
REM logged-in session so it can drive the 3 Chrome windows (ports 9222-9224) you keep
REM open and signed in. SAFE TO STOP: re-run the same command to resume (it skips months
REM already done; both upload endpoints dedupe insert-only, so nothing duplicates).
REM
REM Usage (any backfill.js flag can be passed through):
REM   run-backfill.bat                                  (2024-01 .. last month, all hotels)
REM   run-backfill.bat --from=2024-01 --to=2026-11      (explicit range)
REM   run-backfill.bat --hotels=bkubud                  (one hotel)
REM   run-backfill.bat --list                           (preview the plan, run nothing)
REM   run-backfill.bat --no-upload                       (scrape+save only, no upload)

REM Work from this script's own folder (the ScraperV2 checkout), wherever it lives.
cd /d "%~dp0"
if not exist logs mkdir logs

REM Locale-proof, sortable timestamp for this run's log file.
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "TS=%%i"
set "LOG=logs\backfill-%TS%.log"

echo [ScraperV2] backfill %TS%   args: %*

REM 1) Pick up the latest pushed code (best-effort; a failed pull never stops the run).
set GIT_TERMINAL_PROMPT=0
git -c credential.interactive=false pull

REM 2) Run the backfill, showing output on screen AND saving it to the log. exit
REM    $LASTEXITCODE so our ERRORLEVEL reflects node's exit (0 = all ok, 1 = some failed).
powershell -NoProfile -Command "node src\backfill.js %* 2>&1 | Tee-Object -FilePath '%LOG%'; exit $LASTEXITCODE"
set RC=%ERRORLEVEL%

echo [ScraperV2] backfill done rc=%RC%   (full log: %LOG%)
endlocal ^& exit /b %RC%
