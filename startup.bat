@echo off
setlocal
REM ScraperV2 - keep the 3 VHP Chrome windows open + logged in, self-healing.
REM Launched at Windows logon by Task Scheduler (see SCHEDULE.md). It runs inside YOUR
REM logged-in session so it can open and drive the Chrome windows (ports 9222-9224).
REM keepalive.js has a single-instance guard, so if one is already running this just exits.

cd /d "%~dp0"
if not exist logs mkdir logs

for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd"') do set "TS=%%i"

REM Start keep-alive in its OWN minimized window so it keeps running after this script
REM exits. --heal = re-open closed windows and auto-log-in logged-out ones (the first
REM cycle runs immediately, so right after logon the 3 windows come up and sign in).
start "ScraperV2 keepalive" /min cmd /c "node src\keepalive.js --heal >> logs\keepalive-%TS%.log 2>&1"

REM Also start the on-demand RE-PULL poller watchdog in its OWN minimized window. It claims the
REM dashboard's "Re-pull" jobs and runs each via src\run.js. run-poll.bat loops + self-restarts
REM (and git-pulls on each loop); poll.js has a single-instance guard, so this is safe even if a
REM poller is already running. Needs VHP_JOBS_TOKEN (or the dashboard token) to claim jobs.
start "ScraperV2 poller" /min cmd /c "run-poll.bat"

endlocal
