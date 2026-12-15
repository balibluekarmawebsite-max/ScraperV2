// Unit test for src/poll.js `mapJob` — the dashboard-job -> run.js-invocation mapping that
// the on-demand re-pull poller is built on. PURE (no network, no browser, no spawn), so it
// runs anywhere as part of `npm test`. It pins the date arithmetic for sections B / C / D and
// cross-checks the Section-C as-of against the REAL daterange + uploader math, so the window
// the poller asks run.js to scrape can never drift from the week_ending it will be labeled.
const poll = require('../src/poll.js');
const dr = require('../src/lib/daterange');
const { weekEnding } = require('../src/lib/uploader');

let failed = 0;
const eq = (name, got, want) => {
  const ok = got === want;
  console.log((ok ? '  ok: ' : '  FAIL: ') + name + (ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));
  if (!ok) failed++;
};
const only = (name, m) => {
  // assert a successful single-run mapping and return the run
  if (m.error) { console.log(`  FAIL: ${name}  unexpected error: ${m.error}`); failed++; return {}; }
  if (!m.runs || m.runs.length !== 1) { console.log(`  FAIL: ${name}  expected exactly 1 run, got ${m.runs ? m.runs.length : 0}`); failed++; return {}; }
  return m.runs[0];
};

// ---- property -> hotel code ----------------------------------------------
eq('BKDU -> bkubud', poll.hotelCodeForProperty('BKDU'), 'bkubud');
eq('BKDS -> bkseminyak', poll.hotelCodeForProperty('BKDS'), 'bkseminyak');
eq('BKV  -> bkvillage', poll.hotelCodeForProperty('BKV'), 'bkvillage');
eq('lowercase property still maps', poll.hotelCodeForProperty('bkv'), 'bkvillage');
eq('unknown property -> null', poll.hotelCodeForProperty('XXX'), null);

// ---- SECTION B — one calendar year ----------------------------------------
{
  const r = only('B year 2026', poll.mapJob({ property: 'BKDS', section: 'B', year: 2026 }));
  eq('B reportKey', r.reportKey, 'yearly-forecast');
  eq('B hotel', r.hotelCode, 'bkseminyak');
  eq('B as-of = Jan 1 of the year', r.asOf, '2026-01-01');
  eq('B no snapshot stamp', r.snapshotDate, null);

  const r2 = only('B year from month string', poll.mapJob({ property: 'BKV', section: 'B', month: '2025-07' }));
  eq('B as-of from month -> Jan of that year', r2.asOf, '2025-01-01');

  const r3 = only('B year from start date', poll.mapJob({ property: 'BKV', section: 'B', start: '2024-09-03' }));
  eq('B as-of from start -> Jan of that year', r3.asOf, '2024-01-01');

  eq('B with no year/month/start -> error', !!poll.mapJob({ property: 'BKV', section: 'B' }).error, true);
}

// ---- SECTION C — one Friday->Thursday week --------------------------------
{
  // 2026-12-10 is a Thursday (daterange.test pins this same week).
  const job = { property: 'BKV', section: 'C', week_ending: '2026-12-10', start: '2026-12-04', end: '2026-12-10' };
  const r = only('C week', poll.mapJob(job));
  eq('C reportKey', r.reportKey, 'reservation-weekly');
  eq('C hotel', r.hotelCode, 'bkvillage');
  eq('C as-of = Thursday + 1 (Friday)', r.asOf, '2026-12-11');

  // INVARIANT: feeding that as-of to the REAL date math reproduces exactly this Fri..Thu
  // week, and uploader.weekEnding lands on the SAME Thursday — so run.js scrapes the right
  // week and labels it correctly. This is the whole safety of the C re-pull.
  const asOfDate = dr.parseIso(r.asOf);
  const range = dr.resolveRange('last_complete_week', asOfDate);
  eq('C resolved start = Friday', dr.isoDate(range.start), '2026-12-04');
  eq('C resolved end = Thursday', dr.isoDate(range.end), '2026-12-10');
  eq('C weekEnding(as-of) = that Thursday', weekEnding(asOfDate), '2026-12-10');
  eq('C resolved end == job week_ending', dr.isoDate(range.end), job.week_ending);

  // week_ending alone (no end) is enough.
  const r2 = only('C from week_ending only', poll.mapJob({ property: 'BKDS', section: 'C', week_ending: '2026-12-10' }));
  eq('C as-of from week_ending only', r2.asOf, '2026-12-11');

  // a non-Thursday week_ending is rejected (never scrapes a mislabeled week).
  eq('C non-Thursday -> error', !!poll.mapJob({ property: 'BKV', section: 'C', week_ending: '2026-12-09' }).error, true);
  // week_ending != end is rejected.
  eq('C week_ending != end -> error', !!poll.mapJob({ property: 'BKV', section: 'C', week_ending: '2026-12-10', end: '2026-12-03' }).error, true);
  // no week_ending/end at all is rejected.
  eq('C no dates -> error', !!poll.mapJob({ property: 'BKV', section: 'C' }).error, true);
}

// ---- SECTION D — daily re-pull of one feed, or all four -------------------
{
  const D = { property: 'BKDU', start: '2026-12-04', end: '2026-12-04' };

  const occ = only('D occupancy', poll.mapJob({ ...D, section: 'D', feed: 'occupancy' }));
  eq('D occupancy reportKey', occ.reportKey, 'yearly-forecast-pickup');
  eq('D occupancy as-of = D', occ.asOf, '2026-12-04');
  eq('D occupancy snapshot = D', occ.snapshotDate, '2026-12-04');

  const pick = only('D pickup alias', poll.mapJob({ ...D, section: 'D', feed: 'pickup' }));
  eq('D pickup == occupancy report', pick.reportKey, 'yearly-forecast-pickup');
  eq('D pickup snapshot = D', pick.snapshotDate, '2026-12-04');

  const can = only('D cancellation', poll.mapJob({ ...D, section: 'D', feed: 'cancellation' }));
  eq('D cancellation reportKey', can.reportKey, 'cancellation-daily');
  eq('D cancellation as-of = D+1', can.asOf, '2026-12-05');
  eq('D cancellation no snapshot stamp', can.snapshotDate, null);
  // cross-check: as-of=D+1 with the real window math resolves to cancel-date == D exactly.
  {
    const w = dr.resolveRange({ days_back: 1, include_today: false }, dr.parseIso(can.asOf));
    eq('D cancellation window start = D', dr.isoDate(w.start), '2026-12-04');
    eq('D cancellation window end = D', dr.isoDate(w.end), '2026-12-04');
  }

  const res = only('D reservation', poll.mapJob({ ...D, section: 'D', feed: 'reservation' }));
  eq('D reservation reportKey', res.reportKey, 'reservation-daily');
  eq('D reservation as-of = D+1', res.asOf, '2026-12-05');

  const dep = only('D departure', poll.mapJob({ ...D, section: 'D', feed: 'departure' }));
  eq('D departure reportKey', dep.reportKey, 'departure-daily');
  eq('D departure as-of = D+1', dep.asOf, '2026-12-05');

  // feed 'all' -> the four feeds, in order, each with its own as-of/snapshot.
  const all = poll.mapJob({ ...D, section: 'D', feed: 'all' });
  eq('D all -> no error', !!all.error, false);
  eq('D all -> 4 runs', all.runs.length, 4);
  eq('D all order', all.runs.map((r) => r.reportKey).join(','),
    'yearly-forecast-pickup,cancellation-daily,reservation-daily,departure-daily');
  eq('D all occupancy as-of = D', all.runs[0].asOf, '2026-12-04');
  eq('D all occupancy snapshot = D', all.runs[0].snapshotDate, '2026-12-04');
  eq('D all cancellation as-of = D+1', all.runs[1].asOf, '2026-12-05');
  eq('D all snapshotDay', all.snapshotDay, '2026-12-04');

  // a missing feed defaults to all four.
  const def = poll.mapJob({ ...D, section: 'D' });
  eq('D no feed -> 4 runs', def.runs ? def.runs.length : 0, 4);

  // an unknown feed is rejected.
  eq('D unknown feed -> error', !!poll.mapJob({ ...D, section: 'D', feed: 'nope' }).error, true);
  // no snapshot date is rejected.
  eq('D no date -> error', !!poll.mapJob({ property: 'BKDU', section: 'D', feed: 'occupancy' }).error, true);
}

// ---- generic errors --------------------------------------------------------
eq('unknown property -> error', !!poll.mapJob({ property: 'ZZZ', section: 'B', year: 2026 }).error, true);
eq('unknown section -> error', !!poll.mapJob({ property: 'BKV', section: 'Q' }).error, true);
eq('empty job -> error', !!poll.mapJob(null).error, true);

// ---- jobsBase derivation ---------------------------------------------------
eq('jobsBase strips /api/import', poll.jobsBase('https://dashboard.bluekarmasecrets.com/api/import'), 'https://dashboard.bluekarmasecrets.com');
eq('jobsBase strips trailing slash', poll.jobsBase('https://dash.example.com/api/import/'), 'https://dash.example.com');
eq('jobsBase host fallback', poll.jobsBase('https://staging.example.com/x/y'), 'https://staging.example.com');

if (failed === 0) {
  console.log('\n✅ POLL (mapJob) TESTS PASSED');
  process.exit(0);
}
console.log(`\n❌ POLL TESTS FAILED (${failed})`);
process.exit(1);
