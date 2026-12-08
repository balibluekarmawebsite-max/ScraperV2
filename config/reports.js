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

module.exports = {
  // 1.1 Yearly Forecast of Room Occupancy — weekly, dashboard section B.
  // Filters (from the production scraper): the month picker set to JANUARY of the
  // current year so the export is a clean Jan..Dec of this year; Show Revenue ON;
  // and COMPLIMENT / HOUSE USE unticked in Segment Code so the numbers are NET.
  'yearly-forecast': {
    name: 'Yearly Forecast Of Room Occupancy',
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
      checkboxes: { 'Show Revenue': true },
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
      checkboxes: { 'Show Revenue': true },
      segmentUntick: ['COMPLIMENT', 'HOUSE USE'],
    },
  },
};
