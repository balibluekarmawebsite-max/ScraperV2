// Parser test — runs with plain Node, no test framework, no Playwright.
//   node test/parser.test.js
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { parse } = require('../src/reports/yearlyForecastRoomOccupancy');

const sample = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'annualFcast.sample.json'), 'utf8')
);

const { csv, months } = parse(sample);
const lines = csv.split('\r\n');

function expectLine(actual, expected, label) {
  assert.strictEqual(actual, expected, `${label}\n  expected: ${expected}\n  actual:   ${actual}`);
  console.log('  ok:', label);
}

console.log('Running parser tests...');

// Month headers
assert.deepStrictEqual(months, ['Dec','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov'], 'months');
console.log('  ok: month headers');

expectLine(lines[0], 'Date,Dec,Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov', 'header row');

// Day 1 -> coom values trimmed
expectLine(lines[1], '1,15,3,2,12,3,2,0,6,8,0,0,0', 'day 1');

// Day 31 -> blanks preserved for months without a 31st (Feb, Apr, Jun, Sep, Nov)
expectLine(lines[2], '31,3,1,,3,,6,,8,0,,0,', 'day 31 (blank non-existent days)');

// Separator row (tag 32, "=====") must be skipped
assert.ok(!csv.includes('======='), 'separator row should be skipped');
console.log('  ok: separator skipped');

// Summary rows
expectLine(lines[3], 'Room Occupied,246,141,163,168,93,111,101,89,84,27,81,0', 'Room Occupied');
expectLine(lines[4], 'Occupancy (%),39.68,22.74,29.11,27.10,15.50,17.90,16.83,14.35,13.55,4.50,13.06,0.00', 'Occupancy %');
expectLine(lines[5], 'SaleRoom w/ OOO,594,,,,,,,,,,,', 'SaleRoom w/ OOO');

// Revenue row: remapped into month order, commas quoted
expectLine(
  lines[6],
  'Room Revenue,"430,192,568","236,985,722","258,530,884","384,947,441","178,909,385","225,197,227","248,981,398","211,601,409","214,873,803","71,462,868","169,011,530",0',
  'Room Revenue (remapped + quoted)'
);

console.log('\n✅ ALL PARSER TESTS PASSED');
