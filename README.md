# ScraperV2 — VHP Cloud Report Scraper

Pulls reports from [VHP Cloud](https://e1-vhp.com) for the Blue Karma hotels and
saves them as clean CSV files, ready to push to the dashboard API.

It captures VHP's own REST API responses (reliable structured data) instead of
the fragile "Print → CSV" download.

---

## What it does

1. You log in **once per hotel** (handles username/password + CAPTCHA + 2FA).
   The session is saved locally and reused on later runs.
2. `run` opens the report, clicks **SEARCH**, captures the data, and writes a CSV.
3. It can loop **all hotels** in one command.

Hotels are defined in [`config/hotels.js`](config/hotels.js); reports in
[`config/reports.js`](config/reports.js).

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

## Log in to each hotel (once)

```bash
node src/login.js bkubud
node src/login.js bkseminyak
node src/login.js bkvillage
```

A browser opens. Enter your username/password, solve the CAPTCHA, enter the 2FA
code. When you reach the dashboard, return to the terminal and press **ENTER**.
The session is saved under `profiles/<hotel>/`.

Re-run a login only when that hotel's session expires.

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

CSV files land in `output/`, named like
`yearly-forecast_bkubud_122026.csv`.

If the automatic SEARCH click doesn't fire, the script pauses and asks you to
click SEARCH in the browser, then press ENTER — so it always works.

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
  hotels.js      # the hotels to scrape
  reports.js     # report definitions (add new reports here)
src/
  login.js       # one-time manual login per hotel
  run.js         # run a report across hotels
  lib/           # browser + csv + prompt helpers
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
