// backfill.js — pull a monthly 'sales' report (default: Arrival Guest) for a RANGE of
// months and upload each to the dashboard. VHP only exports ONE month at a time, so this
// loops month-by-month (oldest first) × each hotel, running the ordinary per-month scrape
// with --as-of set to that month. One command backfills years of history unattended.
//
// Usage:
//   node src/backfill.js [--report=arrival-guest] [--from=YYYY-MM] [--to=YYYY-MM]
//                        [--hotels=bkubud,bkseminyak,bkvillage] [--day=15] [--gap=3]
//                        [--no-upload] [--fresh] [--list]
//
// Defaults: report=arrival-guest, from=2024-01, to=the previous complete month, all hotels.
//
// For EACH (month, hotel) it runs, as a child process:
//   node src/run.js <report> <hotel> --as-of=<YYYY-MM-DD> --upload --unattended --result-json=<tmp>
// The report's period:'calendar_month' turns --as-of into that whole month's date window, so
// each run scrapes exactly that month and POSTs its CSV to the dashboard.
//
// SAFE TO STOP & RESUME: both upload endpoints (/api/sales/guests, /api/analytics/arrivals)
// are insert-only idempotent (dedupe on property + reservation number), so re-running a month
// never duplicates. Progress is saved to output/.backfill-<report>.json; a re-run SKIPS
// (month,hotel) pairs already done — pass --fresh to redo everything.
//
// PREREQ: all three hotel windows (ports 9222/9223/9224) must be open and logged in before
// starting (same as a normal run). A heavy month can take a few minutes; 100+ runs take hours.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const HOTELS = require('../config/hotels');

const ARGS = process.argv.slice(2);
const flag = (name, def = null) => {
  const pre = `--${name}=`;
  const hit = ARGS.find((a) => a.startsWith(pre));
  return hit ? hit.slice(pre.length) : def;
};
const bool = (name) => ARGS.includes(`--${name}`);

const pad2 = (n) => String(n).padStart(2, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Parse "YYYY-MM" -> { y, m } (m is 1..12). Throws on anything else.
function parseMonth(s, label) {
  const mo = /^(\d{4})-(\d{2})$/.exec(String(s || '').trim());
  if (!mo) throw new Error(`bad --${label}=${s} (want YYYY-MM, e.g. 2024-01)`);
  const y = Number(mo[1]); const m = Number(mo[2]);
  if (m < 1 || m > 12) throw new Error(`bad month in --${label}=${s} (01..12)`);
  return { y, m };
}

// The previous complete calendar month, from the real clock (so the default never tries to
// backfill the current, still-changing month).
function prevMonth() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth(); // 0-based; this IS last month as a 1-based number
  return m === 0 ? { y: y - 1, m: 12 } : { y, m };
}

// Inclusive list of { y, m, str } from `a` to `b`.
function monthRange(a, b) {
  const out = [];
  let y = a.y; let m = a.m;
  while (y < b.y || (y === b.y && m <= b.m)) {
    out.push({ y, m, str: `${y}-${pad2(m)}` });
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

function main() {
  if (bool('help') || bool('h')) {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n'));
    process.exit(0);
  }

  const report = flag('report', 'arrival-guest');
  const day = Math.min(28, Math.max(1, Number(flag('day', '15')) || 15)); // 28 = safe in every month
  const gapMs = Math.max(0, (Number(flag('gap', '3')) || 0) * 1000);
  const upload = !bool('no-upload');
  const fresh = bool('fresh');

  let from; let to;
  try {
    from = parseMonth(flag('from', '2024-01'), 'from');
    to = flag('to') ? parseMonth(flag('to'), 'to') : prevMonth();
  } catch (e) { console.error(`✖ ${e.message}`); process.exit(2); }
  if (to.y < from.y || (to.y === from.y && to.m < from.m)) {
    console.error(`✖ --from (${from.y}-${pad2(from.m)}) is after --to (${to.y}-${pad2(to.m)})`); process.exit(2);
  }

  // Hotels: the --hotels list, else every configured hotel that has a dashboard property.
  const want = (flag('hotels') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const hotels = HOTELS.filter((h) => h.property && (!want.length || want.includes(h.code.toLowerCase())));
  if (!hotels.length) { console.error(`✖ no matching hotels (configured: ${HOTELS.map((h) => h.code).join(', ')})`); process.exit(2); }

  const months = monthRange(from, to);
  const tasks = [];
  for (const mo of months) for (const h of hotels) tasks.push({ month: mo.str, asOf: `${mo.str}-${pad2(day)}`, hotel: h });

  // Progress file (git-ignored under output/). Keyed by "<month>|<code>".
  const OUTPUT_DIR = path.join(__dirname, '..', 'output');
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const progressPath = path.join(OUTPUT_DIR, `.backfill-${report}.json`);
  let progress = { done: {} };
  if (!fresh && fs.existsSync(progressPath)) {
    try { progress = JSON.parse(fs.readFileSync(progressPath, 'utf8')) || { done: {} }; progress.done = progress.done || {}; }
    catch (_) { progress = { done: {} }; }
  }
  const saveProgress = () => { try { fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2)); } catch (_) {} };

  const doneCount = tasks.filter((t) => progress.done[`${t.month}|${t.hotel.code}`]?.ok).length;

  console.log('================= BACKFILL PLAN =================');
  console.log(`  report : ${report}`);
  console.log(`  months : ${from.y}-${pad2(from.m)} .. ${to.y}-${pad2(to.m)}  (${months.length} months)`);
  console.log(`  hotels : ${hotels.map((h) => `${h.code}->${h.property}`).join(', ')}`);
  console.log(`  runs   : ${tasks.length}  (${upload ? 'WITH upload' : 'dry, no upload'}; as-of day ${day}; gap ${gapMs / 1000}s)`);
  console.log(`  resume : ${fresh ? 'FRESH (ignoring prior progress)' : `${doneCount}/${tasks.length} already done -> will skip`}`);
  console.log(`  log    : ${progressPath}`);
  console.log('================================================\n');

  if (bool('list')) {
    for (const t of tasks) {
      const st = progress.done[`${t.month}|${t.hotel.code}`];
      console.log(`  ${st?.ok ? '✅ done' : '•      '}  ${t.month}  ${t.hotel.code} -> ${t.hotel.property}`);
    }
    process.exit(0);
  }

  return run(tasks, { report, upload, gapMs, progress, saveProgress, fresh });
}

async function runChild(args) {
  return new Promise((resolve) => {
    const cp = spawn(process.execPath, args, { stdio: 'inherit' });
    cp.on('close', (code) => resolve(code == null ? -1 : code));
    cp.on('error', () => resolve(-1));
  });
}

async function run(tasks, { report, upload, gapMs, progress, saveProgress, fresh }) {
  const runJs = path.join(__dirname, 'run.js');
  const tmp = path.join(os.tmpdir(), `backfill-result-${process.pid}.json`);
  const failures = [];
  let ok = 0; let skipped = 0;

  for (let k = 0; k < tasks.length; k++) {
    const t = tasks[k];
    const key = `${t.month}|${t.hotel.code}`;
    const tag = `[${k + 1}/${tasks.length}] ${t.month} ${t.hotel.code}->${t.hotel.property}`;

    if (!fresh && progress.done[key]?.ok) {
      console.log(`\n⏭  ${tag}  already done (${progress.done[key].written != null ? 'written ' + progress.done[key].written : 'ok'}) — skipping`);
      skipped++; continue;
    }

    console.log(`\n▶  ${tag}  (as-of ${t.asOf})${upload ? '' : ' [dry]'}`);
    try { fs.existsSync(tmp) && fs.unlinkSync(tmp); } catch (_) {}
    const args = [runJs, report, t.hotel.code, `--as-of=${t.asOf}`, '--unattended', `--result-json=${tmp}`];
    if (upload) args.push('--upload');

    const code = await runChild(args);

    // Read the per-run result json (authoritative), fall back to the exit code.
    let res = null;
    try { res = JSON.parse(fs.readFileSync(tmp, 'utf8')); } catch (_) {}
    const row = res && Array.isArray(res.results) ? res.results[0] : null;
    const runOk = code === 0 && (res ? res.ok === true : true);
    const written = row && row.upload && row.upload.written != null ? row.upload.written
      : (row && row.written != null ? row.written : null);
    const reason = runOk ? null
      : (row && (row.reason || (row.upload && row.upload.reason))) || `exit ${code}`;

    if (runOk) {
      progress.done[key] = { ok: true, written, at: new Date().toISOString() };
      saveProgress();
      ok++;
      console.log(`✅ ${tag}  ok${written != null ? ` (written: ${written})` : ''}`);
    } else {
      failures.push({ key, reason });
      console.log(`❌ ${tag}  FAILED (${reason}) — will retry on a re-run`);
    }

    if (k < tasks.length - 1 && gapMs) await sleep(gapMs);
  }

  try { fs.existsSync(tmp) && fs.unlinkSync(tmp); } catch (_) {}

  console.log('\n================= BACKFILL SUMMARY =================');
  console.log(`  ok: ${ok}   skipped(already done): ${skipped}   failed: ${failures.length}   of ${tasks.length}`);
  if (failures.length) {
    console.log('  failed (re-run the same command to retry just these):');
    for (const f of failures) console.log(`    ❌ ${f.key}  (${f.reason})`);
  } else {
    console.log('  🎉 all months uploaded.');
  }
  console.log('===================================================');
  process.exit(failures.length ? 1 : 0);
}

main();
