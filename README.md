# ScraperV2 — VHP Cloud Report Scraper

Pulls reports from [VHP Cloud](https://e1-vhp.com) for the Blue Karma hotels and
saves them as clean CSV files, ready to push to the dashboard API.

It captures VHP's own REST API responses (reliable structured data) instead of
the fragile "Print → CSV" download.

---

## What it does

1. **Each hotel gets its own persistent Chrome window** that stays open between
   runs. You log in **once** (username/password + CAPTCHA + 2FA); every later run
   re-attaches to that same live window, so **you don't log in again**.
2. `run` opens the report, applies the report's **filters** (month, Show Revenue,
   Segment Code, …), clicks **SEARCH**, captures the data, and writes a CSV.
3. It can loop **all hotels** in one command.

Hotels are defined in [`config/hotels.js`](config/hotels.js); reports in
[`config/reports.js`](config/reports.js).

> **Why persistent windows?** VHP drops its session the moment the browser
> closes. Instead of opening and closing a throwaway window each run (which would
> force a new login every time), each hotel runs a long-lived Chrome with its own
> DevTools port; runs attach to it over CDP and leave it open.

---

## Requirements

- **Windows / macOS / Linux** with [Node.js](https://nodejs.org) (LTS).
- A VHP Cloud login for each hotel.

---

## Setup (first time)

```bash
# 1. Install dependencies
npm install

# 2. Download the browser Playwright drives
npx playwright install chromium
```

> **Windows note:** if `npm` is blocked with "running scripts is disabled",
> run once in PowerShell:
> `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`

---

## Open the windows and log in (once per session)

```bash
# Open all three hotel windows:
node src/open.js

# …or just one/some:
node src/open.js bkubud
```

Three Chrome windows open, each on its hotel's VHP login. In **each** window,
enter username/password, solve the CAPTCHA, enter the 2FA code, and reach the
dashboard. **Leave the windows open** — they stay open after the command exits.

You only do this when no window is open yet (first run of the day, or after you
closed them / a session expired). `run` will also open a window by itself if one
isn't running.

---

## Run a report

```bash
# All hotels, the yearly-forecast report:
node src/run.js

# Specific report:
node src/run.js yearly-forecast

# One (or more) specific hotels:
node src/run.js yearly-forecast bkubud
node src/run.js yearly-forecast bkubud bkseminyak
```

Each run **re-attaches to the open window** (no re-login), applies the report's
filters, clicks SEARCH, captures the data, and **leaves the window open** for the
next run. CSV files land in `output/`, named by the report's period, e.g.
`yearly-forecast_bkubud_012026.csv`.

If the automatic SEARCH click doesn't fire, the script pauses and asks you to
click SEARCH in the browser, then press ENTER — so it always works.

---

## Keep the windows logged in (optional, recommended)

VHP logs a window out after a stretch of inactivity. Run the keep-alive in its own
terminal and it refreshes each window periodically so the session stays alive:

```bash
node src/keepalive.js            # all hotels, every 8 minutes
node src/keepalive.js --every 6  # custom interval (minutes)
node src/keepalive.js bkubud     # just one hotel
```

Leave it running alongside your work. It's careful: it **skips a cycle while a
report run is in progress** (so it never reloads mid-scrape), and it **never
reloads a window that's on the login page** (so it can't wipe a login you're
typing). Press Ctrl+C to stop it.

> This removes most logouts during the day. It does **not** log back in by itself —
> if VHP does expire a session (e.g. overnight with no keep-alive), you log in again
> in the open window. Automatic re-login is a separate, optional feature.

---

## Close the windows (when you're done)

```bash
node src/close.js            # all hotels
node src/close.js bkubud     # just one
```

(Or simply click the X on each Chrome window.)

---

## Test (no browser needed)

```bash
npm test
```

Verifies the parser produces the correct CSV from a sample VHP response.

---

## Project layout

```
config/
  hotels.js      # the hotels to scrape (+ each one's DevTools port)
  reports.js     # report definitions + filters (add new reports here)
src/
  open.js        # open the persistent hotel windows (log in once)
  run.js         # run a report across hotels (re-attaches; leaves windows open)
  close.js       # close the persistent windows
  login.js       # (legacy) one-off login in a throwaway window
  lib/
    browser.js   # spawn detached / attach over CDP / throwaway launch
    filters.js   # apply a report's VHP filters before SEARCH
    csv.js, prompt.js
  reports/       # one file per report (data -> CSV)
test/            # parser test + sample data
profiles/        # saved logins   (git-ignored, private)
output/          # generated CSVs (git-ignored)
```

---

## Security

- `profiles/` (your login sessions) and `.env` (API keys) are **git-ignored** —
  they never leave your machine.
- Never paste passwords or API keys into source files; use a `.env` file.
