// Registry of VHP reports this scraper can produce.
//
// Each report describes:
//   name          - human label
//   url           - the VHP report page to open
//   captureUrl    - substring of the REST endpoint that returns the DATA
//   excludeUrl    - substring to IGNORE (e.g. the "...Prepare" setup call)
//   capturePrepare- substring of the setup endpoint (for metadata like the month)
//   metaFromPrepare(json) -> { fromMonth, ciDate }   (used to name the file)
//   parse(json)   -> { csv }   (turns the data JSON into CSV)
//   filters       -> { monthPicker, checkboxes, segmentUntick }  (applied before
//                     SEARCH by src/lib/filters.js; see that file for the options)
//   section       -> dashboard import section letter (for the upload step, later)
//
// To add a new report later: create src/reports/<name>.js with a parse()
// function, then add an entry here.
const yearly = require('../src/reports/yearlyForecastRoomOccupancy');
const reservationDaily = require('../src/reports/reservationDaily');
const departureDaily = require('../src/reports/departureDaily');

module.exports = {
  // 1.1 Yearly Forecast of Room Occupancy — weekly, dashboard section B.
  // Filters (from the production scraper): the month picker set to JANUARY of the
  // current year so the export is a clean Jan..Dec of this year; Show Revenue ON;
  // and COMPLIMENT / HOUSE USE unticked in Segment Code so the numbers are NET.
  'yearly-forecast': {
    name: 'Yearly Forecast Of Room Occupancy',
    // cadence 'weekly' = part of the Friday pull (src/weekly.js / run-weekly.bat), alongside
    // the Section C reservation feed. This flag alone enrolls it — nothing to change in
    // weekly.js or the .bat. Live-tested 2026-12-10 on bkseminyak (written 12, via vhp).
    cadence: 'weekly',
    url: 'https://e1-vhp.com/fr/report/yearly-forecast-of-room-occupancy',
    captureUrl: '/vhpFOR/annualFcast',
    excludeUrl: 'Prepare',
    capturePrepare: '/vhpFOR/annualFcastPrepare',
    metaFromPrepare: yearly.metaFromPrepare,
    parse: yearly.parse,
    section: 'B',
    // The dashboard must parse this with its EXACT (deterministic) Section B parser.
    // A success that comes back via='ai' means our CSV layout wasn't recognized —
    // treat it as a format mismatch, not a clean import (asserted in src/lib/uploader.js).
    requireVia: 'vhp',
    // The window MUST start at January. If VHP's month filter fails, the capture
    // is rejected (never saved under the normal name, never uploaded) instead of
    // sending a wrong-period file to the dashboard, which keys section B by month
    // name. Mirrors the production scraper's period_required. See src/lib/period.js.
    periodRequired: true,
    filters: {
      monthPicker: 'calendar_year',           // -> January of the current year
      checkboxes: {
        'Show Revenue': true,
        // PIN VHP's "Include ..." toggles. If we don't set them, the pull captures
        // whatever state the live window was left in, so tentative/optional/waiting
        // rooms get counted non-deterministically. That is what inflated BKDS/BKDU on
        // 2026-12-10 (Tentative left ON -> Dec occupancy 72.22% / 403 rooms, vs the
        // correct 65.95% / 368 rooms; BKV was untouched and stayed correct). The
        // confirmed-on-the-books numbers that match the manual daily report are:
        // Tentative OFF, Waiting List OFF, Global Reservation ON.
        'Include Tentative': false,
        'Include Waiting List': false,
        'Include Global Reservation': true,
      },
      segmentUntick: ['COMPLIMENT', 'HOUSE USE'],
    },
  },

  // 1.2 Occupancy DAILY FEED (pickup) — the SAME Yearly Forecast page, but the month
  // picker set to the CURRENT month so the window is current-month-forward, net of
  // COMPLIMENT / HOUSE USE, with revenue. Same parser, same CSV shape. Instead of
  // Section B / /api/import, it posts to /api/daily/pickup (idempotent upsert keyed by
  // property + snapshotDate), tagged with today's date. This is what feeds the
  // dashboard's daily Occupancy pickup — the job the Office-PC Python scraper used to do.
  'yearly-forecast-pickup': {
    name: 'Yearly Forecast Of Room Occupancy (daily pickup)',
    // cadence 'daily' = part of the morning pull (src/daily.js / run-daily.bat).
    // Every report with this tag runs each morning, so a new daily feed joins the
    // schedule just by carrying cadence:'daily' here — no change to daily.js or the .bat.
    cadence: 'daily',
    url: 'https://e1-vhp.com/fr/report/yearly-forecast-of-room-occupancy',
    captureUrl: '/vhpFOR/annualFcast',
    excludeUrl: 'Prepare',
    capturePrepare: '/vhpFOR/annualFcastPrepare',
    metaFromPrepare: yearly.metaFromPrepare,
    parse: yearly.parse,
    // Daily feed, not a Section B import. `feed` picks the /api/daily/<feed> endpoint;
    // snapshotDate defaults to today (set in src/run.js). No `section`, no requireVia —
    // the daily endpoint is idempotent and doesn't return the /api/import {ok,via} shape.
    daily: { feed: 'pickup' },
    // The window must START at the current month (what the picker is set to, and also
    // VHP's default if the filter slips) — so the period gate expects the current month.
    periodRequired: true,
    filters: {
      monthPicker: 'current_month_this_year', // -> current month of the current year
      checkboxes: {
        'Show Revenue': true,
        // Same pinning as Section B (see the yearly-forecast entry above): confirmed-
        // on-the-books occupancy, immune to the live window's leftover checkbox state.
        // THIS is the feed the dashboard flagged on 2026-12-10 — Tentative left ON
        // inflated room-nights ~+89% (BKDS) / +61% (BKDU) while BKV stayed correct.
        'Include Tentative': false,
        'Include Waiting List': false,
        'Include Global Reservation': true,
      },
      segmentUntick: ['COMPLIMENT', 'HOUSE USE'],
    },
  },

  // 1.3 Cancellation DAILY FEED — the cancelled-reservation-guest report, filtered
  // to Cancel Date = YESTERDAY. Unlike the JSON-interception reports above, this one
  // uploads VHP's NATIVE "Export to CSV" file VERBATIM: the dashboard's
  // /api/daily/cancellation parser was built for VHP's native layout (22 columns, a
  // BOM, a TOTAL row, thousand-separated Room Rate, a derived Reservation Status) and
  // the old Python scraper posted that exact file — reproducing it from the JSON would
  // silently drift. So `exportCsv: true` tells src/run.js to click Export to CSV and
  // save the download instead of parsing a captured response. See src/lib/export.js.
  //
  // Live-tested 2026-12-09 on all three hotels (written 3/8/2), so it now carries
  // cadence:'daily' and joins the 6 AM morning pull automatically.
  'cancellation-daily': {
    name: 'Cancelled Reservation Guest (daily)',
    cadence: 'daily',
    url: 'https://e1-vhp.com/fr/report/cancelled-reservation-guest',
    exportCsv: true,
    // Daily feed -> /api/daily/cancellation. The dashboard reads each row's Cancel
    // Date from the file and dedups, so this feed sends NO snapshotDate.
    daily: { feed: 'cancellation', snapshotDate: false },
    // The window must be Cancel Date = yesterday. periodRequired makes src/run.js
    // refuse to export unless applyFilters positively set AND verified both the
    // "Cancel Date" radio and the date range (periodOk === true).
    periodRequired: true,
    filters: {
      dateMode: 'Cancel Date',
      period: { days_back: 1, include_today: false }, // yesterday only (Bali local)
    },
  },

  // 1.4 Reservation DAILY FEED — a derived JSON feed (NOT a raw CSV upload), built
  // from TWO VHP pages and posted to /api/daily/reservation as {pickups, arrivals}.
  // The orchestration is `jsonFeed` (see src/run.js): sub-pull 'arrivals' intercepts
  // the Arrival List JSON (/vhpFOR/arlDisp6) over yesterday..tomorrow; sub-pull
  // 'pickups' exports the reservation-by-creation-date CSV (created yesterday) and
  // reads Night x Qty per agent. All the math is in src/reports/dailyJson.js.
  //
  // cadence:'daily' = part of the 6 AM morning pull (src/daily.js / run-daily.bat);
  // no change to daily.js or the .bat is needed, this flag alone enrolls it. Live-tested
  // 2026-12-09 on all three hotels: arrivals window populates (yesterday recovered via
  // the In-House pass), pickups CSV columns match, and BKDS/BKDU/BKV all accepted the
  // upload.
  'reservation-daily': {
    name: 'Reservation (daily feed)',
    cadence: 'daily',
    jsonFeed: reservationDaily,
    // snapshotDate is omitted (the build()'s payload leaves it out); the dashboard
    // keys the data to yesterday (WITA), same as cancellation.
  },

  // DEPARTURE daily feed -> POST /api/daily/departure {property, departures[]}. Two JSON
  // pulls on the Telephone-Operator page's telop1List API (Expected Departure, To Date =
  // tomorrow for today+tomorrow; Departed, yesterday..today for yesterday); all the math is
  // in src/reports/departureDaily.js + dailyJson.js.
  //
  // cadence:'daily' = part of the 6 AM morning pull (src/daily.js / run-daily.bat); this flag
  // alone enrolls it. Live-tested 2026-12-10 on all three hotels: the Display view switches
  // and the To Date sets (both located by external heading), the row-date gate rejects the
  // wider in-house snapshot, and BKDS/BKDU/BKV all accepted the upload.
  'departure-daily': {
    name: 'Departure (daily feed)',
    cadence: 'daily',
    jsonFeed: departureDaily,
  },

  // 1.6 Reservation WEEKLY feed — dashboard SECTION C. The reservation-by-creation-date
  // report (the SAME VHP page the daily reservation feed reads for its pickups sub-pull)
  // exported for ONE full Friday->Thursday week and uploaded VERBATIM to /api/import as
  // section C — "a full replace of that week's market-segment rows" (the old Python
  // scraper's config.py reservation-by-creation-date, vhpscraperdata
  // VHP_JOBS_INTEGRATION.md §6). This closes the last parity gap with that scraper.
  //
  // Mechanics: exportCsv (VHP's native "Export to CSV", exactly like cancellation) +
  // `section:'C'` routes through src/run.js's existing export + /api/import upload path
  // (pushToDashboard's section branch) — no new run.js/uploader code. The window is
  // 'last_complete_week' (Fri..Thu ending last Thursday); that Thursday ALWAYS equals the
  // uploader's `week_ending` label (a daterange cross-check test asserts it), so a
  // wrong/partial week can never be mislabeled. periodRequired gates the upload on the
  // range being set AND verified on screen, so a failed picker SKIPS rather than posts a
  // wrong window.
  //
  // cadence:'weekly' enrolls this in the Friday pull (src/weekly.js / run-weekly.bat) — it is
  // NOT in the 6 AM daily pull (daily.js runs cadence:'daily'). No requireVia: the dashboard
  // parses VHP's native export (the old scraper required only ok:true here too); run.js logs
  // the `via` the dashboard reports so we can harden later if wanted.
  'reservation-weekly': {
    name: 'Reservation by Creation Date (weekly — Section C)',
    cadence: 'weekly',
    url: 'https://e1-vhp.com/fr/reservation-by-creation-date',
    exportCsv: true,
    section: 'C',
    periodRequired: true,
    filters: { period: 'last_complete_week' },
  },

  // 1.7 Arrival Guest MONTHLY feed — VHP's raw guest list, posted to the dashboard's guests
  // table AND the new raw-arrivals analytics table (both idempotent, insert-only dedupe).
  // Ports the old Python scraper's `arrival-guest` monthly feed (vhpscraperdata config.py /
  // daily_reports.run_guests), which ScraperV2 never had, PLUS the dashboard's new
  // /api/analytics/arrivals POST requested 2026-12-18.
  //
  // Scope = the WHOLE calendar month of --as-of (default: the current month): date range
  // {month}-01 .. last day of month — so the current month includes still-future on-the-books
  // arrivals, and a back-fill of a past month (node src/run.js arrival-guest --as-of=2026-06-10)
  // gets that month in full. 'Display Room Rate' is ticked so the CSV carries the rate column.
  //
  // exportCsv:true reuses the native "Export to CSV" + save path (like cancellation); the
  // `sales` marker routes the saved CSV to the two JSON endpoints in src/run.js pushToDashboard.
  // The query is HEAVY, so searchTimeout/downloadTimeout are 5 min (matching the Python scraper).
  //
  // PII: the CSV holds guest names — read + POSTed to the dashboard, never printed in full or
  // committed (output/ is git-ignored; run.js logs only a byte count + the header row).
  //
  // cadence:'monthly' is NOT yet wired to an auto-runner (daily.js/weekly.js only) — run it
  // explicitly:  node src/run.js arrival-guest [hotel] --upload. A monthly schedule + a
  // back-fill helper follow once it's live-tested on all three hotels.
  'arrival-guest': {
    name: 'Arrival Guest (monthly guests feed)',
    cadence: 'monthly',
    url: 'https://e1-vhp.com/fr/report/arrival-guest',
    exportCsv: true,
    sales: { scope: 'MTD', source: 'vhp:arrival-guest' },
    periodRequired: true,
    searchTimeout: 300000,
    downloadTimeout: 300000,
    filters: {
      period: 'calendar_month',
      checkboxes: { 'Display Room Rate': true },
    },
  },
};
