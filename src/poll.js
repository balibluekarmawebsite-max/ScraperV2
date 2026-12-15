// src/poll.js — the ON-DEMAND RE-PULL poller.
//
// The Sales Dashboard has a "Re-pull" button that QUEUES a job (re-scrape this property's
// occupancy for 2026-12-04, re-import that Section-C week, rebuild Section B for 2026, …).
// A worker has to CLAIM each job, run the matching report, and report the result back.
// This is that worker — a faithful port of the retired Python poller (vhpscraperdata
// poller.py), which died on 2026-12-04 and left the queue stuck.
//
//   node src/poll.js                 -> loop forever: claim + run + report (the watchdog mode)
//   node src/poll.js --once          -> claim AT MOST ONE job, run it, report, then exit
//   node src/poll.js --list          -> print the config + the job->report mapping and exit
//                                       (no network, no browser — safe to run anywhere)
//   node src/poll.js --interval 60   -> seconds between empty-queue polls (default 120)
//   node src/poll.js --max-uptime 0  -> never self-exit (default 240 min; the .bat restarts)
//
// It does NOT re-implement scraping: for each job it shells out to `node src/run.js <key>
// <hotel> --upload --unattended --as-of=… [--snapshot-date=…] --result-json=<tmp>` — the
// SAME tested scrape + upload path the morning (daily.js) and Friday (weekly.js) pulls use —
// and reads the result JSON run.js writes. So a job re-pull is exactly a dated normal run.
//
// Robustness, mirroring poller.py:
//   • CLAIM is never retried (a lost response could mean a job was actually claimed — a
//     retry would double-claim). Report IS retried (network + 5xx) so a result isn't lost.
//   • One bad job never kills the loop; the error is reported as the job's result.
//   • It self-exits after --max-uptime so the .bat wrapper (run-poll.bat) git-pulls fresh
//     code and restarts it — the poller can't silently drift onto stale code or wedge.
//   • It skips claiming while a scheduled run holds the run lock (src/lib/lock.js), so it
//     never drives the 3 Chrome windows at the same time as the 6 AM / Friday pulls.
//   • A single-instance guard (like keepalive) stops two pollers double-claiming.
//
// Config / secrets (never hard-coded here):
//   VHP_WORKER_ID   the worker name to claim as           (default: this PC's hostname)
//   VHP_JOBS_TOKEN  bearer token for the job queue         (default: the dashboard token)
//   the dashboard URL + token come from config/dashboard.js via lib/uploader.loadConfig();
//   the /api/jobs/* URLs are derived from that same base, so a staging host carries over.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const hotels = require('../config/hotels');
const { loadConfig } = require('./lib/uploader');
const { isRunActive } = require('./lib/lock');
const { PROFILES_DIR } = require('./lib/browser');
const { addDays, parseIso, isoDate } = require('./lib/daterange');

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const argv = process.argv.slice(2);
const ONCE = argv.includes('--once');
const LIST = argv.includes('--list');
const numFlag = (name, def) => {
  const i = argv.indexOf(name);
  const v = i !== -1 && argv[i + 1] != null ? Number(argv[i + 1]) : NaN;
  return Number.isFinite(v) ? v : def;
};
const POLL_INTERVAL_MS = Math.max(5, numFlag('--interval', 120)) * 1000;
const MAX_UPTIME_MS = Math.max(0, numFlag('--max-uptime', 240)) * 60 * 1000; // 0 = never self-exit
const HEARTBEAT_MS = 30 * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = () => new Date().toLocaleTimeString();

// ---------------------------------------------------------------------------
// property -> hotel code (BKDU -> bkubud, BKDS -> bkseminyak, BKV -> bkvillage)
// ---------------------------------------------------------------------------
function hotelCodeForProperty(property) {
  const h = hotels.find((x) => String(x.property).toUpperCase() === String(property || '').toUpperCase());
  return h ? h.code : null;
}

// ---------------------------------------------------------------------------
// mapJob: a dashboard job -> one or more run.js invocations. PURE (no I/O), so it is
// unit-tested in test/poll.test.js. Returns { property, runs:[{reportKey, hotelCode, asOf,
// snapshotDate|null, label}], snapshotDay? } or { error } when the job can't be mapped.
//
// A job carries: { id, property, section:'B'|'C'|'D', feed?, start?, end?, month?, year?,
//                  week_ending? }.  Date semantics mirror poller.py exactly:
//   B (yearly forecast, one calendar YEAR -> /api/import)   asOf = <year>-01-01
//   C (reservation-by-creation-date, one Fri->Thu week, C)  asOf = Thursday + 1 (Friday)
//   D (daily re-pull of one feed, or all four, for day D):
//       occupancy    -> yearly-forecast-pickup  asOf=D      snapshotDate=D
//       cancellation -> cancellation-daily       asOf=D+1   (window resolves to D..D)
//       reservation  -> reservation-daily        asOf=D+1   (today=D+1, keyed to yesterday=D)
//       departure    -> departure-daily          asOf=D+1   (today=D+1)
// (occupancy stamps the snapshot day D; the other three describe "yesterday" of their run
//  day, so their run day is D+1 — the same split the live morning pull makes.)
// ---------------------------------------------------------------------------
function mapJob(job) {
  if (!job || typeof job !== 'object') return { error: 'empty job' };
  const property = String(job.property || '').toUpperCase();
  const hotelCode = hotelCodeForProperty(property);
  if (!hotelCode) return { error: `unknown property ${JSON.stringify(job.property)} (want BKDU|BKDS|BKV)` };
  const section = String(job.section || '').toUpperCase();

  // SECTION B — Yearly Forecast for one calendar YEAR -> /api/import (keyed by month).
  if (section === 'B') {
    let year = Number(job.year) || null;
    if (!year && job.month && /^\d{4}/.test(String(job.month))) year = Number(String(job.month).slice(0, 4));
    if (!year && job.start && ISO_DATE_RE.test(job.start)) year = parseIso(job.start).getFullYear();
    if (!year) return { error: 'section B job has no year / month / start to pick the calendar year' };
    return { property, runs: [{ reportKey: 'yearly-forecast', hotelCode, asOf: `${year}-01-01`, snapshotDate: null, label: `B ${year}` }] };
  }

  // SECTION C — reservation-by-creation-date, one full Fri->Thu week -> /api/import section C.
  if (section === 'C') {
    const weOk = job.week_ending && ISO_DATE_RE.test(job.week_ending);
    const endOk = job.end && ISO_DATE_RE.test(job.end);
    if (!weOk && !endOk) return { error: 'section C job has no week_ending / end (the Thursday)' };
    if (weOk && endOk && job.week_ending !== job.end) return { error: `section C week_ending ${job.week_ending} != end ${job.end}` };
    const thu = parseIso(weOk ? job.week_ending : job.end);
    if (thu.getDay() !== 4) return { error: `section C week_ending ${isoDate(thu)} is not a Thursday` };
    // asOf = that Thursday + 1 (Friday): resolveRange('last_complete_week') then yields exactly
    // this Fri..Thu week AND uploader.weekEnding(asOf) lands on the SAME Thursday — a daterange
    // invariant (test/daterange.test.js), so the scraped week can't be mislabeled.
    const asOf = isoDate(addDays(thu, 1));
    return { property, runs: [{ reportKey: 'reservation-weekly', hotelCode, asOf, snapshotDate: null, label: `C week-ending ${isoDate(thu)}` }] };
  }

  // SECTION D — daily re-pull of one feed, or all four, for a single snapshot day D.
  if (section === 'D') {
    const dStr = [job.start, job.end, job.month].find((x) => x && ISO_DATE_RE.test(x));
    if (!dStr) return { error: 'section D job has no snapshot date (start / end)' };
    const D = parseIso(dStr);
    const dIso = isoDate(D);
    const dPlus1 = isoDate(addDays(D, 1));
    const FEED_MAP = {
      occupancy:    { reportKey: 'yearly-forecast-pickup', asOf: dIso,   snapshotDate: dIso },
      pickup:       { reportKey: 'yearly-forecast-pickup', asOf: dIso,   snapshotDate: dIso },
      cancellation: { reportKey: 'cancellation-daily',     asOf: dPlus1, snapshotDate: null },
      reservation:  { reportKey: 'reservation-daily',      asOf: dPlus1, snapshotDate: null },
      departure:    { reportKey: 'departure-daily',        asOf: dPlus1, snapshotDate: null },
    };
    const feed = String(job.feed || 'all').toLowerCase();
    const wanted = (feed === 'all' || feed === '' || feed === 'daily')
      ? ['occupancy', 'cancellation', 'reservation', 'departure']
      : [feed];
    const runs = [];
    for (const f of wanted) {
      const m = FEED_MAP[f];
      if (!m) return { error: `unknown section D feed ${JSON.stringify(job.feed)} (want occupancy|cancellation|reservation|departure|all)` };
      runs.push({ reportKey: m.reportKey, hotelCode, asOf: m.asOf, snapshotDate: m.snapshotDate, label: `D ${f} ${dIso}` });
    }
    return { property, snapshotDay: dIso, runs };
  }

  return { error: `unknown section ${JSON.stringify(job.section)} (want B|C|D)` };
}

// ---------------------------------------------------------------------------
// Run ONE mapped report+hotel via run.js, capturing its --result-json. Returns
// { ok, code, written, reason, label }.
// ---------------------------------------------------------------------------
function runOne(run) {
  const runJs = path.join(__dirname, 'run.js');
  const resultPath = path.join(
    os.tmpdir(),
    `scraperv2-poll-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  );
  const args = [runJs, run.reportKey, run.hotelCode, '--upload', '--unattended',
    `--as-of=${run.asOf}`, `--result-json=${resultPath}`];
  if (run.snapshotDate) args.push(`--snapshot-date=${run.snapshotDate}`);

  console.log(`${clock()}   -> run.js ${run.reportKey} ${run.hotelCode} --as-of=${run.asOf}${run.snapshotDate ? ` --snapshot-date=${run.snapshotDate}` : ''}`);
  const res = spawnSync(process.execPath, args, { stdio: 'inherit' });
  const code = res.status == null ? 1 : res.status; // null = killed by signal -> treat as failure

  let detail = null;
  try { detail = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch (_) { detail = null; }
  try { fs.unlinkSync(resultPath); } catch (_) { /* best effort */ }

  let written = null;
  let reason = null;
  if (detail && Array.isArray(detail.results)) {
    written = detail.results.reduce((s, r) => s + (r.written != null ? r.written : 0), 0);
    const bad = detail.results.find((r) => !r.ok || (r.upload && !r.upload.ok));
    if (bad) reason = bad.reason || (bad.upload && bad.upload.reason) || 'failed';
  }
  if (code !== 0 && !reason) reason = `run.js exited ${code}`;
  return { ok: code === 0, code, written, reason, label: run.label };
}

// ---------------------------------------------------------------------------
// Run a whole job (one run for B/C, up to four for a section-D "all"). Returns the
// result body to report: { status:'done'|'failed', message, written|null }.
// ---------------------------------------------------------------------------
function runJob(job) {
  const mapped = mapJob(job);
  if (mapped.error) return { status: 'failed', message: `cannot map job: ${mapped.error}`, written: null };

  const outcomes = [];
  let total = 0;
  for (const run of mapped.runs) {
    const o = runOne(run);
    outcomes.push(o);
    if (o.written != null) total += o.written;
  }

  const failed = outcomes.filter((o) => !o.ok);
  if (failed.length === 0) {
    const parts = outcomes.map((o) => `${o.label}: written ${o.written != null ? o.written : '?'}`);
    return { status: 'done', message: parts.join('; ') || 'ok', written: total };
  }
  // A 409 means that week / report is approved-and-locked on the dashboard; surface the fix.
  const msgs = failed.map((o) => {
    let r = o.reason || `exit ${o.code}`;
    if (/\b409\b/.test(r)) r += ' — that week/report is locked (approved) on the dashboard; reopen it there, then re-queue';
    return `${o.label}: ${r}`;
  });
  return { status: 'failed', message: msgs.join('; '), written: total || null };
}

// ---------------------------------------------------------------------------
// Job-queue endpoints + token + worker, all derived so nothing is hard-coded.
// ---------------------------------------------------------------------------
function jobsBase(url) {
  const u = url || 'https://dashboard.bluekarmasecrets.com/api/import';
  if (/\/api\/import\/?$/.test(u)) return u.replace(/\/api\/import\/?$/, '');
  try { const x = new URL(u); return `${x.protocol}//${x.host}`; }
  catch (_) { return 'https://dashboard.bluekarmasecrets.com'; }
}

function jobsConfig() {
  const up = loadConfig(); // { url, token, timeout, retryBackoffs } from config/dashboard.js (+env)
  const root = jobsBase(up.url);
  const token = (process.env.VHP_JOBS_TOKEN || up.token || '').toString().trim();
  const worker = (process.env.VHP_WORKER_ID || os.hostname() || 'scraperv2').toString().trim();
  return {
    root,
    claimUrl: `${root}/api/jobs/claim`,
    resultUrl: (id) => `${root}/api/jobs/${encodeURIComponent(id)}/result`,
    token,
    worker,
    pollIntervalMs: POLL_INTERVAL_MS,
    timeoutMs: (up.timeout && up.timeout <= 60000 ? up.timeout : 60000),
    backoffs: up.retryBackoffs || [2000, 4000, 8000, 16000],
  };
}

// One JSON POST. Returns { status, text, json } or throws a network/timeout Error.
async function postJson(url, token, body, timeoutMs) {
  if (typeof fetch !== 'function') throw new Error('this Node is too old for fetch — use Node 18 or newer');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { json = null; }
    return { status: resp.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

// Claim the next job. NEVER retried (non-idempotent): a lost response could mean a job was
// claimed, so a retry would double-claim. Returns a job object or null (empty queue / error).
async function claimJob(cfg) {
  let res;
  try {
    res = await postJson(cfg.claimUrl, cfg.token, { worker: cfg.worker }, cfg.timeoutMs);
  } catch (e) {
    console.log(`${clock()} claim: network error (${e.message}) — not retrying, will try next cycle`);
    return null;
  }
  if (res.status === 204) return null; // no content = empty queue
  if (res.status < 200 || res.status >= 300) {
    console.log(`${clock()} claim: HTTP ${res.status} ${(res.text || '').slice(0, 160)}`);
    return null;
  }
  const job = res.json && (res.json.job !== undefined ? res.json.job : res.json);
  if (!job || typeof job !== 'object' || Object.keys(job).length === 0) return null; // {job:null}/{} = empty
  if (!job.id) { console.log(`${clock()} claim: response has no job id — ignoring: ${(res.text || '').slice(0, 160)}`); return null; }
  return job;
}

// Report a job's result. Retries network + 429/5xx with backoff (a lost result would strand
// the job). A 4xx is not retried. Returns true if the dashboard accepted the report.
async function reportResult(cfg, job, result) {
  const url = cfg.resultUrl(job.id);
  const body = { worker: cfg.worker, status: result.status, message: String(result.message || '').slice(0, 2000) };
  if (result.written != null) body.written = result.written;

  for (let attempt = 0; attempt <= cfg.backoffs.length; attempt++) {
    if (attempt > 0) await sleep(cfg.backoffs[attempt - 1]);
    let res;
    try { res = await postJson(url, cfg.token, body, cfg.timeoutMs); }
    catch (e) { console.log(`${clock()} report job ${job.id}: network error (${e.message})`); continue; }
    if (res.status >= 200 && res.status < 300) return true;
    if (res.status === 429 || res.status >= 500) { console.log(`${clock()} report job ${job.id}: HTTP ${res.status}, retrying`); continue; }
    console.log(`${clock()} report job ${job.id}: HTTP ${res.status} ${(res.text || '').slice(0, 160)} — giving up`);
    return false;
  }
  console.log(`${clock()} report job ${job.id}: exhausted retries — job may be re-queued by the dashboard`);
  return false;
}

// --- single-instance guard (mirrors keepalive.js): two pollers would double-claim and both
// drive the Chrome windows, so refuse to start if one is already running. ---
const PID_FILE = path.join(PROFILES_DIR, '.poll.pid');
function anotherInstanceAlive() {
  try {
    const old = Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim());
    if (!old || old === process.pid) return false;
    try { process.kill(old, 0); return true; }
    catch (e) { return e.code === 'EPERM'; }
  } catch (_) { return false; }
}
function claimInstanceLock() {
  try { fs.mkdirSync(PROFILES_DIR, { recursive: true }); fs.writeFileSync(PID_FILE, String(process.pid)); } catch (_) { /* best effort */ }
  const release = () => { try { if (Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim()) === process.pid) fs.unlinkSync(PID_FILE); } catch (_) { /* ignore */ } };
  process.on('exit', release);
  process.on('SIGINT', () => { release(); process.exit(0); });
}

function printList() {
  const cfg = jobsConfig();
  console.log('ScraperV2 poller — configuration');
  console.log(`  worker        : ${cfg.worker}`);
  console.log(`  claim URL     : ${cfg.claimUrl}`);
  console.log(`  result URL    : ${cfg.resultUrl('<id>')}`);
  console.log(`  token         : ${cfg.token ? 'configured' : 'MISSING (set VHP_JOBS_TOKEN or the dashboard token)'}`);
  console.log(`  poll interval : ${cfg.pollIntervalMs / 1000}s     max uptime: ${MAX_UPTIME_MS ? MAX_UPTIME_MS / 60000 + ' min' : 'off'}`);
  console.log('  job -> report mapping (sample):');
  const samples = [
    { property: 'BKDS', section: 'B', year: 2026 },
    { property: 'BKV', section: 'C', week_ending: '2026-12-10', start: '2026-12-04', end: '2026-12-10' },
    { property: 'BKDU', section: 'D', feed: 'occupancy', start: '2026-12-04', end: '2026-12-04' },
    { property: 'BKDU', section: 'D', feed: 'all', start: '2026-12-04', end: '2026-12-04' },
  ];
  for (const s of samples) {
    const m = mapJob(s);
    if (m.error) { console.log(`    ${JSON.stringify(s)} -> ERROR ${m.error}`); continue; }
    for (const r of m.runs) console.log(`    ${s.section}/${s.property}/${s.feed || '-'} -> run.js ${r.reportKey} ${r.hotelCode} --as-of=${r.asOf}${r.snapshotDate ? ` --snapshot-date=${r.snapshotDate}` : ''}`);
  }
}

async function loop() {
  const cfg = jobsConfig();
  if (!cfg.token) {
    console.error('no jobs token — set VHP_JOBS_TOKEN, or the dashboard token in config/dashboard.js (or the IMPORT_API_TOKEN env var)');
    process.exit(2);
  }
  console.log(`${clock()} poller up: worker=${cfg.worker} claim=${cfg.claimUrl} interval=${cfg.pollIntervalMs / 1000}s maxUptime=${MAX_UPTIME_MS ? MAX_UPTIME_MS / 60000 + 'min' : 'off'}${ONCE ? ' [--once]' : ''}`);

  const started = Date.now();
  let lastBeat = Date.now();
  for (;;) {
    if (MAX_UPTIME_MS && Date.now() - started > MAX_UPTIME_MS) {
      console.log(`${clock()} reached max uptime — exiting cleanly so the wrapper restarts with fresh code`);
      process.exit(0);
    }
    if (Date.now() - lastBeat > HEARTBEAT_MS) {
      console.log(`${clock()} poller alive (uptime ${Math.round((Date.now() - started) / 60000)} min)`);
      lastBeat = Date.now();
    }

    // Never drive the windows while the 6 AM / Friday pull is running (it holds the run lock).
    if (isRunActive()) {
      console.log(`${clock()} a scheduled run is active (lock held) — not claiming this cycle`);
      await sleep(cfg.pollIntervalMs);
      continue;
    }

    let job = null;
    try { job = await claimJob(cfg); }
    catch (e) { console.log(`${clock()} claim loop error: ${e.message}`); }

    if (!job) {
      if (ONCE) { console.log(`${clock()} --once: queue empty, exiting`); process.exit(0); }
      await sleep(cfg.pollIntervalMs);
      continue;
    }

    console.log(`\n${clock()} claimed job ${job.id}: ${JSON.stringify({ property: job.property, section: job.section, feed: job.feed, start: job.start, end: job.end, month: job.month, week_ending: job.week_ending })}`);
    let result;
    try { result = runJob(job); }
    catch (e) { result = { status: 'failed', message: `poller error: ${e.message}`, written: null }; }
    console.log(`${clock()} job ${job.id} -> ${result.status}: ${result.message}`);
    await reportResult(cfg, job, result);

    if (ONCE) { console.log(`${clock()} --once: one job done, exiting`); process.exit(result.status === 'done' ? 0 : 1); }
    await sleep(2000); // small gap before the next claim
  }
}

if (require.main === module) {
  if (LIST) { printList(); process.exit(0); }
  if (anotherInstanceAlive()) { console.log(`${clock()} another poller is already running — exiting`); process.exit(0); }
  claimInstanceLock();
  loop().catch((e) => { console.error('poller crashed:', e && e.stack ? e.stack : e); process.exit(1); });
}

module.exports = { mapJob, hotelCodeForProperty, jobsBase, runJob, runOne };
