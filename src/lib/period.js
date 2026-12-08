// Period / window verification — shared by run.js (at capture time) and push.js
// (before upload).
//
// WHY THIS EXISTS: the dashboard keys section B strictly by MONTH NAME, and the
// generated CSV carries no year. So an import is only correct if the uploaded
// window actually STARTS at the intended month (January, for a calendar-year
// report). VHP's month filter is a flaky Vue/Quasar + Element-UI control; when it
// silently fails, VHP returns its *current-month*-start default window (e.g.
// December). Uploading that would write next year's forecast over this year's
// numbers. These helpers detect a wrong window so it is never uploaded — the same
// guard the production Python scraper enforces with `period_required`.
//
// VHP's month strings are English abbreviations (see test/fixtures and
// src/reports/yearlyForecastRoomOccupancy.js), so an English month table is
// enough; anything unreadable falls back to the picker's own verification.
const { monthTarget } = require('./filters');

const MONTHS3 = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// "Jan", "January", "01/01 Jan" -> 1..12, or null if it isn't an English month.
// Prefers a trailing month word (matches the parser's own "01/12   Dec" -> "Dec").
function monthNameToNum(s) {
  const txt = String(s == null ? '' : s).toLowerCase();
  const m = txt.match(/([a-z]{3,})\s*$/);
  const key = (m ? m[1] : txt.trim()).slice(0, 3);
  const i = MONTHS3.indexOf(key);
  return i === -1 ? null : i + 1;
}

// 1 -> "Jan". Passes through anything out of range unchanged.
function monthNumToName(n) {
  return (n >= 1 && n <= 12) ? MONTHS3[n - 1].replace(/^./, (c) => c.toUpperCase()) : String(n);
}

// Expected first-month number for a report's configured period, or null when the
// report has no month window (so there is nothing to verify).
function expectedStartMonth(report) {
  const spec = report && report.filters && report.filters.monthPicker;
  if (!spec) return null;
  const t = monthTarget(spec);
  return t ? t.month : null;
}

// First month column of a generated CSV. Strips the BOM; column 0 is "Date", so
// the first month lives in column 1. Returns 1..12 or null if not determinable.
function firstMonthFromCsv(csvText) {
  const text = String(csvText || '').replace(/^﻿/, '');
  const line = text.split(/\r?\n/, 1)[0] || '';
  const cols = line.split(',');
  if (cols.length < 2) return null;
  return monthNameToNum(cols[1]);
}

// Decide whether a captured/loaded window is safe to upload.
//   expected : expectedStartMonth(report)  (null => no requirement => always ok)
//   actual   : first month number from the data/CSV, or null if unreadable
//   pickerOk : the month-picker set+verify result (true/false), or null if unknown
//
// Ground truth is the data's OWN first month; the picker result is only a fallback
// for when the month can't be read. Unknown month + no picker signal => do NOT
// block (tolerant), so a future report with a different CSV shape still works.
function windowStatus(expected, actual, pickerOk) {
  if (expected == null) return { ok: true, reason: 'no period requirement' };
  if (actual != null) {
    const ok = actual === expected;
    return {
      ok,
      actual,
      expected,
      reason: ok
        ? `window starts at ${monthNumToName(actual)} as intended`
        : `window starts at ${monthNumToName(actual)}, expected ${monthNumToName(expected)}`,
    };
  }
  if (pickerOk === true) return { ok: true, expected, reason: 'month unreadable; month-picker verified' };
  if (pickerOk === false) return { ok: false, expected, reason: 'month unreadable and month-picker not verified' };
  return { ok: true, expected, reason: 'month unreadable; not blocking' };
}

module.exports = { MONTHS3, monthNameToNum, monthNumToName, expectedStartMonth, firstMonthFromCsv, windowStatus };
