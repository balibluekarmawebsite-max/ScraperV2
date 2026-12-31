// Unit tests for src/reports/yearlyActuals.js extractActualsFromCsv — the pure CSV → monthly
// actuals step of the analytics backfill. No browser, no network. Builds a synthetic CSV in the
// exact layout src/reports/yearlyForecastRoomOccupancy.js emits (header + daily rows + summary
// rows + a revList Period/Room Revenue block), including quoted comma-grouped revenue, a trailing
// "Total" column, and a zero month that must be skipped.

const { extractActualsFromCsv, parseCsv } = require('../src/reports/yearlyActuals');

let pass = 0, fail = 0;
const check = (n, c) => { if (c) { pass++; console.log(`✅ ${n}`); } else { fail++; console.log(`❌ ${n}`); } };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const cell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

function buildCsv({ sold, occ, arr, rev, includeArr = true, total = true }) {
  const head = ['Date', ...MONTHS];
  if (total) head.push('Total');
  const row = (label, vals) => { const r = [label, ...vals]; if (total) r.push(''); return r; };
  const rows = [head];
  rows.push(row('1', MONTHS.map(() => '5')));          // a daily row (noise)
  rows.push(row('31', MONTHS.map(() => '6')));         // another daily row
  rows.push(row('=====', MONTHS.map(() => '')));       // separator (ignored)
  rows.push(row('Room Available', MONTHS.map(() => '450')));
  rows.push(row('Room Occupied', sold));
  rows.push(row('Occupancy (%)', occ));
  if (includeArr) rows.push(row('ARR', arr));
  // Two 6-month revList blocks (Jan–Jun, Jul–Dec), exactly as VHP emits them.
  rows.push(['Period', ...MONTHS.slice(0, 6)]);
  rows.push(['Room Revenue', ...rev.slice(0, 6)]);
  rows.push(['Period', ...MONTHS.slice(6)]);
  rows.push(['Room Revenue', ...rev.slice(6)]);
  return rows.map((r) => r.map(cell).join(',')).join('\r\n');
}

// Jan is 0/0 (must be skipped); Feb carries the decimal-occupancy + comma-number checks;
// Mar's rnSold has a thousands comma.
const sold = ['0', '300', '1,234', '320', '330', '340', '350', '360', '370', '380', '390', '400'];
const occ = ['0', '70.1', '68.2', '69.3', '70.4', '71.5', '72.6', '73.7', '74.8', '75.9', '76.1', '77.42'];
const arr = ['0', '1,333,333', '1000', '1000', '1000', '1000', '1000', '1000', '1000', '1000', '1000', '1000'];
const rev = ['0', '400,000,000', '300,000,000', '300,000,000', '300,000,000', '300,000,000',
  '300,000,000', '300,000,000', '300,000,000', '300,000,000', '300,000,000', '300,000,000'];

const res = extractActualsFromCsv('\uFEFF' + buildCsv({ sold, occ, arr, rev }));
const byMonth = Object.fromEntries(res.months.map((m) => [m.month, m]));

check('Jan (0 rnSold / 0 revenue) is skipped', !byMonth[1]);
check('11 months extracted (Feb..Dec)', res.months.length === 11);
check('months are sorted ascending', res.months.map((m) => m.month).join(',') === '2,3,4,5,6,7,8,9,10,11,12');
check('Feb rnSold = 300', byMonth[2] && byMonth[2].rnSold === 300);
check('Feb occupancy = 70.1 (decimal kept)', byMonth[2] && byMonth[2].occupancy === 70.1);
check('Feb adr = 1333333 (commas stripped)', byMonth[2] && byMonth[2].adr === 1333333);
check('Feb revenue = 400000000 (commas stripped, is a Number)', byMonth[2] && byMonth[2].revenue === 400000000 && typeof byMonth[2].revenue === 'number');
check('Mar rnSold = 1234 (thousands comma in a count)', byMonth[3] && byMonth[3].rnSold === 1234);
check('Dec occupancy = 77.42', byMonth[12] && byMonth[12].occupancy === 77.42);
check('no month number above 12 (Total column ignored)', res.months.every((m) => m.month >= 1 && m.month <= 12));
check('labels: rnSold = "Room Occupied"', res.labelsFound.rnSold === 'Room Occupied');
check('labels: occupancy = "Occupancy (%)"', res.labelsFound.occupancy === 'Occupancy (%)');
check('labels: revenue = "Room Revenue"', res.labelsFound.revenue === 'Room Revenue');
check('labels: adr = "ARR"', res.labelsFound.adr === 'ARR');
check('revBlocks counted = 2', res.revBlocks === 2);
check('Jul revenue filled from the 2nd revList block', byMonth[7] && byMonth[7].revenue === 300000000);
check('Dec revenue filled from the 2nd revList block', byMonth[12] && byMonth[12].revenue === 300000000);
check('every extracted month has a numeric revenue (both blocks merged)', res.months.every((m) => typeof m.revenue === 'number'));

// Scenario B — no ADR row at all: adr is omitted and a warning is raised (dashboard derives adr).
const resNoArr = extractActualsFromCsv(buildCsv({ sold, occ, arr, rev, includeArr: false }));
check('no ADR row -> adr key omitted', resNoArr.months.every((m) => m.adr === undefined));
check('no ADR row -> warning raised', resNoArr.warnings.some((w) => /ADR|ARR/i.test(w)));
check('no ADR row -> rnSold/occupancy/revenue still extracted', resNoArr.months.length === 11 && resNoArr.months[0].revenue === 400000000);

// parseCsv: a quoted field with commas is one field.
const pr = parseCsv('a,"1,234,567",c');
check('parseCsv keeps a quoted comma-field intact', pr[0].length === 3 && pr[0][1] === '1,234,567');

console.log(`\n${fail ? '❌ ANALYTICS ACTUALS TESTS FAILED' : '✅ ANALYTICS ACTUALS TESTS PASSED'} (${pass} passed, ${fail} failed)`);
process.exit(fail ? 1 : 0);
