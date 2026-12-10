// Pure aggregation test for the departure feed's build(). Verifies the three-day assembly
// (yesterday=departed view, today=either view de-duped, tomorrow=expected view) without any
// browser — the scrape is mocked as sub-pull rows.
const assert = require('assert');
const dep = require('../src/reports/departureDaily');

// Fixed "today" = 2026-12-09 (local) -> yesterday 12-08, today 12-09, tomorrow 12-10.
const today = new Date(2026, 11, 9);
const Y = '2026-12-08';
const T = '2026-12-09';
const M = '2026-12-10';
const D = dep.DEP_COLS.departureKey; // 'abreise' (telop1List departure-date field, ISO)
const R = dep.DEP_COLS.roomKey;      // 'zinr'    (telop1List room field)
const row = (date, rm) => ({ [D]: date, [R]: rm });

console.log('Running departure build() tests...');

// 1. Basic split: exp carries today+tomorrow, departed carries yesterday (+today).
let sub = {
  exp: { rows: [row(T, '101'), row(T, '102'), row(M, '201')] },
  departed: { rows: [row(Y, '301'), row(Y, '302'), row(Y, '302'), row(T, '103')] }, // 302 dup
};
let out = dep.build(sub, { property: 'bkv', today });
assert.deepStrictEqual(out.summary.departures, [
  { date: Y, rooms: 2 }, // 301, 302 distinct
  { date: T, rooms: 3 }, // exp 101,102 + departed 103
  { date: M, rooms: 1 }, // 201
], 'case1 departures');
assert.strictEqual(out.payload.property, 'BKV', 'property upper-cased');
assert.ok(!('snapshotDate' in out.payload), 'snapshotDate omitted (dashboard defaults to yesterday)');
assert.deepStrictEqual(out.payload.departures, out.summary.departures, 'payload carries departures');

// 2. Today DE-DUPES a room present in BOTH views that day.
sub = {
  exp: { rows: [row(T, '101'), row(T, '102')] },
  departed: { rows: [row(T, '102'), row(T, '103')] }, // 102 in both views
};
out = dep.build(sub, { property: 'bkdu', today });
assert.strictEqual(out.summary.departures[1].rooms, 3, 'today deduped across views (101,102,103)');

// 3. Departed pull SKIPPED -> yesterday reads 0, today from exp only, summary says so.
sub = {
  exp: { rows: [row(T, '101'), row(M, '201')] },
  departed: { rows: [], skipped: 'period not verified' },
};
out = dep.build(sub, { property: 'bkdu', today });
assert.strictEqual(out.summary.departures[0].rooms, 0, 'yesterday 0 when departed skipped');
assert.strictEqual(out.summary.departures[1].rooms, 1, 'today from exp only');
assert.ok(/SKIPPED/.test(out.summary.detail.join(' ')), 'summary notes the skipped departed pass');

// 4. All empty -> all zero (a genuinely quiet day still posts 0/0/0).
out = dep.build({ exp: { rows: [] }, departed: { rows: [] } }, { property: 'bkubud', today });
assert.deepStrictEqual(out.summary.departures.map((d) => d.rooms), [0, 0, 0], 'all zero on empty');

console.log('✅ DEPARTURE build() TESTS PASSED');
