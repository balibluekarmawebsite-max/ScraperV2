// The WEEKLY pull — run every weekly-cadence report and upload each one.
//
//   node src/weekly.js                -> run ALL reports marked cadence:'weekly',
//                                        for ALL hotels, uploading each (this is what
//                                        run-weekly.bat / the Friday scheduled task calls)
//   node src/weekly.js --list         -> just print which feeds WOULD run, then exit
//                                        (no browser, safe to run anywhere)
//   node src/weekly.js bkseminyak     -> limit to one or more hotels (passed through)
//   node src/weekly.js --once         -> single upload attempt per feed (passed through)
//
// This is the exact sibling of src/daily.js (which runs cadence:'daily'); the ONLY
// difference is the cadence tag it selects. It shells out to
// `node src/run.js <key> --upload --unattended [extra...]` once per weekly report, IN
// SEQUENCE, so the three Chrome windows are only ever driven by one run at a time and
// each feed reuses the exact, tested scrape+upload path in run.js. The exit code is
// non-zero if ANY feed failed, so Task Scheduler shows a bad Friday at a glance.
//
// To ADD a feed to the weekly pull: give its report `cadence: 'weekly'` in
// config/reports.js. It joins automatically — nothing to change in this file or in
// run-weekly.bat. (Currently: reservation-weekly, dashboard Section C.)
const path = require('path');
const { spawnSync } = require('child_process');
const reports = require('../config/reports');

const ARGS = process.argv.slice(2);
const LIST = ARGS.includes('--list');
// Everything except our own --list is handed through to run.js (hotel codes, --once).
const PASS_THROUGH = ARGS.filter((a) => a !== '--list');

// The feeds that make up the weekly pull, in config order.
const weeklyKeys = Object.keys(reports).filter((k) => reports[k].cadence === 'weekly');

if (weeklyKeys.length === 0) {
  console.error("No reports have cadence:'weekly' in config/reports.js — nothing to pull.");
  process.exit(1);
}

console.log(`📅 Weekly pull — ${weeklyKeys.length} weekly feed(s): ${weeklyKeys.join(', ')}`);
if (LIST) process.exit(0); // selection check only; don't touch the browser

const runJs = path.join(__dirname, 'run.js');
let failures = 0;
for (const key of weeklyKeys) {
  console.log(`\n==================  WEEKLY FEED: ${key}  ==================`);
  // process.execPath = this same Node binary, so the child uses the same runtime.
  // --unattended: the Friday pull has no human to answer a prompt, so run.js must skip a
  // logged-out hotel (with a loud alert) instead of hanging forever on a login/SEARCH wait.
  const res = spawnSync(process.execPath, [runJs, key, '--upload', '--unattended', ...PASS_THROUGH], {
    stdio: 'inherit',
  });
  // status is null if the child was killed by a signal — count that as a failure.
  const code = res.status == null ? 1 : res.status;
  if (code !== 0) {
    failures++;
    console.log(`  ⚠️  feed ${key}: run.js exited ${code}`);
  }
}

console.log('\n=================  WEEKLY PULL SUMMARY  =================');
console.log(
  failures === 0
    ? ` ✅ all ${weeklyKeys.length} feed(s) ok`
    : ` ❌ ${failures} of ${weeklyKeys.length} feed(s) failed`
);
console.log('========================================================\n');

// Non-zero so the scheduler (and anyone reading the log) can tell a bad run apart.
process.exit(failures === 0 ? 0 : 1);
