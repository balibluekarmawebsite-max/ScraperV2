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
//
// To add a new report later: create src/reports/<name>.js with a parse()
// function, then add an entry here.
const yearly = require('../src/reports/yearlyForecastRoomOccupancy');

module.exports = {
  'yearly-forecast': {
    name: 'Yearly Forecast Of Room Occupancy',
    url: 'https://e1-vhp.com/fr/report/yearly-forecast-of-room-occupancy',
    captureUrl: '/vhpFOR/annualFcast',
    excludeUrl: 'Prepare',
    capturePrepare: '/vhpFOR/annualFcastPrepare',
    metaFromPrepare: yearly.metaFromPrepare,
    parse: yearly.parse,
  },
};
