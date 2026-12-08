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

## Push to the dashboard

The generated CSVs upload to the Sales Dashboard's import API
(`POST https://dashboard.bluekarmasecrets.com/api/import` — the same endpoint the
production scraper uses). The **dashboard** extracts the data from the CSV itself;
the scraper just sends the file plus `property`, `section` and `week_ending`.

**Setup — once:**

```bash
copy config\dashboard.example.js config\dashboard.js
```

Put your dashboard Bearer token in `config/dashboard.js` (or set the
`IMPORT_API_TOKEN` environment variable, or point `tokenFile` at your existing
`C:\vhp-scraper\import_token.txt`). `config/dashboard.js` is **git-ignored**.

Each hotel's dashboard `property` is in [`config/hotels.js`](config/hotels.js)
(`bkubud → BKDU`, `bkseminyak → BKDS`, `bkvillage → BKV`); each report's `section`
is in [`config/reports.js`](config/reports.js) (`yearly-forecast → B`).

**Upload CSVs you've already generated:**

```bash
node src/push.js                                # yearly-forecast, all hotels (newest CSV each)
node src/push.js yearly-forecast bkubud         # one hotel
node src/push.js yearly-forecast --dry-run      # show EXACTLY what would be sent, send nothing
node src/push.js yearly-forecast bkubud --once  # a single attempt, no retries (debugging)
```

**Or scrape and upload in one step:**

```bash
node src/run.js yearly-forecast --upload
```

It retries network / 429 / 5xx with backoff and fails loudly on a bad token or a
rejected upload, so a broken upload is never silent. Start with `--dry-run` to confirm
the property/section/file are right, then `--once` for the first real upload.

The dashboard echoes a `via` field — `vhp` (its exact parser recognised the file) or
`ai` (an approximate fallback). Section B requires `vhp` (`requireVia` in
[`config/reports.js`](config/reports.js)); an `ai` result is treated as a format
mismatch and **fails**, so a mis-parsed file never looks like a clean import. For the
exact parser, the Section B CSV reproduces VHP's native layout — `Room Occupied` /
`Occupancy (%)` rows and a `Room Revenue` row immediately preceded by a `Period` row.
Uploads are tagged `source=scraperv2:<report>` and sent as
`scraperv2-<property>-<report>.csv`, so they're easy to tell apart from the original
scraper in the dashboard's logs.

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

## Automatic re-login (optional)

If a window does get logged out, the scraper can log back in by itself: it reads the
CAPTCHA with a trained model and submits username + password. (VHP's 2FA is only
asked on the **first** login per profile, so re-logins don't need it.)

**Setup — once:**

1. Log in to each hotel by hand at least once (so the profile is "trusted").
2. Copy the credentials template and fill in your real logins:
   ```bash
   copy config\credentials.example.js config\credentials.js
   ```
   `config/credentials.js` is **git-ignored** — it never leaves your PC.

After that, `node src/run.js ...` will auto-log-in when it finds a window logged out,
and fall back to asking you only if it can't.

**Safety (important).** A wrong CAPTCHA is a failed login, and too many failed logins
can **lock the VHP account**. So auto-login is capped (see `config/autologin.js`):
it only submits a CAPTCHA it read with high confidence, waits a cooldown between
attempts, and **disables itself after a few failures in a row** until you log in by
hand once. Leave these limits alone unless you understand the risk. To turn auto-login
off entirely, set `enabled: false` in `config/autologin.js`.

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
