// Unit test for src/lib/daterange — the daily-feed window math (ports vhp.py
// _period_range + daily_json.prev_today_tomorrow). Deterministic: every case
// passes a FIXED `today` so it never depends on the real clock. Part of `npm test`.
const dr = require('../src/lib/daterange');
const { weekEnding } = require('../src/lib/uploader');

let failed = 0;
const eq = (name, got, want) => {
  const ok = got === want;
  console.log((ok ? '  ok: ' : '  FAIL: ') + name + (ok ? '' : `  got ${got} want ${want}`));
  if (!ok) failed++;
};

// 2026-12-08 local (JS months are 0-based, so 11 = December).
const TODAY = new Date(2026, 11, 8);

// cancellation window: YESTERDAY only (days_back:1, include_today:false)
{
  const r = dr.resolveRange({ days_back: 1, include_today: false }, TODAY);
  eq('cancellation start = yesterday', dr.isoDate(r.start), '2026-12-07');
  eq('cancellation end = yesterday', dr.isoDate(r.end), '2026-12-07');
}

// weekly trailing 7 days ending yesterday (reservation-by-creation-date style)
{
  const r = dr.resolveRange({ days_back: 7, include_today: false }, TODAY);
  eq('7-day trailing start', dr.isoDate(r.start), '2026-12-01');
  eq('7-day trailing end', dr.isoDate(r.end), '2026-12-07');
}

// reservation arrival window: yesterday .. tomorrow
{
  const r = dr.resolveRange({ from_days: -1, to_days: 1 }, TODAY);
  eq('arrival window start', dr.isoDate(r.start), '2026-12-07');
  eq('arrival window end', dr.isoDate(r.end), '2026-12-09');
}

// explicit range (on-demand / re-pull): passthrough, end inclusive
{
  const r = dr.resolveRange({ start: '2026-09-25', end: '2026-10-01' }, TODAY);
  eq('explicit start', dr.isoDate(r.start), '2026-09-25');
  eq('explicit end', dr.isoDate(r.end), '2026-10-01');
}

// named windows
{
  const r = dr.resolveRange('last_7_days', TODAY);
  eq('last_7_days start', dr.isoDate(r.start), '2026-12-02');
  eq('last_7_days end', dr.isoDate(r.end), '2026-12-08');
  const c = dr.resolveRange('current_month', TODAY);
  eq('current_month start', dr.isoDate(c.start), '2026-12-01');
  eq('current_month end', dr.isoDate(c.end), '2026-12-08');
}

// 'calendar_month' — the WHOLE month of the effective date (Arrival Guest monthly feed).
// Unlike current_month (which ends TODAY), it runs 1st .. LAST day, so the current month
// still includes future on-the-books arrivals and a back-filled past month comes in full.
{
  // Dec 2026 (31 days) — ends on the 31st, NOT today (the 8th).
  const d = dr.resolveRange('calendar_month', TODAY);
  eq('calendar_month start = 1st', dr.isoDate(d.start), '2026-12-01');
  eq('calendar_month end = last day (31st, not today)', dr.isoDate(d.end), '2026-12-31');
  // Feb 2026 (non-leap) — ends on the 28th.
  const f = dr.resolveRange('calendar_month', new Date(2026, 1, 10));
  eq('calendar_month Feb non-leap end = 28th', dr.isoDate(f.end), '2026-02-28');
  // Feb 2024 (leap) — ends on the 29th.
  const l = dr.resolveRange('calendar_month', new Date(2024, 1, 10));
  eq('calendar_month Feb leap end = 29th', dr.isoDate(l.end), '2024-02-29');
}

// default / unknown -> null (leave VHP's own window)
eq('null period -> null', dr.resolveRange(null, TODAY), null);
eq('unknown string -> null', dr.resolveRange('whatever', TODAY), null);

// formatters
eq('fmtVhp DD/MM/YY', dr.fmtVhp(new Date(2026, 11, 7)), '07/12/26');
eq('isoDate zero-pads', dr.isoDate(new Date(2026, 0, 5)), '2026-01-05');

// month/year rollover in addDays
eq('addDays crosses year', dr.isoDate(dr.addDays(new Date(2026, 11, 31), 1)), '2027-01-01');
eq('addDays negative crosses month', dr.isoDate(dr.addDays(new Date(2026, 11, 1), -1)), '2026-11-30');

// 3-day anchor
{
  const [y, t, m] = dr.prevTodayTomorrow(TODAY);
  eq('ptt yesterday', y, '2026-12-07');
  eq('ptt today', t, '2026-12-08');
  eq('ptt tomorrow', m, '2026-12-09');
}

// 'last_complete_week' — the Fri->Thu window dashboard Section C expects.
// Dec 11 2026 is a Friday, so the last complete week is Fri Dec 4 .. Thu Dec 10.
{
  const FRI = new Date(2026, 11, 11); // Friday
  const r = dr.resolveRange('last_complete_week', FRI);
  eq('last_complete_week start = Friday', dr.isoDate(r.start), '2026-12-04');
  eq('last_complete_week end = Thursday', dr.isoDate(r.end), '2026-12-10');
  const w = dr.lastCompleteWeek(FRI);
  eq('lastCompleteWeek end = Thursday', dr.isoDate(w.end), '2026-12-10');
}

// SAFETY INVARIANT: for EVERY weekday, lastCompleteWeek is a 7-day Fri->Thu window
// AND its end equals uploader.weekEnding for that same day — so a Section C CSV's
// scraped range can never be labeled with a different week_ending. 28 days covers
// every weekday (incl. a Thursday run, where that week's Thursday is "today").
{
  let bad = 0;
  for (let i = 0; i < 28; i++) {
    const d = new Date(2026, 10, 15 + i); // Nov 15 2026 onward
    const { start, end } = dr.lastCompleteWeek(d);
    const spanOk = Math.round((end - start) / 86400000) === 6;
    const friOk = start.getDay() === 5; // Friday
    const thuOk = end.getDay() === 4;    // Thursday
    const matchesWeekEnding = dr.isoDate(end) === weekEnding(d);
    if (!(spanOk && friOk && thuOk && matchesWeekEnding)) {
      bad++;
      console.log(`    detail ${d.toDateString()} -> ${dr.isoDate(start)}..${dr.isoDate(end)} weekEnding=${weekEnding(d)}`);
    }
  }
  eq('lastCompleteWeek: Fri->Thu 7d & end==weekEnding (28 days)', bad, 0);
}

if (failed === 0) {
  console.log('\n✅ DATERANGE TESTS PASSED');
  process.exit(0);
}
console.log(`\n❌ DATERANGE TESTS FAILED (${failed})`);
process.exit(1);
