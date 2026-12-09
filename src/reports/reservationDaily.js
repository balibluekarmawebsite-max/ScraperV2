// Reservation DAILY FEED -> POST /api/daily/reservation  {property, pickups[], arrivals[]}
//
// Two VHP pages, merged (a "jsonFeed" with two sub-pulls, driven by src/run.js):
//
//   arrivals : /fr/reservation            -> the Arrival List JSON (/vhpFOR/arlDisp6),
//              pulled over yesterday..tomorrow in ONE shot (the list is date-range
//              driven), then DISTINCT rooms counted per arrival date.
//              Row JSON keys (seen live): ankunft = arrival date, zinr = room.
//
//   pickups  : /fr/reservation-by-creation-date -> native "Export to CSV" of bookings
//              CREATED yesterday. The grid JSON (/vhpFOR/resList2) carries no
//              Night / Room Quantity, so — like the production Python scraper — we read
//              the EXPORTED CSV, whose columns do. roomNights = sum(Night x Qty) per
//              agent; Cancelled / No-show rows dropped; de-duped per reservation.
//              Pickups are BEST-EFFORT (optional): if the export fails we still post
//              arrivals, exactly as the Python's run_reservation does.
//
// snapshotDate is omitted so the dashboard keys the data to yesterday (WITA). All the
// aggregation is the pure, unit-tested code in ./dailyJson.
const dj = require('./dailyJson');

const RES_URL = 'https://e1-vhp.com/fr/reservation';
const CRE_URL = 'https://e1-vhp.com/fr/reservation-by-creation-date';

// pickups CSV columns — pinned from the production scraper's config (vhpscraperdata
// config.py: pickups_source). Verified against the live export at build time.
const PICKUP_COLS = {
  agentKey: 'Reservation Name',
  nightKey: 'Night',
  qtyKey: 'Room Quantity',
  residKey: 'Reservation Number',
  statusKey: 'Reservation Status',
  excludeStatuses: ['cancel', 'no show', 'no-show'],
};

const subpulls = [
  {
    key: 'arrivals',
    url: RES_URL,
    mode: 'json',
    captureUrl: '/vhpFOR/arlDisp6',
    rowsPath: 'response.arlList.arl-list',
    // the Arrival List is date-range driven; pull the whole 3-day window at once.
    filters: { period: { from_days: -1, to_days: 1 } }, // yesterday .. tomorrow
    periodRequired: true,
    // the captured arlDisp6 must COVER the window, else arrivals would under-count;
    // run.js waits for a response whose fdate1..fdate2 spans start..end.
    windowKeys: { from: 'response.fdate1', to: 'response.fdate2' },
  },
  {
    key: 'pickups',
    url: CRE_URL,
    mode: 'csv',
    filters: { period: { days_back: 1, include_today: false } }, // created yesterday (Bali local)
    periodRequired: true,
    optional: true, // best-effort — a pickups failure still posts arrivals
  },
];

// Combine the sub-pull results into the dashboard payload. `sub` is
// { arrivals: {rows}, pickups: {rows} }; ctx is { property, today }.
function build(sub, ctx) {
  const today = ctx.today || new Date();
  const dates = dj.prevTodayTomorrow(today); // [yesterday, today, tomorrow] ISO
  const arrivalRows = (sub.arrivals && sub.arrivals.rows) || [];
  const pickupRows = (sub.pickups && sub.pickups.rows) || [];

  const arrivals = dj.distinctRoomsByDate(arrivalRows, 'ankunft', 'zinr', dates);
  const pickups = dj.aggregatePickupsByCreation(pickupRows, PICKUP_COLS);

  const payload = dj.buildReservationPayload(ctx.property, pickups, arrivals);
  return {
    payload,
    summary: {
      arrivals,
      pickupAgents: pickups.length,
      pickupRoomNights: pickups.reduce((s, p) => s + (p.roomNights || 0), 0),
      topPickups: pickups.slice(0, 5),
    },
  };
}

module.exports = { feed: 'reservation', subpulls, build, PICKUP_COLS };
