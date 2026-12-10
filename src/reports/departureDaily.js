// Departure DAILY FEED -> POST /api/daily/departure  {property, departures[{date,rooms}x3]}
//
// VHP's Telephone-Operator page (/to/telephone-operator). It's an operational page (no
// SEARCH form) that loads its grid from a JSON API — POST /vhpTO/telop1List, returning
// response.telopList.telop-list[], one row per in-house/expected/departed guest. Each row
// already carries the departure date (`abreise`, ISO e.g. "2026-12-11") and the room
// (`zinr`, e.g. "BER"), so — like the reservation feed riding arlDisp6 — we ride that JSON
// instead of exporting a CSV. That sidesteps this page's two CSV hazards: letter-coded
// rooms (a digit heuristic would read them as 0) and the export's long hang on an empty day.
//
// The grid is scoped by a "Display" view switch (an external-label q-select) plus a date
// filter. Switching the view RE-FIRES telop1List with a filtered set (confirmed by probe):
//
//   exp      : Display = "Expected Departure", To Date = TOMORROW -> guests expected to
//              depart ON OR BEFORE tomorrow; split by `abreise` into today + tomorrow.
//
//   departed : Display = "Departed", range YESTERDAY..TODAY -> guests already checked out
//              (yesterday's departures + any that already left today). Best-effort
//              (optional): if it can't be read, today+tomorrow still post and yesterday
//              reads 0 — the summary says so.
//
// rowWindow is a SAFETY GATE for the capture: the page briefly serves a wider "In-house"
// snapshot (every current guest, departures far in the future) before the view switch, so
// run.js accepts a telop1List response only when its latest `abreise` is within the view's
// upper bound (<= tomorrow for exp, <= today for departed) — the stale snapshot is rejected
// rather than miscounted. Then departures = [ yesterday (departed), today (either view,
// de-duped by room), tomorrow (expected) ], each = DISTINCT rooms on that departure date.
// snapshotDate is omitted so the dashboard keys the data to yesterday (WITA). All the
// aggregation is the pure, unit-tested code in ./dailyJson.
const dj = require('./dailyJson');

const TO_URL = 'https://e1-vhp.com/to/telephone-operator';

// The Display-view switch is a q-select whose label ("Display") is an external heading
// ABOVE the control (no label inside, no data-cy) — filters.setDropdown locates it via
// byExternalLabel. Options include "In-house Guest" / "Expected Departure" / "Departed".
const DISPLAY_LABEL = 'Display';

// telop1List JSON fields (VHP's internal German-ish keys, same family as reservation's
// arlDisp6): `abreise` = departure date (ISO), `zinr` = room. Kept in DEP_COLS so the
// pure build() + its unit test read the same keys.
const DEP_COLS = { departureKey: 'abreise', roomKey: 'zinr' };

// Shared capture config for both pulls: intercept the telop1List JSON and read its rows.
const TELOP = {
  url: TO_URL,
  mode: 'json',
  captureUrl: '/vhpTO/telop1List',
  rowsPath: 'response.telopList.telop-list',
};

const subpulls = [
  {
    // Expected Departure, To Date = tomorrow -> today + tomorrow (split by `abreise`).
    key: 'exp',
    ...TELOP,
    filters: { dropdowns: { [DISPLAY_LABEL]: 'Expected Departure' }, toDate: { to_days: 1 }, toDateLabel: 'To Date' },
    periodRequired: true,                        // the Display view AND the To Date must both verify
    rowWindow: { dateKey: DEP_COLS.departureKey, toDays: 1 }, // reject the wider in-house snapshot
    emptyOk: true,                               // a day with no expected departures is a legit 0
  },
  {
    // Departed, range yesterday..today -> already-checked-out guests (recovers yesterday).
    key: 'departed',
    ...TELOP,
    filters: { dropdowns: { [DISPLAY_LABEL]: 'Departed' }, period: { from_days: -1, to_days: 0 } },
    periodRequired: true,
    optional: true,                              // best-effort — a failure still posts today+tomorrow
    rowWindow: { dateKey: DEP_COLS.departureKey, toDays: 0 }, // departed rows end today or earlier
    emptyOk: true,
  },
];

// Combine the sub-pull rows into the dashboard payload. `sub` is { exp:{rows}, departed?:{rows} };
// ctx is { property, today }. Each day's rooms = DISTINCT rooms on that departure date
// (distinctRoomsByDate de-dupes a room that shows in both views on the same day).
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
