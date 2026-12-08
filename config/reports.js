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
};
