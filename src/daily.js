// The MORNING PULL — run every daily-cadence report and upload each one.
//
//   node src/daily.js                -> run ALL reports marked cadence:'daily',
//                                       for ALL hotels, uploading each (this is what
//                                       run-daily.bat / the 6am scheduled task calls)
//   node src/daily.js --list         -> just print which feeds WOULD run, then exit
//                                       (no browser, safe to run anywhere)
//   node src/daily.js bkseminyak     -> limit to one or more hotels (passed through)
//   node src/daily.js --once         -> single upload attempt per feed (passed through)
//
// It shells out to `node src/run.js <key> --upload [extra...]` once per daily report,
// IN SEQUENCE — so the three Chrome windows are only ever driven by one run at a time,
// and each feed reuses the exact, tested scrape+upload path in run.js (no logic is
// duplicated here). The exit code is non-zero if ANY feed's run failed, so Windows
// Task Scheduler shows a bad morning at a glance.
//
// To ADD a feed to the morning pull: give its report `cadence: 'daily'` in
// config/reports.js. It joins automatically — nothing to change in this file or in
// run-daily.bat.
const path = require('path');
const { spawnSync } = require('child_process');
const reports = require('../config/reports');

const ARGS = process.argv.slice(2);
const LIST = ARGS.includes('--list');
// Everything except our own --list is handed through to run.js (hotel codes, --once).
const PASS_THROUGH = ARGS.filter((a) => a !== '--list');

// The feeds that make up the morning pull, in config order.
const dailyKeys = Object.keys(reports).filter((k) => reports[k].cadence === 'daily');

if (dailyKeys.length === 0) {
  console.error("No reports have cadence:'daily' in config/reports.js — nothing to pull.");
  process.exit(1);
}

console.log(`🌅 Morning pull — ${dailyKeys.length} daily feed(s): ${dailyKeys.join(', ')}`);
if (LIST) process.exit(0); // selection check only; don't touch the browser

const runJs = path.join(__dirname, 'run.js');
let failures = 0;
for (const key of dailyKeys) {
  console.log(`\n==================  DAILY FEED: ${key}  ==================`);
  // process.execPath = this same Node binary, so the child uses the same runtime.
  // --unattended: the morning pull has no human to answer a prompt, so run.js must skip a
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

console.log('\n=================  MORNING PULL SUMMARY  =================');
console.log(
  failures === 0
    ? ` ✅ all ${dailyKeys.length} feed(s) ok`
    : ` ❌ ${failures} of ${dailyKeys.length} feed(s) failed`
);
console.log('=========================================================\n');

// Non-zero so the scheduler (and anyone reading the log) can tell a bad run apart.
process.exit(failures === 0 ? 0 : 1);
