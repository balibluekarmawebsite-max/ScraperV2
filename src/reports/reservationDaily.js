// Reservation DAILY FEED -> POST /api/daily/reservation  {property, pickups[], arrivals[]}
//
// VHP pages, merged (a "jsonFeed" with sub-pulls, driven by src/run.js):
//
//   arrivals : /fr/reservation -> the Arrival List JSON (/vhpFOR/arlDisp6), pulled over
//              yesterday..tomorrow (the list is date-range driven), then DISTINCT rooms
//              counted per arrival date. Row JSON keys (seen live): ankunft = arrival
//              date, zinr = room.
//
//              VHP's default status view ("Reservation") only lists guests who have NOT
//              yet arrived, so yesterday's arrivals — now checked in — read 0 there. The
//              production Python scraper works around this with a SECOND pull in the
//              "In House Guest" view and UNIONS the rooms. We mirror that with two
//              sub-pulls on the same page, switched via the status q-select
//              (data-cy='reservation-status-input'):
//                arrivals_res     (status "Reservation")     -> today + tomorrow
//                arrivals_inhouse (status "In House Guest")   -> yesterday's arrived rooms
//              arrivals_inhouse is BEST-EFFORT (optional): if the in-house view can't be
//              reached we still post arrivals (today/tomorrow correct), with yesterday
//              degraded — and the summary reports whether it contributed, so a silent
//              yesterday=0 is always visible in the run log.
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

// the status q-select on /fr/reservation has no visible label — key it by data-cy.
const STATUS_CY = 'reservation-status-input';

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

const ARR_JSON = {
  url: RES_URL,
  mode: 'json',
  captureUrl: '/vhpFOR/arlDisp6',
  rowsPath: 'response.arlList.arl-list',
};

const subpulls = [
  {
    // default "Reservation" view: guests not yet arrived -> today + tomorrow. This view
    // IS date-range driven, so pull the 3-day window and require the captured arlDisp6
    // to COVER it (run.js waits for an fdate1..fdate2 spanning start..end), else arrivals
    // would under-count. periodRequired is satisfied by the status switch AND the window.
    key: 'arrivals_res',
    ...ARR_JSON,
    filters: { dropdowns: { [STATUS_CY]: 'Reservation' }, period: { from_days: -1, to_days: 1 } },
    periodRequired: true,
    windowKeys: { from: 'response.fdate1', to: 'response.fdate2' },
  },
  {
    // "In House Guest" view: everyone currently checked in -> recovers YESTERDAY's
    // arrived rooms. This view has NO date field (it's "who is in the hotel now"), so we
    // apply ONLY the status switch — no period, no window check — capture every in-house
    // row, and let build()'s distinctRoomsByDate keep only arrivals dated yesterday.
    // periodRequired stays true but is satisfied by the status switch alone (a FAILED
    // switch sets periodOk=false and blocks, so we never mislabel the default view as
    // in-house). best-effort: a failure here still posts arrivals (today/tomorrow),
    // with yesterday degraded and the summary saying so.
    key: 'arrivals_inhouse',
    ...ARR_JSON,
    filters: { dropdowns: { [STATUS_CY]: 'In House Guest' } },
    periodRequired: true,
    optional: true,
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
// { arrivals_res: {rows}, arrivals_inhouse?: {rows}, pickups?: {rows} }; ctx is
// { property, today }. Arrivals = DISTINCT rooms per date across the UNION of both
// status views (distinctRoomsByDate de-dupes a room seen in both views for a date).
function build(sub, ctx) {
  const today = ctx.today || new Date();
  const dates = dj.prevTodayTomorrow(today); // [yesterday, today, tomorrow] ISO

  const resRows = (sub.arrivals_res && sub.arrivals_res.rows) || [];
  const inhouseRows = (sub.arrivals_inhouse && sub.arrivals_inhouse.rows) || [];
  const arrivalRows = resRows.concat(inhouseRows);
  const pickupRows = (sub.pickups && sub.pickups.rows) || [];

  const arrivals = dj.distinctRoomsByDate(arrivalRows, 'ankunft', 'zinr', dates);
  const pickups = dj.aggregatePickupsByCreation(pickupRows, PICKUP_COLS);

  const payload = dj.buildReservationPayload(ctx.property, pickups, arrivals);
  // whether the in-house pass ran is surfaced so a silent yesterday=0 is visible.
  // run.js marks a skipped optional sub-pull with `.skipped`; an empty `rows` array
  // is truthy, so test for the skip marker, not the rows.
  const inhouseOk = !!(sub.arrivals_inhouse && !sub.arrivals_inhouse.skipped);
  return {
    payload,
    summary: {
      arrivals,
      inhouseView: inhouseOk ? `${inhouseRows.length} rows` : 'SKIPPED (yesterday may under-count)',
      pickupAgents: pickups.length,
      pickupRoomNights: pickups.reduce((s, p) => s + (p.roomNights || 0), 0),
      topPickups: pickups.slice(0, 5),
    },
  };
}

module.exports = { feed: 'reservation', subpulls, build, PICKUP_COLS };
