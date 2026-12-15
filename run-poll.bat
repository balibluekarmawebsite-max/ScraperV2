@echo off
setlocal
REM ScraperV2 - on-demand RE-PULL poller watchdog. Claims the dashboard's "Re-pull" jobs and
REM runs each one via src\run.js, then reports the result. Runs in YOUR logged-in session so
REM it can drive the 3 VHP Chrome windows (ports 9222-9224), exactly like the daily/weekly pulls.
REM
REM src\poll.js self-exits after ~4h (so fresh code gets picked up) and on any fatal error;
REM this loop git-pulls and restarts it, so the poller can't silently wedge or drift onto stale
REM code. poll.js has a single-instance guard, so a stray second copy just exits. To stop the
REM poller for good, close this window.
REM
REM Auto-starts at logon via startup.bat. Needs the job queue token: set VHP_JOBS_TOKEN (or the
REM dashboard token in config\dashboard.js). Optional: set VHP_WORKER_ID to name this worker.

cd /d "%~dp0"
if not exist logs mkdir logs

REM Never pop a git credential prompt in an unattended loop - fail fast instead of hanging.
set GIT_TERMINAL_PROMPT=0

:loop
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd"') do set "TS=%%i"
set "LOG=logs\poll-%TS%.log"

echo. >> "%LOG%"
echo [ScraperV2] poller (re)start %date% %time% >> "%LOG%"

REM 1) Pick up the latest pushed code (best-effort; a failed pull never stops the poller).
git -c credential.interactive=false pull >> "%LOG%" 2>&1

REM 2) Run the poller until it self-exits (max-uptime reached, or a fatal error).
node src\poll.js >> "%LOG%" 2>&1

REM 3) It exited - pause briefly, then restart (the git pull above runs again on each loop).
timeout /t 10 /nobreak >nul
goto loop
