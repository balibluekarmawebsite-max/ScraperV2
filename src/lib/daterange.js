// Date-window math for the daily feeds — a faithful port of the production
// scraper's vhp.py `_period_range` (and daily_json's prev/today/tomorrow), so the
// windows ScraperV2 sets match the Python scraper day-for-day.
//
// A report's date `period` can be:
//   { start:'YYYY-MM-DD', end:'YYYY-MM-DD' } -> that EXACT range (end inclusive;
//                                               used by on-demand / re-pull jobs)
//   { from_days:-1, to_days:1 }              -> today-1 .. today+1 (reservation arrivals)
//   { days_back:N, include_today:false }     -> trailing N days; include_today:false
//                                               ends on YESTERDAY (cancellation = N:1)
//   'last_7_days'                            -> today-6 .. today
//   'current_month'                          -> 1st of this month .. today
//   'last_complete_week'                     -> last Fri..Thu week (Section C) —
//                                               end === uploader.weekEnding's Thursday
// resolveRange returns { start, end } as Date objects at LOCAL midnight (the PC's
// clock is Bali time, exactly like the Python), or null to leave VHP's default.
//
// Dates are deliberately LOCAL, not UTC: VHP and the dashboard think in the hotel's
// calendar day, and the scheduled run fires on the PC in Bali.

// Local-midnight copy of a Date (drops any time-of-day).
function atMidnight(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// A Date n days from d (n may be negative), at local midnight.
function addDays(d, n) {
  const x = atMidnight(d);
  x.setDate(x.getDate() + n);
  return x;
}

// Parse 'YYYY-MM-DD' (or pass a Date through) to a local-midnight Date.
function parseIso(s) {
  if (s instanceof Date) return atMidnight(s);
  const [y, m, d] = String(s).trim().split('-').map(Number);
  return new Date(y, m - 1, d);
}

// 'YYYY-MM-DD' for a Date (what the dashboard JSON + the VHP day-cell id use).
function isoDate(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

// 'DD/MM/YY' for a Date — how VHP shows a date, for reading the field back.
function fmtVhp(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${z(d.getDate())}/${z(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}`;
}

// The Thursday that ENDS the current Fri->Thu reporting week — the most recent
// Thursday on or before `d` (today itself if `d` is a Thursday). This mirrors
// uploader.js `weekEnding` exactly; a daterange.test cross-check asserts the two
// never drift, so a Section C date range and its uploaded `week_ending` label
// always land on the SAME Thursday and a week can't be mislabeled.
function thursdayOnOrBefore(d = new Date()) {
  const base = atMidnight(d);
  const pyWeekday = (base.getDay() + 6) % 7; // JS Sun=0..Sat=6 -> Mon=0..Sun=6
  const back = (pyWeekday - 3 + 7) % 7;      // days since Thursday(3)
  return addDays(base, -back);
}

// The last Fri->Thu reporting week as { start:Friday, end:Thursday }. `end` is
// thursdayOnOrBefore(today) and `start` is the Friday 6 days before it — exactly
// the 7-day window the dashboard's Section C ("full replace of one week") expects.
// On a THURSDAY run `end` is today (the week is still closing), so Section C is
// scheduled on FRIDAY, when `end` is yesterday and the week is complete.
function lastCompleteWeek(today = new Date()) {
  const end = thursdayOnOrBefore(today);
  return { start: addDays(end, -6), end };
}

// Resolve a report's `period` to { start, end } Dates (or null = leave default).
// `today` is injectable so this is deterministic in tests and matches a caller's
// effective "today" (e.g. a re-pull targeting a specific day).
function resolveRange(period, today = new Date()) {
  const base = atMidnight(today);
  if (!period) return null;
  if (typeof period === 'string') {
    if (period === 'last_7_days') return { start: addDays(base, -6), end: base };
    if (period === 'current_month') {
      return { start: new Date(base.getFullYear(), base.getMonth(), 1), end: base };
    }
    // The WHOLE calendar month of `today` (1st .. last day), driven by --as-of. Used by the
    // Arrival Guest monthly feed, whose scope is {month}-01 .. last day of that month (so for
    // the current month it includes still-future on-the-books arrivals, and a back-fill of a
    // past month gets that month in full). `new Date(y, m+1, 0)` = day 0 of next month = last.
    if (period === 'calendar_month') {
      return { start: new Date(base.getFullYear(), base.getMonth(), 1), end: new Date(base.getFullYear(), base.getMonth() + 1, 0) };
    }
    if (period === 'last_complete_week') return lastCompleteWeek(base);
    return null;
  }
  if (typeof period !== 'object') return null;
  // Explicit range wins — honour exactly as given (end inclusive).
  if (period.start && period.end) {
    return { start: parseIso(period.start), end: parseIso(period.end) };
  }
  // Offset window relative to today (reservation arrivals: yesterday..tomorrow).
  if ('from_days' in period || 'to_days' in period) {
    return {
      start: addDays(base, Number(period.from_days || 0)),
      end: addDays(base, Number(period.to_days || 0)),
    };
  }
  // Trailing N-day window; include_today:false ends on yesterday.
  if ('days_back' in period || 'include_today' in period) {
    const n = Math.max(1, Number(period.days_back != null ? period.days_back : 7));
    const end = period.include_today === false ? addDays(base, -1) : base;
    return { start: addDays(end, -(n - 1)), end };
  }
  return null;
}

// [yesterday, today, tomorrow] as ISO strings — the 3-day anchor the reservation
// and departure JSON feeds are built around.
function prevTodayTomorrow(today = new Date()) {
  const base = atMidnight(today);
  return [isoDate(addDays(base, -1)), isoDate(base), isoDate(addDays(base, 1))];
}

module.exports = {
  atMidnight,
  addDays,
  parseIso,
  isoDate,
  fmtVhp,
  resolveRange,
  thursdayOnOrBefore,
  lastCompleteWeek,
  prevTodayTomorrow,
};
