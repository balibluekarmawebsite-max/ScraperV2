// Period/window-safety tests — the guards that stop a wrong-month CSV from ever
// reaching the production dashboard, plus push.js argument parsing. No browser,
// no network. Part of `npm test`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  monthNameToNum, monthNumToName, expectedStartMonth, firstMonthFromCsv, windowStatus,
} = require('../src/lib/period');
const { parseArgs, checkCsvWindow } = require('../src/push');
const reports = require('../config/reports');

let failed = 0;
const check = (name, cond) => { if (cond) { console.log('  ok:', name); } else { console.log('  FAIL:', name); failed++; } };
const eq = (name, got, want) => check(`${name} (got ${JSON.stringify(got)})`, JSON.stringify(got) === JSON.stringify(want));

// ---- monthNameToNum ----
eq('monthNameToNum Jan', monthNameToNum('Jan'), 1);
eq('monthNameToNum JAN', monthNameToNum('JAN'), 1);
eq('monthNameToNum dec', monthNameToNum('dec'), 12);
eq('monthNameToNum January', monthNameToNum('January'), 1);
eq('monthNameToNum "01/01 Jan"', monthNameToNum('01/01 Jan'), 1);
eq('monthNameToNum "  Nov "', monthNameToNum('  Nov '), 11);
eq('monthNameToNum Date->null', monthNameToNum('Date'), null);
eq('monthNameToNum "20"->null', monthNameToNum('20'), null);
eq('monthNameToNum ""->null', monthNameToNum(''), null);
eq('monthNameToNum null->null', monthNameToNum(null), null);

// ---- monthNumToName ----
eq('monthNumToName 1', monthNumToName(1), 'Jan');
eq('monthNumToName 12', monthNumToName(12), 'Dec');

// ---- firstMonthFromCsv (BOM, "Date" in col 0, month in col 1) ----
eq('firstMonth BOM Jan', firstMonthFromCsv('﻿Date,Jan,Feb\r\n1,2,3\r\n'), 1);
eq('firstMonth Dec-start', firstMonthFromCsv('Date,Dec,Jan,Feb\r\n'), 12);
eq('firstMonth "01/01 Jan" header', firstMonthFromCsv('﻿Date,01/01 Jan,01/02 Feb\n'), 1);
eq('firstMonth single col -> null', firstMonthFromCsv('Date\r\n'), null);
eq('firstMonth empty -> null', firstMonthFromCsv(''), null);
eq('firstMonth non-month header -> null', firstMonthFromCsv('Date,Foo,Bar\r\n'), null);

// ---- expectedStartMonth ----
eq('expected calendar_year -> Jan', expectedStartMonth(reports['yearly-forecast']), 1);
eq('expected next_calendar_year -> Jan', expectedStartMonth({ filters: { monthPicker: 'next_calendar_year' } }), 1);
check('expected current_month is 1..12', (() => { const m = expectedStartMonth({ filters: { monthPicker: 'current_month_this_year' } }); return Number.isInteger(m) && m >= 1 && m <= 12; })());
eq('expected no monthPicker -> null', expectedStartMonth({ filters: {} }), null);
eq('expected no filters -> null', expectedStartMonth({}), null);

// ---- windowStatus (ground truth = the data's own first month) ----
check('windowStatus match', windowStatus(1, 1, null).ok === true);
check('windowStatus mismatch (Dec vs Jan) -> BLOCK', windowStatus(1, 12, null).ok === false);
check('windowStatus unreadable + picker ok -> allow', windowStatus(1, null, true).ok === true);
check('windowStatus unreadable + picker failed -> BLOCK', windowStatus(1, null, false).ok === false);
check('windowStatus unreadable + no picker signal -> tolerant allow', windowStatus(1, null, null).ok === true);
check('windowStatus no requirement -> allow', windowStatus(null, 12, false).ok === true);
check('windowStatus mismatch beats a true picker (data wins)', windowStatus(1, 12, true).ok === false);

// ---- checkCsvWindow against the REAL yearly-forecast report (periodRequired) ----
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'win-'));
  const jan = path.join(tmp, 'jan.csv');
  const dec = path.join(tmp, 'dec.csv');
  fs.writeFileSync(jan, '﻿Date,Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec\r\n1,10,,,,,,,,,,,\r\n');
  fs.writeFileSync(dec, '﻿Date,Dec,Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov\r\n1,10,,,,,,,,,,,\r\n');

  check('checkCsvWindow: Jan-start file is allowed', checkCsvWindow(reports['yearly-forecast'], jan).ok === true);
  check('checkCsvWindow: Dec-start file is BLOCKED', checkCsvWindow(reports['yearly-forecast'], dec).ok === false);
  check('checkCsvWindow: missing file is tolerant (ok)', checkCsvWindow(reports['yearly-forecast'], path.join(tmp, 'nope.csv')).ok === true);
  check('checkCsvWindow: report w/o periodRequired is allowed', checkCsvWindow({ section: 'X' }, dec).ok === true);

  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- parseArgs (push.js): the report key must NOT be dropped without --file ----
const pa = (argv) => parseArgs(argv);
check('args: yearly-forecast bkubud -> report=yearly-forecast, hotels=[bkubud]',
  (() => { const a = pa(['yearly-forecast', 'bkubud']); return a.REPORT_KEY === 'yearly-forecast' && JSON.stringify(a.HOTEL_FILTER) === '["bkubud"]' && !a.DRY && !a.ONCE && !a.FORCE && a.FILE === null; })());
check('args: trailing --dry-run still parses report+hotel',
  (() => { const a = pa(['yearly-forecast', 'bkubud', '--dry-run']); return a.DRY && a.REPORT_KEY === 'yearly-forecast' && a.HOTEL_FILTER[0] === 'bkubud'; })());
check('args: leading --dry-run still parses report+hotel',
  (() => { const a = pa(['--dry-run', 'yearly-forecast', 'bkubud']); return a.DRY && a.REPORT_KEY === 'yearly-forecast' && a.HOTEL_FILTER[0] === 'bkubud'; })());
check('args: report only -> no hotel filter',
  (() => { const a = pa(['yearly-forecast']); return a.REPORT_KEY === 'yearly-forecast' && a.HOTEL_FILTER.length === 0; })());
check('args: two hotels',
  (() => { const a = pa(['yearly-forecast', 'bkubud', 'bkseminyak']); return JSON.stringify(a.HOTEL_FILTER) === '["bkubud","bkseminyak"]'; })());
check('args: --file leading keeps report+hotel',
  (() => { const a = pa(['--file', 'out/x.csv', 'yearly-forecast', 'bkubud']); return a.FILE === 'out/x.csv' && a.REPORT_KEY === 'yearly-forecast' && a.HOTEL_FILTER[0] === 'bkubud'; })());
check('args: --file in the middle keeps report+hotel',
  (() => { const a = pa(['yearly-forecast', '--file', 'out/x.csv', 'bkubud']); return a.FILE === 'out/x.csv' && a.REPORT_KEY === 'yearly-forecast' && a.HOTEL_FILTER[0] === 'bkubud'; })());
check('args: --once flag', (() => { const a = pa(['--once', 'yearly-forecast', 'bkubud']); return a.ONCE && a.REPORT_KEY === 'yearly-forecast'; })());
check('args: --force flag', (() => { const a = pa(['yearly-forecast', 'bkubud', '--force']); return a.FORCE && a.HOTEL_FILTER[0] === 'bkubud'; })());
check('args: empty -> default report, no hotels',
  (() => { const a = pa([]); return a.REPORT_KEY === 'yearly-forecast' && a.HOTEL_FILTER.length === 0; })());

if (failed === 0) { console.log('\n✅ PERIOD/ARGS TESTS PASSED'); process.exit(0); }
console.log(`\n❌ PERIOD/ARGS TESTS FAILED (${failed})`); process.exit(1);
