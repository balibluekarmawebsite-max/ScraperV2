// Unit tests for src/reports/dailyJson — the derived daily-feed aggregation +
// payload builders (reservation + departure). A faithful port of the production
// scraper's test_daily_json.py, so the JS math is checked against the SAME cases the
// Python shipped with. Pure: no browser, no network, fixed dates. Part of `npm test`.
const dj = require('../src/reports/dailyJson');

let failed = 0;
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => deepEqual(x, b[i]));
  }
  if (a && b && typeof a === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}
const show = (v) => (typeof v === 'object' ? JSON.stringify(v) : String(v));
function check(cond, name) {
  console.log((cond ? '  ok: ' : '  FAIL: ') + name);
  if (!cond) failed++;
}
const eq = (name, got, want) => {
  const ok = deepEqual(got, want);
  if (!ok) console.log(`  FAIL: ${name}\n        got  ${show(got)}\n        want ${show(want)}`);
  else console.log('  ok: ' + name);
  if (!ok) failed++;
};
const contains = (arr, obj) => arr.some((e) => deepEqual(e, obj));

// --- date helpers -----------------------------------------------------------
// Python ref date = 2026-10-30 (JS months 0-based -> 9 = October).
eq('prevTodayTomorrow -> yesterday/today/tomorrow ISO',
  dj.prevTodayTomorrow(new Date(2026, 9, 30)),
  ['2026-10-29', '2026-10-30', '2026-10-31']);

eq('toIso DD/MM/YY', dj.toIso('29/10/26'), '2026-10-29');
eq('toIso DD/MM/YYYY', dj.toIso('29/10/2026'), '2026-10-29');
eq('toIso passthrough ISO', dj.toIso('2026-10-29'), '2026-10-29');
eq("toIso '29 Oct 2026'", dj.toIso('29 Oct 2026'), '2026-10-29');
eq('toIso drops time part', dj.toIso('29/10/26 14:30'), '2026-10-29');
check(dj.toIso('') === null && dj.toIso('garbage') === null, 'toIso bad -> null');
eq('toIso date obj', dj.toIso(new Date(2026, 9, 29)), '2026-10-29');

// --- pickups: group by raw agent, sum nights, count reservations ------------
const rows = [
  { Agent: 'Booking.com', Nights: '3' },
  { Agent: 'Booking.com', Nights: '2' },
  { Agent: 'Expedia', Nights: '5' },
  { Agent: 'Direct', Nights: '1' },
  { Agent: 'Expedia', Nights: '1' },
];
const pk = dj.aggregatePickups(rows, 'Agent', 'Nights');
eq('pickups: top by roomNights (Expedia 6/2)', pk[0],
  { agent: 'Expedia', roomNights: 6, reservations: 2 });
check(contains(pk, { agent: 'Booking.com', roomNights: 5, reservations: 2 }),
  'pickups: Booking.com 5 nights / 2 reservations');
check(contains(pk, { agent: 'Direct', roomNights: 1, reservations: 1 }), 'pickups: Direct 1/1');
eq('pickups: sorted by roomNights desc', pk.map((e) => e.agent),
  ['Expedia', 'Booking.com', 'Direct']);

const pernight = [
  { Agent: 'Expedia', Nights: '1', ResID: 'R1' },
  { Agent: 'Expedia', Nights: '1', ResID: 'R1' },
  { Agent: 'Expedia', Nights: '1', ResID: 'R2' },
];
eq('pickups: resid_key -> distinct reservation count (2), nights summed (3)',
  dj.aggregatePickups(pernight, 'Agent', 'Nights', 'ResID'),
  [{ agent: 'Expedia', roomNights: 3, reservations: 2 }]);

eq('pickups: empty -> []', dj.aggregatePickups([], 'Agent', 'Nights'), []);

const raw = [{ Agent: '  Mr. Smith / TA  ', Nights: '2' }, { Agent: '', Nights: '1' }];
const pr = dj.aggregatePickups(raw, 'Agent', 'Nights');
check(pr.some((e) => e.agent === 'Mr. Smith / TA'), 'pickups: raw agent name kept');
check(pr.some((e) => e.agent === ''), 'pickups: blank agent still counted');

// --- rooms by date: count rows, or sum a rooms column -----------------------
const dates = ['2026-10-29', '2026-10-30', '2026-10-31'];
const arr = [
  { Arrival: '29/10/26' }, { Arrival: '29/10/26' }, { Arrival: '30/10/26' },
  { Arrival: '01/11/26' }, // outside the 3-day window -> ignored
];
eq('count_rooms_by_date: counts rows per date, zero filled',
  dj.countRoomsByDate(arr, 'Arrival', dates),
  [{ date: '2026-10-29', rooms: 2 }, { date: '2026-10-30', rooms: 1 }, { date: '2026-10-31', rooms: 0 }]);

const arr2 = [{ Date: '2026-10-30', Rooms: '4' }, { Date: '2026-10-30', Rooms: '3' }];
const by2 = dj.countRoomsByDate(arr2, 'Date', dates, 'Rooms');
eq('count_rooms_by_date: sums a rooms column (4+3=7)', by2[1], { date: '2026-10-30', rooms: 7 });

// --- pickups BY CREATION DATE (RN = Night x Qty, exclude Cancelled/No-show) --
const cre = [
  { 'Reservation Name': 'BOOKING.COM  ', Night: '3', 'Room Quantity': '1', 'Reservation Number': '101', 'Reservation Status': 'Guaranteed' },
  { 'Reservation Name': 'BOOKING.COM  ', Night: '2', 'Room Quantity': '2', 'Reservation Number': '102', 'Reservation Status': 'Guaranteed' },
  { 'Reservation Name': 'G2 TRAVEL', Night: '4', 'Room Quantity': '1', 'Reservation Number': '103', 'Reservation Status': 'Guaranteed' },
  { 'Reservation Name': 'Expedia', Night: '5', 'Room Quantity': '1', 'Reservation Number': '104', 'Reservation Status': 'Cancelled by BookEngine' },
  { 'Reservation Name': 'Expedia', Night: '2', 'Room Quantity': '1', 'Reservation Number': '105', 'Reservation Status': 'No-Show' },
  { 'Reservation Name': '', Night: 'NIGHT: 12', 'Room Quantity': '', 'Reservation Number': '', 'Reservation Status': '' }, // TOTAL row -> skipped
];
const cp = dj.aggregatePickupsByCreation(cre, {
  agentKey: 'Reservation Name', nightKey: 'Night', qtyKey: 'Room Quantity',
  residKey: 'Reservation Number', statusKey: 'Reservation Status',
  excludeStatuses: ['cancel', 'no show'],
});
check(contains(cp, { agent: 'BOOKING.COM', roomNights: 7, reservations: 2 }),
  'pickups-by-creation: BOOKING.COM 3x1+2x2 = 7 RN / 2 res');
check(contains(cp, { agent: 'G2 TRAVEL', roomNights: 4, reservations: 1 }),
  'pickups-by-creation: G2 TRAVEL 4 / 1');
check(cp.every((e) => e.agent !== 'Expedia'),
  'pickups-by-creation: Cancelled + No Show excluded (Expedia gone)');
check(cp[0].agent === 'BOOKING.COM', 'pickups-by-creation: sorted by RN desc');

const gdup = [
  { 'Reservation Name': 'ALARIC', Night: '2', 'Room Quantity': '1', 'Reservation Number': '201', 'Reservation Status': 'Guaranteed' },
  { 'Reservation Name': 'ALARIC', Night: '2', 'Room Quantity': '1', 'Reservation Number': '201', 'Reservation Status': 'Guaranteed' },
];
eq('pickups-by-creation: guest rows de-duped per reservation (2 RN / 1 res)',
  dj.aggregatePickupsByCreation(gdup, {
    agentKey: 'Reservation Name', nightKey: 'Night', qtyKey: 'Room Quantity', residKey: 'Reservation Number',
  }),
  [{ agent: 'ALARIC', roomNights: 2, reservations: 1 }]);

// --- agent name normalization -----------------------------------------------
eq('normalize: trailing spaces', dj.normalizeAgent('BOOKING.COM  '), 'BOOKING.COM');
eq('normalize: trailing comma', dj.normalizeAgent('G2 TRAVEL, '), 'G2 TRAVEL');
eq("normalize: 'ALARIC,' -> 'ALARIC'", dj.normalizeAgent('ALARIC, '), 'ALARIC');
eq('normalize: individual reservation', dj.normalizeAgent('[INDIVIDUAL RESERVATION], '), '[INDIVIDUAL RESERVATION]');
eq('normalize: empty', dj.normalizeAgent(''), '');

// --- reservation-grid pickups (guest-row duplication like the real data) -----
const res = [
  { 'Rsv No': '7294', 'Reservation Name': 'ALARIC, ', 'Room Number': '505', Arrival: '30/10/26', Nights: '5' },
  { 'Rsv No': '7294', 'Reservation Name': 'ALARIC, ', 'Room Number': '505', Arrival: '30/10/26', Nights: '5' }, // AccGuest
  { 'Rsv No': '8742', 'Reservation Name': 'BOOKING.COM  ', 'Room Number': '201', Arrival: '30/10/26', Nights: '2' },
  { 'Rsv No': '8742', 'Reservation Name': 'BOOKING.COM  ', 'Room Number': '201', Arrival: '30/10/26', Nights: '2' },
  { 'Rsv No': '9116', 'Reservation Name': '[INDIVIDUAL RESERVATION], ', 'Room Number': '501', Arrival: '30/10/26', Nights: '3' },
  { 'Rsv No': '9116', 'Reservation Name': '[INDIVIDUAL RESERVATION], ', 'Room Number': '501', Arrival: '30/10/26', Nights: '3' },
  { 'Rsv No': '9517', 'Reservation Name': '[INDIVIDUAL RESERVATION], ', 'Room Number': '504', Arrival: '30/10/26', Nights: '1' },
];
check(dj.dedupeReservationRooms(res, 'Rsv No', 'Room Number').length === 4,
  'dedupe: 7 guest rows -> 4 reservation-rooms');

const rpk = dj.aggregatePickupsReservations(res, 'Reservation Name', 'Rsv No', 'Room Number', 'Nights');
check(contains(rpk, { agent: 'ALARIC', roomNights: 5, reservations: 1 }),
  'res pickups: ALARIC 5 nights / 1 reservation (not 10/2)');
check(contains(rpk, { agent: 'BOOKING.COM', roomNights: 2, reservations: 1 }), 'res pickups: BOOKING.COM 2 / 1');
check(contains(rpk, { agent: '[INDIVIDUAL RESERVATION]', roomNights: 4, reservations: 2 }),
  'res pickups: INDIVIDUAL 4 nights (3+1) / 2 reservations');
check(rpk[0].agent === 'ALARIC', 'res pickups: sorted by roomNights desc');

eq('distinct_rooms_by_date: 4 distinct rooms on 30/10, zero elsewhere',
  dj.distinctRoomsByDate(res, 'Arrival', 'Room Number', dates),
  [{ date: '2026-10-29', rooms: 0 }, { date: '2026-10-30', rooms: 4 }, { date: '2026-10-31', rooms: 0 }]);

// --- payload envelopes ------------------------------------------------------
const rp = dj.buildReservationPayload('bkv', pk, by2);
check(rp.property === 'BKV', 'reservation payload: property upper-cased');
check(!('snapshotDate' in rp), 'reservation payload: snapshotDate OMITTED (dashboard defaults to yesterday)');
check(deepEqual(rp.pickups, pk) && deepEqual(rp.arrivals, by2), 'reservation payload: carries pickups + arrivals');

const dp = dj.buildDeparturePayload('BKDS', by2, '2026-10-25');
check(dp.property === 'BKDS', 'departure payload: property');
check(dp.snapshotDate === '2026-10-25', 'departure payload: EXPLICIT snapshotDate (backfill) honored');
check(!('snapshotDate' in dj.buildDeparturePayload('BKV', by2)), 'departure payload: snapshotDate omitted when not given');
check(deepEqual(dp.departures, by2), 'departure payload: carries departures');

// --- readCsvRows: VHP's blank-line + empty-row preamble before the header --------
// Mirrors the real reservation/departure export (FAKE names — no real PII).
const resCsv = '﻿'
  + '\r\n'
  + '"","","","","","",""\r\n'
  + '"Rsv No","Reservation Name","Guest Name","Room Number","Arrival","Departure","Nights"\r\n'
  + '"7294","ALARIC, ","Guest One MRS","505","30/10/26","04/11/26","5"\r\n'
  + '"7294","ALARIC, ","Guest Two MR","505","30/10/26","04/11/26","5"\r\n'
  + '"8742","BOOKING.COM  ","Guest Three MR","201","29/10/26","01/11/26","2"\r\n'
  + '\r\n' // blank separator row in the middle
  + '"9517","G2 TRAVEL","Guest Four","504","31/10/26","01/11/26","1"\r\n';
const prows = dj.readCsvRows(resCsv);
check(prows.length === 4, 'readCsvRows: skips preamble + blank rows -> 4 data rows');
check(prows[0]['Rsv No'] === '7294' && prows[0]['Reservation Name'] === 'ALARIC, ',
  'readCsvRows: header mapped correctly past the empty preamble (value kept verbatim)');
check(dj.parseCsv('"Booking.com, T&T","x"\r\n')[0][0] === 'Booking.com, T&T',
  'parseCsv: comma inside quotes stays one field');
const pkReal = dj.aggregatePickupsReservations(prows, 'Reservation Name', 'Rsv No', 'Room Number', 'Nights');
check(contains(pkReal, { agent: 'ALARIC', roomNights: 5, reservations: 1 }),
  'readCsvRows+pickups: ALARIC 5/1 (guest rows collapsed)');
eq('readCsvRows+arrivals: 1 distinct room each on 29/30/31',
  dj.distinctRoomsByDate(prows, 'Arrival', 'Room Number', dates),
  [{ date: '2026-10-29', rooms: 1 }, { date: '2026-10-30', rooms: 1 }, { date: '2026-10-31', rooms: 1 }]);

// read_csv_rows also handles the 'Reservation By Creation Date' TITLE preamble.
const creCsv = '﻿'
  + 'BALI BLUE KARMA\r\n'
  + 'Jl. Address,,,,,,,,,,,,Date: 03/11/2026\r\n'
  + '\r\n'
  + 'Tel +62,,,,Period: 02/11/26 - 02/11/26\r\n'
  + 'Reservation By Creation Date\r\n'
  + '\r\n'
  + '"No","Created Date","Reservation Number","Reservation Name","Night","Room Quantity","Status"\r\n'
  + '"1","2026-11-02","24099","EXPEDIA  ","5","1","Guaranted"\r\n'
  + '"2","2026-11-02","24100","ALARIC","4","1","Guaranted"\r\n';
const crows = dj.readCsvRows(creCsv);
check(crows.length === 2, 'readCsvRows: skips the TITLE preamble -> 2 data rows');
check(crows[0]['Reservation Name'] === 'EXPEDIA  ' && crows[0].Night === '5',
  'readCsvRows: creation-date header mapped past the title lines');

console.log(failed === 0 ? '\nreservationDaily: ALL PASS' : `\nreservationDaily: ${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
