// Departure DAILY FEED -> POST /api/daily/departure  {property, departures[{date,rooms}x3]}
//
// VHP's Telephone-Operator page (/to/telephone-operator), two CSV pulls, merged (a
// "jsonFeed" driven by src/run.js). Ported from the production Python's run_departure.
//
// The 'To Date' picker only allows TODAY or later (past dates are disabled), and the
// "Expected Departure" view lists guests in-house AS OF that date (so with To Date = T it
// shows everyone expected to depart on or before T). So:
//
//   exp      : Display = "Expected Departure", To Date = TOMORROW -> in-house guests
//              departing <= tomorrow; split by the Departure column into today + tomorrow.
//
//   departed : Display = "Departed", range YESTERDAY..TODAY -> guests already checked out
//              (yesterday's departures, plus any that already left today). Best-effort
//              (optional): if it can't be read, we still post today+tomorrow and yesterday
//              reads 0 — the summary says so.
//
// Then departures = [ yesterday (departed view), today (either view, de-duped by room),
// tomorrow (expected view) ], each = DISTINCT rooms on that departure date. snapshotDate is
// omitted so the dashboard keys the data to yesterday (WITA). All aggregation is the pure,
// unit-tested code in ./dailyJson.
const dj = require('./dailyJson');

const TO_URL = 'https://e1-vhp.com/to/telephone-operator';

// The Display-view switch is a q-select labelled "Display" (Expected Departure / Departed).
const DISPLAY_LABEL = 'Display';

// Telephone-operator CSV columns (read by header). NOTE: VHP misspells the Departure column
// header as "Depature" — matched verbatim, exactly like the production Python's config.
const DEP_COLS = { departureKey: 'Depature', roomKey: 'Room Number' };

const subpulls = [
  {
    // Expected Departure, To Date = tomorrow -> today + tomorrow (split by Departure col).
    key: 'exp',
    url: TO_URL,
    mode: 'csv',
    filters: { dropdowns: { [DISPLAY_LABEL]: 'Expected Departure' }, toDate: { to_days: 1 }, toDateLabel: 'To Date' },
    periodRequired: true, // the Display view AND the To Date must both verify
    emptyOk: true, // a day with no departures has an empty grid -> 0 rooms, not a failure
  },
  {
    // Departed, range yesterday..today -> already-checked-out guests (recovers yesterday).
    key: 'departed',
    url: TO_URL,
    mode: 'csv',
    filters: { dropdowns: { [DISPLAY_LABEL]: 'Departed' }, period: { from_days: -1, to_days: 0 } },
    periodRequired: true,
    optional: true, // best-effort — a failure still posts today+tomorrow
    emptyOk: true,
  },
];

// Combine the sub-pull CSV rows into the dashboard payload. `sub` is
// { exp: {rows}, departed?: {rows} }; ctx is { property, today }. Each day's rooms =
// DISTINCT rooms on that departure date (distinctRoomsByDate de-dupes a room that shows in
// both views on the same day).
function build(sub, ctx) {
  const today = ctx.today || new Date();
  const [y, t, m] = dj.prevTodayTomorrow(today); // [yesterday, today, tomorrow] ISO

  const expRows = (sub.exp && sub.exp.rows) || [];
  const depRows = (sub.departed && sub.departed.rows) || [];
  const roomsOn = (rows, d) =>
    dj.distinctRoomsByDate(rows, DEP_COLS.departureKey, DEP_COLS.roomKey, [d])[0].rooms;

  const departures = [
    { date: y, rooms: roomsOn(depRows, y) },                  // departed view
    { date: t, rooms: roomsOn(expRows.concat(depRows), t) },  // either view, de-duped by room
    { date: m, rooms: roomsOn(expRows, m) },                  // expected view
  ];

  const payload = dj.buildDeparturePayload(ctx.property, departures);
  const departedOk = !!(sub.departed && !sub.departed.skipped);
  return {
    payload,
    summary: {
      departures,
      headline: `departures ${JSON.stringify(departures)}`,
      detail: [
        `expected-departure rows: ${expRows.length}`,
        departedOk ? `departed pass: ${depRows.length} rows` : 'departed pass: SKIPPED (yesterday may under-count)',
      ],
    },
  };
}

module.exports = { feed: 'departure', subpulls, build, DEP_COLS };
