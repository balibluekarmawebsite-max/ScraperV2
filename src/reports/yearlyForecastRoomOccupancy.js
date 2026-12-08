// Report: "Yearly Forecast Of Room Occupancy"
// VHP serves the data from the REST endpoint  /vhpFOR/annualFcast
// and setup/metadata from              /vhpFOR/annualFcastPrepare
//
// This module turns that JSON into a clean CSV that mirrors the on-screen table.
const { toCsv } = require('../lib/csv');

// The `coom` array holds the exact value VHP shows in each cell
// (and correctly blanks out non-existent days, e.g. 31 Feb), so we use it.
function parse(json) {
  const r = json && json.response;
  if (!r || !r.roomList || !r.ttMonthStr) {
    throw new Error('Unexpected annualFcast shape (missing response.roomList / ttMonthStr)');
  }

  // Column headers: "01/12            Dec " -> "Dec"
  const months = r.ttMonthStr['tt-month-str'].map((m) => {
    const match = String(m['month-str']).trim().match(/([A-Za-z]+)\s*$/);
    return match ? match[1] : String(m['month-str']).trim();
  });

  const rows = [['Date', ...months]];

  // Daily rows (1..31) + summary rows (Room Occupied, Occupancy %, etc.)
  for (const row of r.roomList['room-list']) {
    const label = String(row.bezeich || '').trim();
    if (/^=+$/.test(label)) continue; // skip the "=====" separator line
    const cells = (row.coom || []).map((c) => String(c || '').trim());
    while (cells.length < months.length) cells.push('');
    rows.push([label, ...cells.slice(0, months.length)]);
  }

  // Room Revenue: emit VHP's NATIVE two-block layout — each `Period` row (month
  // labels) immediately followed by its `Room Revenue` row — exactly as VHP's own
  // Print->CSV does. The dashboard's deterministic Section B parser (via=vhp) reads
  // revenue ONLY from a Room Revenue row that is immediately preceded by a Period
  // row. A single month-keyed Room Revenue row (no Period above it) is silently
  // dropped -> blank revenue/ADR; and because Section B overwrites all fields, a
  // revenue-less push NULLS the dashboard's stored revenue for those months. So we
  // reproduce revList verbatim (labels + values trimmed) instead of collapsing it.
  const rev = (r.revList && r.revList['rev-list']) || [];
  for (let i = 0; i + 1 < rev.length; i += 2) {
    const periods = (rev[i].str1 || []).map((s) => String(s).trim());
    const values = (rev[i + 1].str1 || []).map((s) => String(s).trim());
    if (!periods.length) continue;
    rows.push([String(rev[i].bezeich || 'Period').trim(), ...periods]);
    rows.push([String(rev[i + 1].bezeich || 'Room Revenue').trim(), ...values]);
  }

  return { csv: toCsv(rows), rows, months };
}

// The /annualFcastPrepare response carries ciDate + fromMonth, which we
// use to name the output file (e.g. ..._122026.csv).
function metaFromPrepare(json) {
  const r = json && json.response;
  if (!r) return {};
  return { ciDate: r.ciDate, fromMonth: r.fromMonth };
}

module.exports = { parse, metaFromPrepare };
