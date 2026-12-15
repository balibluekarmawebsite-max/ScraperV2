# Scheduling — daily (6am) & weekly (Friday) pulls

This makes the dashboard's feeds run **by themselves** on the always-on PC, with no
manual command: the **daily** feeds every morning at 06:00, and the **weekly** Section C
feed every Friday (see the last section).

## What runs

`run-daily.bat` (scheduled at **06:00** daily) does three things:

1. `git pull` — picks up the latest pushed code (best-effort; a failed pull never
   stops the run).
2. `node src/daily.js` — runs every report marked `cadence: 'daily'` in
   `config/reports.js`, for all three hotels, and uploads each to the dashboard.
3. Writes a log to `logs\daily-YYYYMMDD-HHMMSS.log` and exits non-zero if any feed
   failed (so the scheduled task's **Last Run Result** flags a bad morning).

As of 2026-12-10 that's **four feeds** — occupancy (`→ /api/daily/pickup`),
cancellation, reservation and departure — each tagged `cadence: 'daily'`. New feeds
**join this same run automatically** just by carrying that tag — nothing here needs
changing, and because step 1 pulls the latest code, they start running on their own.

## Prerequisites (one-time)

- The PC stays **on and logged into Windows**. Locking the screen is fine; signing
  out or shutting down is not (the scheduled task runs inside your session so it can
  reach the Chrome windows).
- The **3 VHP Chrome windows** (ports 9222 / 9223 / 9224) need to be open and signed
  in. You no longer babysit this by hand — the **keep-alive** task (next section) keeps
  them signed in and re-opens / re-logs-in any that drop.
- `node` and `git` work from a normal PowerShell prompt (they already do).

## Keep the windows alive & survive a restart (one-time)

The 6 AM pull only works if the 3 VHP windows are open and signed in. `keepalive` does
that for you — and, crucially, recovers them on its own after a restart (that's what was
missing before: nothing kept the sessions alive or re-opened them, so a reboot left all
three logged out by morning).

Set it to start automatically at every Windows logon by dropping a shortcut to
`startup.bat` into your **Startup folder** (no Administrator rights needed). In
**PowerShell**:

```powershell
$W = New-Object -ComObject WScript.Shell
$lnk = $W.CreateShortcut("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\ScraperV2 Keepalive.lnk")
$lnk.TargetPath = "C:\Users\USER\ScraperV2\startup.bat"
$lnk.WorkingDirectory = "C:\Users\USER\ScraperV2"
$lnk.WindowStyle = 7
$lnk.Save()
```

(We use the Startup folder rather than a Task Scheduler "at logon" task because
`schtasks /sc onlogon` is **denied without Administrator rights** — `ERROR: Access is
denied.` — whereas the Startup folder needs none and runs in your normal logged-in
session, which is exactly what keep-alive needs to reach the Chrome windows. To remove
it later, delete that `.lnk` from the Startup folder, or run `shell:startup` to open it.)

`startup.bat` launches `node src/keepalive.js --heal` in a minimized window. It:

- **opens** any of the 3 windows that aren't open (e.g. after a reboot),
- **auto-logs-in** any that are signed out (password + CAPTCHA, under the *same* circuit
  breaker as the 6 AM run — it stops itself well before VHP's lockout threshold), and
- **refreshes** the signed-in ones every 8 min so VHP's idle timeout never logs them out.

It has a single-instance guard, so logging on twice won't stack copies.

### To actually survive a reboot: turn on Windows auto-logon

A task that runs "at logon" (this one *and* the 6 AM pull) only fires once someone is
**logged into Windows**. After a reboot for a Windows update, the PC normally sits at the
password screen, so nothing runs until a human signs in. To make the PC come back fully on
its own, enable **Windows auto-logon**:

1. Press `Win+R`, type `netplwiz`, Enter.
2. Select your user, **untick** "Users must enter a user name and password to use this
   computer", click Apply, and type the password when prompted.

Then: reboot → Windows signs in by itself → the logon task opens + logs in the 3 windows →
keep-alive holds them → the 6 AM pull finds them live. Hands-off.

### Start it now (without waiting for a logon)

```bat
.\startup.bat
```

Then open the newest `logs\keepalive-*.log`: you should see each hotel `refreshed`, or —
if one was closed or logged out — `opening...` / `auto-login OK — session restored`.

## Set up the 6am task

Open **PowerShell** (normal, not admin) and run — adjust the path if your folder
isn't `C:\Users\USER\ScraperV2`:

```bat
schtasks /create /tn "ScraperV2 Daily Pull" /tr "C:\Users\USER\ScraperV2\run-daily.bat" /sc daily /st 06:00 /f
```

That creates a task that runs `run-daily.bat` every day at 06:00 **while you're
logged on** (the default — which is what we want, so it can see the Chrome windows).

## Test it now (before trusting 6am)

Run the wrapper by hand once and watch it work end-to-end:

```bat
.\run-daily.bat
```

Then open the newest file in `logs\` — you should see `git pull`, the occupancy
run for BKDU / BKDS / BKV, three `uploaded` lines, and `done rc=0` at the end.

## Handy commands

```bat
schtasks /run /tn "ScraperV2 Daily Pull"
```

```bat
schtasks /query /tn "ScraperV2 Daily Pull" /v /fo list
```

```bat
schtasks /delete /tn "ScraperV2 Daily Pull" /f
```

The first forces a run now; the second shows the schedule and **Last Run Result**
(`0x0` = success); the third removes the task.

## Weekly pull — Section C (Fridays)

Section C (the **reservation-by-creation-date** market-segment report, one full
**Friday→Thursday** week) is **not** a daily feed — it runs once a week, on Friday, via a
second scheduled task that mirrors the daily one:

- `run-weekly.bat` (scheduled **Fridays at 07:00**) does `git pull`, then
  `node src/weekly.js` — which runs every report tagged `cadence: 'weekly'` in
  `config/reports.js` (currently just `reservation-weekly` → `/api/import` section C),
  for all three hotels, uploading each. It logs to `logs\weekly-YYYYMMDD-HHMMSS.log` and
  exits non-zero if any feed failed.
- The window is always the **last complete Fri→Thu week**, and that week's Thursday is the
  `week_ending` the upload is labeled with — so it can never be mislabeled. Section C is a
  *full replace* of that week's rows, so re-running is safe and idempotent.
- **07:00** keeps it clear of the 06:00 daily pull (which finishes in a few minutes), so
  the two never drive the Chrome windows at the same time.

Create the task (normal PowerShell, no admin):

```bat
schtasks /create /tn "ScraperV2 Weekly Pull" /tr "C:\Users\USER\ScraperV2\run-weekly.bat" /sc weekly /d FRI /st 07:00 /f
```

Test it by hand once (pulls the current week now; safe to re-run):

```bat
.\run-weekly.bat
```

Then open the newest `logs\weekly-*.log` — you want three `uploaded` lines and
`done rc=0`. The handy commands are the same as the daily task, with the name
`"ScraperV2 Weekly Pull"` (`schtasks /run`, `/query ... /v /fo list`, `/delete`).

## On-demand re-pulls — the dashboard's "Re-pull" button

The daily/weekly pulls run on a **schedule**. The dashboard also has a **Re-pull** button
that lets someone ask for *one specific thing* on demand — "re-scrape BKV's occupancy for
2026-12-04", "re-import that Section-C week", "rebuild Section B for 2026". Each click
**queues a job**; a worker has to **claim** it, run the matching report, and report the
result back. That worker is **`src/poll.js`** (the Node replacement for the old PC's retired
Python `poller.py`, which stopped on 2026-12-04 and left the queue stuck).

It does **not** re-implement scraping. For each job it shells out to the **same**
`src/run.js --upload --unattended` path the morning and Friday pulls use, with two date
flags so an older day is reproduced faithfully:

- `--as-of=YYYY-MM-DD` — the effective "today" for all window / month / week math.
- `--snapshot-date=YYYY-MM-DD` — the daily feed's `snapshotDate` stamp (occupancy).

Job → report mapping (run `node src/poll.js --list` to print it for your config):

| Job | Runs | Dates |
|-----|------|-------|
| **Section B** (one calendar year) | `yearly-forecast` | `--as-of=<year>-01-01` |
| **Section C** (one Fri→Thu week) | `reservation-weekly` | `--as-of=<thursday>+1` (the window and the `week_ending` label then always land on the job's Thursday) |
| **Section D** `occupancy` | `yearly-forecast-pickup` | `--as-of=D --snapshot-date=D` |
| **Section D** `cancellation` | `cancellation-daily` | `--as-of=D+1` (window resolves to D..D) |
| **Section D** `reservation` | `reservation-daily` | `--as-of=D+1` |
| **Section D** `departure` | `departure-daily` | `--as-of=D+1` |
| **Section D** `all` / none | all four of the above | as above |

### One-time setup

1. **Token.** The poller needs a token for the job queue. Set `VHP_JOBS_TOKEN`, or it falls
   back to the dashboard token (`config\dashboard.js`, or the `IMPORT_API_TOKEN` env var) —
   the same one the uploads already use. Optionally set `VHP_WORKER_ID` to name this worker
   (default: the PC's hostname). Set these as **user** environment variables (PowerShell:
   `setx VHP_JOBS_TOKEN "…"`) so they're present in the logon session.
2. **Auto-start.** It starts **automatically at logon** — the `startup.bat` you already set up
   for keep-alive now *also* launches the poller watchdog (`run-poll.bat`) in its own
   minimized window. **Nothing new to schedule.** If you haven't set up the Startup-folder
   shortcut yet, it's in the "Keep the windows alive & survive a restart" section above.

### The watchdog (`run-poll.bat`)

`run-poll.bat` is a restart loop: it `git pull`s, runs `node src/poll.js`, and when the
poller exits it waits 10 s and starts it again. The poller **self-exits every ~4 hours** so
each restart picks up freshly pushed code — it can't silently wedge or drift onto stale code.
A single-instance guard means a stray second copy just exits. **To stop it, close its window.**

The poller also **won't claim a job while the 6 AM or Friday pull is running** (they share a
lock file), so it never drives the 3 Chrome windows at the same time as a scheduled pull.

### Test it now

```bat
node src\poll.js --list
```

```bat
node src\poll.js --once
```

`--list` prints the config + mapping (no network, safe anywhere). `--once` claims **at most
one** job, runs it, reports the result, then exits — the safe way to watch one real re-pull
end-to-end before trusting the loop. Start the full watchdog by hand with `.\run-poll.bat`,
then open the newest `logs\poll-*.log`.

> If a **Section C** re-pull comes back **failed with a 409**, that week is **approved
> (locked)** on the dashboard — reopen it there, then re-queue the job. (Same lock that
> blocked the 2026-12-10 weekly upload.)
