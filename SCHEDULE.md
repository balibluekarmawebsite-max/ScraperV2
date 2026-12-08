# Daily morning pull — scheduling

This makes the dashboard's daily feeds run **by themselves** every morning on the
always-on PC, with no manual command.

## What runs

`run-daily.bat` (scheduled at **06:00** daily) does three things:

1. `git pull` — picks up the latest pushed code (best-effort; a failed pull never
   stops the run).
2. `node src/daily.js` — runs every report marked `cadence: 'daily'` in
   `config/reports.js`, for all three hotels, and uploads each to the dashboard.
3. Writes a log to `logs\daily-YYYYMMDD-HHMMSS.log` and exits non-zero if any feed
   failed (so the scheduled task's **Last Run Result** flags a bad morning).

Right now that's the **occupancy** feed (`yearly-forecast-pickup` →
`/api/daily/pickup`). As more daily feeds are added, they carry `cadence: 'daily'`
and **join this same run automatically** — nothing here needs changing, and because
step 1 pulls the latest code, they start running on their own.

## Prerequisites (one-time)

- The PC stays **on and logged into Windows**. Locking the screen is fine; signing
  out or shutting down is not (the scheduled task runs inside your session so it can
  reach the Chrome windows).
- The **3 VHP Chrome windows stay open and signed in** (ports 9222 / 9223 / 9224),
  exactly as they are now. `node src/open.js` opens them if they ever get closed.
- `node` and `git` work from a normal PowerShell prompt (they already do).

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
